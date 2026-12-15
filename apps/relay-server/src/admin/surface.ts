import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import { RELAY_PROTOCOL } from "@pi-harbor/shared/relay";
import type { RelayConfig } from "../config.js";
import type { RelayDb } from "../db/relay-db.js";
import { ledgerHead } from "../http/context.js";
import {
  type ActionContext,
  type ActionResult,
  accountByEmail,
  blockDevice,
  clearPendingDevice,
  createAccount,
  deleteAccount,
  devicesOf,
  disableAccount,
  enableAccount,
  issueSetupCode,
  resetTrust,
  revokeSessions,
  type SetupCodePurpose,
} from "./actions.js";
import { createAdminAuth } from "./auth.js";
import { type AdminSync, backupRelay } from "./commands.js";
import { type AdminResponse, htmlResponse, redirectResponse } from "./html.js";
import {
  type AccountRowView,
  type AccountStatus,
  accountPage,
  accountsPage,
  type AuditRowView,
  auditPage,
  deleteAccountPage,
  type DeviceRowView,
  type DeviceState,
  errorPage,
  type Flash,
  loginPage,
  overviewPage,
} from "./pages.js";

/** The admin surface answers with HTML; `http/server.ts` writes it verbatim. */
export type { AdminResponse } from "./html.js";

/**
 * The admin surface: authentication, routing, read queries and the action
 * dispatch of the self-hosted admin web interface. `http/server.ts` hands it
 * every request whose path starts with the configured admin path and writes the
 * response verbatim; `/v1` never reaches this module.
 *
 * With `RELAY_ADMIN_SECRET` unset the whole surface is `null`, so `http/server.ts`
 * falls through to its ordinary 404 and a deployment that forgot the variable is
 * not exposed.
 */

/** A `POST` body is at most this large; the admin forms carry a few short fields. */
const FORM_MAX_BYTES = 8 * 1024;
const ACCOUNT_LIST_LIMIT = 200;
const AUDIT_LIMIT = 200;
const AUDIT_KIND_LIMIT = 50;
/** How much of the ledger head hash a page shows: enough to compare by eye. */
const HEAD_HASH_PREFIX = 12;
const SEARCH_MAX_LENGTH = 254;
const FLASH_MAX_LENGTH = 200;
/** Issued codes wait in memory for one redirect, never in its URL or browser history. */
const ISSUED_CODE_HANDOFF_TTL_MS = 5 * 60_000;
const MAX_PENDING_ISSUED_CODES = 32;

export interface AdminSurfaceOptions {
  readonly config: RelayConfig;
  readonly db: RelayDb;
  /** Injected clock; the pages show uptime from the value it had at start. */
  readonly now: () => number;
  /** The SQLite file behind `db`; the overview shows its size when it is known. */
  readonly dbPath?: string;
  /**
   * What a state change tells the running relay (admin/commands.ts `AdminSync`):
   * the trust cache drops a chain that no longer exists, and live long
   * connections are closed. The admin socket and the admin pages share one
   * instance, so a command means the same thing whichever way it is run. Absent
   * only where there is no running relay to tell.
   */
  readonly sync?: AdminSync;
}

export interface AdminRequestInput {
  readonly method: string;
  readonly pathname: string;
  readonly query: URLSearchParams;
  readonly headers: IncomingHttpHeaders;
  readonly clientIp: string;
  /** The parsed `application/x-www-form-urlencoded` body of a `POST`. */
  readonly form: () => Promise<URLSearchParams>;
}

export interface AdminSurface {
  /** The configured admin path, `/admin` unless `RELAY_ADMIN_PATH` says otherwise. */
  readonly path: string;
  /** True for the admin path itself and everything under it, and nothing else. */
  matches(pathname: string): boolean;
  handle(input: AdminRequestInput): Promise<AdminResponse>;
}

/** `null` when no secret is configured: the surface does not exist then. */
export function createAdminSurface(options: AdminSurfaceOptions): AdminSurface | null {
  const secret = options.config.adminSecret;
  if (secret === null) return null;
  const path = options.config.adminPath;
  const auth = createAdminAuth({
    username: options.config.adminUsername,
    secret,
    adminPath: path,
    secureCookie: new URL(options.config.publicOrigin).protocol === "https:",
    now: options.now,
  });
  const startedAt = options.now();
  const context: ActionContext = { db: options.db, now: options.now };
  /*
   * Everything a state change tells the running relay, and nothing when there is
   * no running relay to tell (a surface built on its own): the rows are the
   * record either way.
   */
  const sync = options.sync;
  const issuedCodes = new Map<string, { accountId: string; code: string; expiresAt: number }>();

  function pruneIssuedCodes(at: number): void {
    for (const [id, pending] of issuedCodes) {
      if (pending.expiresAt <= at) issuedCodes.delete(id);
    }
  }

  function errorResponse(status: number, title: string, message: string, headers?: Record<string, string>): AdminResponse {
    return htmlResponse(status, errorPage({ path, status, title, message }), headers);
  }

  function withCookie(response: AdminResponse, cookie: string): AdminResponse {
    return { ...response, headers: { ...response.headers, "set-cookie": cookie } };
  }

  function redirectToAccount(accountId: string, result: ActionResult): AdminResponse {
    const parameters = new URLSearchParams({ flash: result.flash, ok: result.ok ? "1" : "0" });
    if (result.code !== undefined) {
      // Only an opaque, single-use handoff id reaches the URL. The plaintext
      // stays in this bounded in-memory map until the landing page consumes it.
      const at = options.now();
      pruneIssuedCodes(at);
      while (issuedCodes.size >= MAX_PENDING_ISSUED_CODES) {
        const oldest = issuedCodes.keys().next();
        if (oldest.done === true) break;
        issuedCodes.delete(oldest.value);
      }
      const handoffId = randomUUID();
      issuedCodes.set(handoffId, { accountId, code: result.code, expiresAt: at + ISSUED_CODE_HANDOFF_TTL_MS });
      parameters.set("issued", handoffId);
    }
    return redirectResponse(`${path}/accounts/${encodeURIComponent(accountId)}?${parameters.toString()}`);
  }

  function redirectToOverview(result: ActionResult): AdminResponse {
    const parameters = new URLSearchParams({ flash: result.flash, ok: result.ok ? "1" : "0" });
    return redirectResponse(`${path}?${parameters.toString()}`);
  }

  function redirectToAccounts(result: ActionResult): AdminResponse {
    const parameters = new URLSearchParams({ flash: result.flash, ok: result.ok ? "1" : "0" });
    // A code on a list page has no place to be shown once, so it never rides here.
    return redirectResponse(`${path}/accounts?${parameters.toString()}`);
  }

  function takeIssuedCode(accountId: string, query: URLSearchParams): string | null {
    const handoffId = query.get("issued");
    if (handoffId === null) return null;
    // Consume even an unknown, expired or wrong-account id. Replaying the URL or
    // supplying a well-formed code directly cannot make the page reveal one.
    const pending = issuedCodes.get(handoffId);
    issuedCodes.delete(handoffId);
    if (pending === undefined || pending.accountId !== accountId || pending.expiresAt <= options.now()) return null;
    return pending.code;
  }

  function readOverview(query: URLSearchParams): AdminResponse {
    const row = options.db.connection
      .prepare(
        `SELECT (SELECT COUNT(*) FROM accounts) AS accounts,
                (SELECT COUNT(*) FROM devices WHERE relay_state = 'active') AS active_devices,
                (SELECT COUNT(*) FROM devices WHERE relay_state = 'pending') AS pending_devices,
                (SELECT COUNT(*) FROM ledger_entries) AS ledger_entries,
                (SELECT COUNT(*) FROM ledger_acks) AS acks,
                (SELECT COALESCE(SUM(size), 0) FROM vault_objects) AS vault_bytes`,
      )
      .get();
    return htmlResponse(
      200,
      overviewPage({
        path,
        protocol: RELAY_PROTOCOL,
        publicOrigin: options.config.publicOrigin,
        listen: `${options.config.listen.host}:${options.config.listen.port}`,
        uptimeMs: options.now() - startedAt,
        counts: {
          accounts: numberOf(row?.accounts),
          activeDevices: numberOf(row?.active_devices),
          pendingDevices: numberOf(row?.pending_devices),
          ledgerEntries: numberOf(row?.ledger_entries),
          acks: numberOf(row?.acks),
          vaultBytes: numberOf(row?.vault_bytes),
        },
        dbFileBytes: dbFileBytes(options.dbPath),
        audit: readAudit(options.db, "", 10),
        flash: flashOfQuery(query),
      }),
    );
  }

  function readAccounts(query: URLSearchParams): AdminResponse {
    const search = (query.get("q") ?? "").trim().slice(0, SEARCH_MAX_LENGTH);
    const rows = options.db.connection
      .prepare(
        `SELECT a.id, a.email, a.status, a.created_at, a.genesis_device_id,
                (SELECT COUNT(*) FROM devices d WHERE d.account_id = a.id) AS device_count,
                (SELECT COUNT(*) FROM devices d WHERE d.account_id = a.id AND d.relay_state = 'pending') AS pending_count
         FROM accounts a
         WHERE (? = '' OR instr(lower(a.email), lower(?)) > 0)
         ORDER BY a.created_at DESC, a.id
         LIMIT ?`,
      )
      .all(search, search, ACCOUNT_LIST_LIMIT);
    const views: AccountRowView[] = rows.map((row) => ({
      id: String(row.id),
      email: String(row.email),
      status: accountStatus(row.status),
      devices: numberOf(row.device_count),
      pendingDevices: numberOf(row.pending_count),
      createdAt: numberOf(row.created_at),
      hasGenesis: row.genesis_device_id !== null && row.genesis_device_id !== undefined,
    }));
    return htmlResponse(200, accountsPage({ path, query: search, rows: views, flash: flashOfQuery(query) }));
  }

  function readAccount(accountId: string, query: URLSearchParams): AdminResponse | null {
    const account = options.db.connection
      .prepare("SELECT id, email, status, created_at, genesis_device_id FROM accounts WHERE id = ?")
      .get(accountId);
    if (account === undefined) return null;
    const deviceRows = options.db.connection
      .prepare(
        `SELECT device_id, label, platform, relay_state, sharing, created_at, last_seen_at
         FROM devices WHERE account_id = ? ORDER BY created_at, device_id`,
      )
      .all(accountId);
    const devices: DeviceRowView[] = deviceRows.map((row) => ({
      deviceId: String(row.device_id),
      label: String(row.label),
      platform: String(row.platform),
      relayState: deviceState(row.relay_state),
      sharing: numberOf(row.sharing) !== 0,
      createdAt: numberOf(row.created_at),
      lastSeenAt: row.last_seen_at === null || row.last_seen_at === undefined ? null : numberOf(row.last_seen_at),
    }));
    const sessions = options.db.connection
      .prepare(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(CASE WHEN revoked_at IS NULL THEN 1 ELSE 0 END), 0) AS live
         FROM auth_sessions WHERE account_id = ?`,
      )
      .get(accountId);
    const head = ledgerHead(options.db, accountId);
    const code = takeIssuedCode(accountId, query);
    return htmlResponse(
      200,
      accountPage({
        path,
        id: String(account.id),
        email: String(account.email),
        status: accountStatus(account.status),
        createdAt: numberOf(account.created_at),
        genesisDeviceId:
          account.genesis_device_id === null || account.genesis_device_id === undefined
            ? null
            : String(account.genesis_device_id),
        devices,
        ledger: head === null ? null : { seq: head.seq, headHashPrefix: head.headHash.slice(0, HEAD_HASH_PREFIX) },
        sessions: { live: numberOf(sessions?.live), total: numberOf(sessions?.total) },
        flash: flashOfQuery(query),
        issuedCode: code,
      }),
    );
  }

  function readAuditPage(query: URLSearchParams): AdminResponse {
    const requested = (query.get("kind") ?? "").trim().slice(0, 64);
    const kinds = options.db.connection
      .prepare("SELECT DISTINCT kind FROM audit_events ORDER BY kind LIMIT ?")
      .all(AUDIT_KIND_LIMIT)
      .map((row) => String(row.kind));
    const kind = kinds.includes(requested) ? requested : "";
    return htmlResponse(
      200,
      auditPage({ path, kind, kinds, rows: readAudit(options.db, kind, AUDIT_LIMIT), flash: flashOfQuery(query) }),
    );
  }

  /** A `GET` (or `HEAD`) route, or the failure to write. */
  function render(segments: readonly string[], query: URLSearchParams): AdminResponse {
    if (segments.length === 0) return readOverview(query);
    if (segments[0] === "accounts") {
      if (segments.length === 1) return readAccounts(query);
      if (segments.length === 2) {
        const page = readAccount(segments[1] ?? "", query);
        if (page !== null) return page;
        return errorResponse(404, "没有这个账号", "数据库中没有这个账号 ID。");
      }
    }
    if (segments[0] === "audit" && segments.length === 1) return readAuditPage(query);
    return errorResponse(404, "没有这个页面", "这个管理界面没有这个地址。");
  }

  /**
   * A `POST` action, after the cross-origin check and the form parse. Every
   * branch either changes rows through `actions.ts` — the same functions
   * `pi-relay-admin` runs — and then tells the running relay, or explains why
   * nothing changed. A destructive action needs a form field of its own; no GET
   * and no bare link can reach one.
   */
  function apply(segments: readonly string[], form: URLSearchParams, headers: IncomingHttpHeaders): AdminResponse {
    if (segments.length === 1 && segments[0] === "logout") {
      return withCookie(redirectResponse(`${path}/login`), auth.logout(headers));
    }
    if (segments.length === 1 && segments[0] === "accounts") {
      const email = (form.get("email") ?? "").trim();
      const result = createAccount(context, email);
      const created = result.ok ? accountByEmail(context, email) : null;
      // A fresh account opens on its own page, where its code is shown once.
      return created === null ? redirectToAccounts(result) : redirectToAccount(created.id, result);
    }
    if (segments.length === 1 && segments[0] === "backup") return backup();
    const accountId = segments[1] ?? "";
    if (segments.length === 3) {
      const action = segments[2];
      if (action === "delete") return applyDelete(accountId, form);
      if (action === "disable") return applyDisable(accountId);
      if (action === "enable") return redirectToAccount(accountId, enableAccount(context, accountId));
      if (action === "reset-trust") return applyResetTrust(accountId);
      if (action === "revoke-sessions") return redirectToAccount(accountId, revokeSessions(context, accountId));
      if (action === "issue-code") {
        const purpose = form.get("purpose");
        if (purpose !== "activate" && purpose !== "reset") {
          return errorResponse(400, "无效的请求", "签发代码需要 purpose=activate 或 purpose=reset。");
        }
        return redirectToAccount(accountId, issueSetupCode(context, accountId, purpose as SetupCodePurpose));
      }
    }
    if (segments.length === 5 && segments[2] === "devices") {
      const deviceId = segments[3] ?? "";
      if (segments[4] === "block") return applyBlockDevice(accountId, deviceId);
      if (segments[4] === "clear") return redirectToAccount(accountId, clearPendingDevice(context, accountId, deviceId));
    }
    return errorResponse(404, "没有这个操作", "这个管理界面没有这个操作。");
  }

  /**
   * The one row a confirmation needs before it destroys something, and the check
   * that the operator typed the address back.
   */
  function accountRow(accountId: string): { readonly id: string; readonly email: string } | null {
    const row = options.db.connection.prepare("SELECT id, email FROM accounts WHERE id = ?").get(accountId);
    if (row === undefined) return null;
    return { id: String(row.id), email: String(row.email) };
  }

  /** A disabled account may not hold a link either, exactly as the CLI has it. */
  function applyDisable(accountId: string): AdminResponse {
    const result = disableAccount(context, accountId);
    if (result.ok) sync?.blockLinks({ accountId }, "RELAY_ACCOUNT_DISABLED");
    return redirectToAccount(accountId, result);
  }

  /** The old chain is gone: the folded cache and every live link go with it. */
  function applyResetTrust(accountId: string): AdminResponse {
    const result = resetTrust(context, accountId);
    if (!result.ok) return redirectToAccounts(result);
    sync?.invalidateTrust(accountId);
    sync?.closeLinks(accountId, "the account trust was reset");
    return redirectToAccount(accountId, result);
  }

  /**
   * Deleting takes the devices, the chain and the vault with it and cannot be
   * undone, so the operator has to type the address back: a stray click posts an
   * empty field and only gets the confirmation page.
   */
  function applyDelete(accountId: string, form: URLSearchParams): AdminResponse {
    const account = accountRow(accountId);
    if (account === null) return errorResponse(404, "没有这个账号", "数据库中没有这个账号 ID。");
    const typed = (form.get("confirm") ?? "").trim();
    if (typed !== account.email) {
      return htmlResponse(
        200,
        deleteAccountPage({
          path,
          id: account.id,
          email: account.email,
          typed,
          error: typed === "" ? null : "输入的邮箱和这个账号不一致，还没有删除。",
        }),
      );
    }
    const result = deleteAccount(context, accountId);
    sync?.invalidateTrust(accountId);
    sync?.closeLinks(accountId, "the account was deleted");
    return redirectToAccounts(result);
  }

  /** `block-device` for one device of the page's own account. */
  function applyBlockDevice(accountId: string, deviceId: string): AdminResponse {
    const target = devicesOf(context, deviceId).find((candidate) => candidate.accountId === accountId);
    if (target === undefined) {
      return redirectToAccount(accountId, { ok: false, flash: `这个账号下没有设备 ${deviceId}` });
    }
    const result = blockDevice(context, target);
    if (result.ok) sync?.blockLinks(target, "DEVICE_BLOCKED");
    return redirectToAccount(accountId, result);
  }

  /** `backup`: the same online copy `pi-relay-admin backup` makes. */
  function backup(): AdminResponse {
    try {
      const file = backupRelay({ db: options.db, dataDir: options.config.dataDir, now: options.now });
      return redirectToOverview({ ok: true, flash: `已备份到 ${file}` });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return redirectToOverview({ ok: false, flash: `备份失败：${detail}` });
    }
  }

  return {
    path,
    matches(pathname: string): boolean {
      return pathname === path || pathname.startsWith(`${path}/`);
    },
    async handle(input: AdminRequestInput): Promise<AdminResponse> {
      const segments = segmentsOf(input.pathname, path);
      if (segments === null) return errorResponse(404, "没有这个页面", "这个管理界面没有这个地址。");
      const method = input.method.toUpperCase();

      // The login form is the only unauthenticated action. It uses the same
      // same-origin rule as every other POST before reading the submitted form.
      if (segments.length === 1 && segments[0] === "login") {
        if (method === "GET" || method === "HEAD") {
          return htmlResponse(200, loginPage({ path, username: options.config.adminUsername, error: null }));
        }
        if (method !== "POST") {
          return errorResponse(405, "方法不被允许", "登录页只接受 GET 和 POST。", { allow: "GET, POST" });
        }
        if (isCrossOrigin(input.headers, options.config.publicOrigin, options.config.dev)) {
          return errorResponse(403, "拒绝跨站请求", "这个请求来自另一个站点，已被拒绝。");
        }
        const form = await input.form();
        const username = (form.get("username") ?? "").trim();
        const result = auth.login(username, form.get("password") ?? "", input.clientIp);
        if (result.allowed) return withCookie(redirectResponse(path), result.cookie);
        if (result.reason === "throttled") {
          const seconds = Math.max(1, Math.ceil((result.retryAfterMs ?? 1000) / 1000));
          return htmlResponse(
            429,
            loginPage({ path, username, error: `尝试过于频繁，请 ${seconds} 秒后再试。` }),
            { "retry-after": String(seconds) },
          );
        }
        return htmlResponse(401, loginPage({ path, username, error: "管理员账号或密码错误。" }));
      }

      const gate = auth.check(input.headers, input.clientIp);
      if (!gate.allowed) {
        if (gate.reason === "throttled") {
          const seconds = Math.max(1, Math.ceil((gate.retryAfterMs ?? 1000) / 1000));
          return errorResponse(
            429,
            "尝试过于频繁",
            `凭据错误次数过多，请 ${seconds} 秒后再试。`,
            { "retry-after": String(seconds) },
          );
        }
        // Existing Basic clients keep their native challenge. A browser that
        // did not send Basic gets the real HTML login form instead.
        if (input.headers.authorization !== undefined) {
          return errorResponse(401, "需要管理凭据", "管理员账号或密码错误。", {
            "www-authenticate": 'Basic realm="relay admin", charset="UTF-8"',
          });
        }
        return htmlResponse(
          401,
          loginPage({ path, username: options.config.adminUsername, error: "请使用管理员账号和密码登录。" }),
        );
      }

      if (method === "GET" || method === "HEAD") {
        if (!isGetRoute(segments) && isPostRoute(segments)) {
          return errorResponse(405, "方法不被允许", "这个地址只接受 POST。", { allow: "POST" });
        }
        return render(segments, input.query);
      }
      if (method === "POST") {
        if (!isPostRoute(segments)) {
          return isGetRoute(segments)
            ? errorResponse(405, "方法不被允许", "这个地址只接受 GET。", { allow: "GET" })
            : errorResponse(404, "没有这个操作", "这个管理界面没有这个操作。");
        }
        // CSRF: a browser sends Origin (or at least Referer) on a form POST, and
        // a same-site form carries this relay's own host. Absent both, the
        // caller is not a browser form and the credential is the gate.
        if (isCrossOrigin(input.headers, options.config.publicOrigin, options.config.dev)) {
          return errorResponse(403, "拒绝跨站请求", "这个请求来自另一个站点，已被拒绝。");
        }
        const form = await input.form();
        return apply(segments, form, input.headers);
      }
      return errorResponse(405, "方法不被允许", "这个管理界面只接受 GET 和 POST。", { allow: "GET, POST" });
    },
  };
}

/** The admin path's own segments; `null` when the path escapes the admin path. */
function segmentsOf(pathname: string, adminPath: string): string[] | null {
  if (pathname === adminPath) return [];
  if (!pathname.startsWith(`${adminPath}/`)) return null;
  const segments: string[] = [];
  for (const raw of pathname.slice(adminPath.length + 1).split("/")) {
    try {
      segments.push(decodeURIComponent(raw));
    } catch {
      return null;
    }
  }
  return segments;
}

function isGetRoute(segments: readonly string[]): boolean {
  if (segments.length === 0) return true;
  if (segments[0] === "login") return segments.length === 1;
  if (segments[0] === "audit") return segments.length === 1;
  if (segments[0] === "accounts") return segments.length === 1 || segments.length === 2;
  return false;
}

function isPostRoute(segments: readonly string[]): boolean {
  if (segments.length === 1) {
    return segments[0] === "accounts" || segments[0] === "backup" || segments[0] === "login" || segments[0] === "logout";
  }
  if (segments[0] !== "accounts") return false;
  if (segments.length === 3) {
    return (
      segments[2] === "delete" ||
      segments[2] === "disable" ||
      segments[2] === "enable" ||
      segments[2] === "issue-code" ||
      segments[2] === "reset-trust" ||
      segments[2] === "revoke-sessions"
    );
  }
  return (
    segments.length === 5 &&
    segments[2] === "devices" &&
    (segments[4] === "block" || segments[4] === "clear")
  );
}

/**
 * True when a `POST` comes from another origin. Production accepts only the
 * configured public origin. Development additionally accepts same-protocol,
 * same-port aliases when both the configured and supplied hosts are loopback.
 * A local development browser may send `Origin: null`; it is accepted only
 * when the configured public host and request Host are both loopback.
 */
function isCrossOrigin(headers: IncomingHttpHeaders, publicOrigin: string, allowLoopbackAliases: boolean): boolean {
  const source = firstHeader(headers.origin) ?? firstHeader(headers.referer);
  if (source === undefined) return false;
  try {
    // The request Host is never an authority in production. The narrow local
    // exception covers browser runtimes that use a null Origin for local pages.
    const expectedUrl = new URL(publicOrigin);
    if (source === "null") {
      const host = firstHeader(headers.host);
      if (!allowLoopbackAliases || host === undefined || !isLoopbackHost(expectedUrl.hostname)) return true;
      const hostUrl = new URL(`${expectedUrl.protocol}//${host}`);
      return !isLoopbackHost(hostUrl.hostname);
    }
    const sourceUrl = new URL(source);
    if (sourceUrl.origin === expectedUrl.origin) return false;
    return !(
      allowLoopbackAliases &&
      sourceUrl.protocol === expectedUrl.protocol &&
      sourceUrl.port === expectedUrl.port &&
      isLoopbackHost(sourceUrl.hostname) &&
      isLoopbackHost(expectedUrl.hostname)
    );
  } catch {
    return true;
  }
}

function isLoopbackHost(host: string): boolean {
  const bare = (host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host).toLowerCase();
  return bare === "localhost" || bare === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(bare);
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function readAudit(db: RelayDb, kind: string, limit: number): readonly AuditRowView[] {
  const rows = db.connection
    .prepare(
      `SELECT id, account_id, device_id, kind, outcome, created_at FROM audit_events
       WHERE (? = '' OR kind = ?) ORDER BY created_at DESC, id DESC LIMIT ?`,
    )
    .all(kind, kind, limit);
  return rows.map((row) => ({
    id: numberOf(row.id),
    kind: String(row.kind),
    accountId: optionalText(row.account_id),
    deviceId: optionalText(row.device_id),
    outcome: optionalText(row.outcome),
    createdAt: numberOf(row.created_at),
  }));
}

/** The flash an action left in the redirect's query; bounded and always escaped later. */
function flashOfQuery(query: URLSearchParams): Flash | null {
  const message = query.get("flash");
  if (message === null || message === "") return null;
  return { message: message.slice(0, FLASH_MAX_LENGTH), ok: query.get("ok") !== "0" };
}

/**
 * The size of the SQLite file. Informational only, so a missing or unreadable
 * file shows `—` instead of failing the page.
 */
function dbFileBytes(path: string | undefined): number | null {
  if (path === undefined) return null;
  try {
    return statSync(path).size;
  } catch {
    return null;
  }
}

function numberOf(value: unknown): number {
  return typeof value === "number" ? value : Number(value ?? 0);
}

function optionalText(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function accountStatus(value: unknown): AccountStatus {
  return String(value) === "disabled" ? "disabled" : "active";
}

function deviceState(value: unknown): DeviceState {
  const state = String(value);
  if (state === "active" || state === "blocked") return state;
  return "pending";
}

/** Exported for the transport, which bounds the body before it is parsed here. */
export const ADMIN_FORM_MAX_BYTES = FORM_MAX_BYTES;
