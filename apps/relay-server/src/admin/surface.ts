import { statSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import { RELAY_PROTOCOL } from "@pi-harbor/shared/relay";
import type { RelayConfig } from "../config.js";
import type { RelayDb } from "../db/relay-db.js";
import { ledgerHead } from "../http/context.js";
import {
  type ActionContext,
  type ActionResult,
  clearPendingDevice,
  disableAccount,
  enableAccount,
  isSetupCode,
  issueSetupCode,
  revokeSessions,
  type SetupCodePurpose,
} from "./actions.js";
import { createAdminAuth } from "./auth.js";
import { type AdminResponse, htmlResponse, redirectResponse } from "./html.js";
import {
  type AccountRowView,
  type AccountStatus,
  accountPage,
  accountsPage,
  type AuditRowView,
  auditPage,
  type DeviceRowView,
  type DeviceState,
  errorPage,
  type Flash,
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

export interface AdminSurfaceOptions {
  readonly config: RelayConfig;
  readonly db: RelayDb;
  /** Injected clock; the pages show uptime from the value it had at start. */
  readonly now: () => number;
  /** The SQLite file behind `db`; the overview shows its size when it is known. */
  readonly dbPath?: string;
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
  const auth = createAdminAuth({ secret, now: options.now });
  const startedAt = options.now();
  const context: ActionContext = { db: options.db, now: options.now };

  function errorResponse(status: number, title: string, message: string, headers?: Record<string, string>): AdminResponse {
    return htmlResponse(status, errorPage({ path, status, title, message }), headers);
  }

  function redirectToAccount(accountId: string, result: ActionResult): AdminResponse {
    const parameters = new URLSearchParams({ flash: result.flash, ok: result.ok ? "1" : "0" });
    // The code rides in the redirect and is shown once; it is never stored in
    // plaintext, never audited and never logged.
    if (result.code !== undefined) parameters.set("code", result.code);
    return redirectResponse(`${path}/accounts/${encodeURIComponent(accountId)}?${parameters.toString()}`);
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
    const code = query.get("code");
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
        issuedCode: code !== null && isSetupCode(code) ? code : null,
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

  /** A `POST` action, after the cross-origin check and the form parse. */
  function apply(segments: readonly string[], form: URLSearchParams): AdminResponse {
    const accountId = segments[1] ?? "";
    if (segments.length === 3) {
      const action = segments[2];
      if (action === "disable") return redirectToAccount(accountId, disableAccount(context, accountId));
      if (action === "enable") return redirectToAccount(accountId, enableAccount(context, accountId));
      if (action === "revoke-sessions") return redirectToAccount(accountId, revokeSessions(context, accountId));
      if (action === "issue-code") {
        const purpose = form.get("purpose");
        if (purpose !== "activate" && purpose !== "reset") {
          return errorResponse(400, "无效的请求", "签发代码需要 purpose=activate 或 purpose=reset。");
        }
        return redirectToAccount(accountId, issueSetupCode(context, accountId, purpose as SetupCodePurpose));
      }
    }
    if (segments.length === 5 && segments[2] === "devices" && segments[4] === "clear") {
      return redirectToAccount(accountId, clearPendingDevice(context, accountId, segments[3] ?? ""));
    }
    return errorResponse(404, "没有这个操作", "这个管理界面没有这个操作。");
  }

  return {
    path,
    matches(pathname: string): boolean {
      return pathname === path || pathname.startsWith(`${path}/`);
    },
    async handle(input: AdminRequestInput): Promise<AdminResponse> {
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
        return errorResponse(401, "需要管理凭据", "这个管理界面需要 HTTP Basic 凭据。", {
          "www-authenticate": 'Basic realm="relay admin", charset="UTF-8"',
        });
      }

      const segments = segmentsOf(input.pathname, path);
      if (segments === null) return errorResponse(404, "没有这个页面", "这个管理界面没有这个地址。");

      const method = input.method.toUpperCase();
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
        // caller is not a browser form and the Basic credential is the gate.
        if (isCrossOrigin(input.headers, options.config.publicOrigin)) {
          return errorResponse(403, "拒绝跨站请求", "这个请求来自另一个站点，已被拒绝。");
        }
        const form = await input.form();
        return apply(segments, form);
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
  if (segments[0] === "audit") return segments.length === 1;
  if (segments[0] === "accounts") return segments.length === 1 || segments.length === 2;
  return false;
}

function isPostRoute(segments: readonly string[]): boolean {
  if (segments[0] !== "accounts") return false;
  if (segments.length === 3) {
    return (
      segments[2] === "disable" ||
      segments[2] === "enable" ||
      segments[2] === "issue-code" ||
      segments[2] === "revoke-sessions"
    );
  }
  return segments.length === 5 && segments[2] === "devices" && segments[4] === "clear";
}

/**
 * True when a `POST` says it came from another site. Only an origin the relay
 * can compare is accepted; `Origin: null` and an unparsable value are refused.
 */
function isCrossOrigin(headers: IncomingHttpHeaders, fallbackOrigin: string): boolean {
  const source = firstHeader(headers.origin) ?? firstHeader(headers.referer);
  if (source === undefined) return false;
  const host = firstHeader(headers.host) ?? new URL(fallbackOrigin).host;
  try {
    return new URL(source).host !== host;
  } catch {
    return true;
  }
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
