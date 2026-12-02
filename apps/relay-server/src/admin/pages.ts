import {
  document,
  escapeHtml,
  formatBytes,
  formatDuration,
  formatTimestamp,
  type NavSection,
} from "./html.js";

/**
 * The four admin pages, as pure functions of a view record (admin design:
 * hand-written HTML, no framework, no client script). Nothing here reads the
 * database or the clock, and every dynamic value goes through `escapeHtml`, so
 * a page can carry an operator-supplied string — an email fragment, a search
 * term, a flash message — without it becoming markup.
 *
 * The views deliberately carry no password hash, no token, no wrapped key and
 * no ledger body: they are the whole set of columns these pages can show.
 */

export type AccountStatus = "active" | "disabled";
export type DeviceState = "pending" | "active" | "blocked";

/** The one-line result an action leaves on the page it redirects to. */
export interface Flash {
  readonly message: string;
  readonly ok: boolean;
}

export interface AuditRowView {
  readonly id: number;
  readonly kind: string;
  readonly accountId: string | null;
  readonly deviceId: string | null;
  readonly outcome: string | null;
  readonly createdAt: number;
}

export interface OverviewCounts {
  readonly accounts: number;
  readonly activeDevices: number;
  readonly pendingDevices: number;
  readonly ledgerEntries: number;
  readonly acks: number;
  readonly vaultBytes: number;
}

export interface OverviewView {
  readonly path: string;
  readonly protocol: string;
  readonly publicOrigin: string;
  readonly listen: string;
  readonly uptimeMs: number;
  readonly counts: OverviewCounts;
  /** `null` when the database file could not be read (an in-memory database, an unreadable directory). */
  readonly dbFileBytes: number | null;
  readonly audit: readonly AuditRowView[];
  readonly flash: Flash | null;
}

export interface AccountRowView {
  readonly id: string;
  readonly email: string;
  readonly status: AccountStatus;
  readonly devices: number;
  readonly pendingDevices: number;
  readonly createdAt: number;
  /** True when a genesis device is recorded, i.e. the trust root exists. */
  readonly hasGenesis: boolean;
}

export interface AccountsView {
  readonly path: string;
  readonly query: string;
  readonly rows: readonly AccountRowView[];
  readonly flash: Flash | null;
}

export interface DeviceRowView {
  readonly deviceId: string;
  readonly label: string;
  readonly platform: string;
  readonly relayState: DeviceState;
  readonly sharing: boolean;
  readonly createdAt: number;
  readonly lastSeenAt: number | null;
}

export interface AccountView {
  readonly path: string;
  readonly id: string;
  readonly email: string;
  readonly status: AccountStatus;
  readonly createdAt: number;
  readonly genesisDeviceId: string | null;
  readonly devices: readonly DeviceRowView[];
  /** `seq` and a prefix of the head hash; never an entry body. */
  readonly ledger: { readonly seq: number; readonly headHashPrefix: string } | null;
  readonly sessions: { readonly live: number; readonly total: number };
  readonly flash: Flash | null;
  /** The code an action just issued, shown once and never again. */
  readonly issuedCode: string | null;
}

export interface AuditView {
  readonly path: string;
  readonly kind: string;
  readonly kinds: readonly string[];
  readonly rows: readonly AuditRowView[];
  readonly flash: Flash | null;
}

export interface ErrorView {
  readonly path: string;
  readonly status: number;
  readonly title: string;
  readonly message: string;
}

/* ---------- shared fragments ---------- */

function flashOf(flash: Flash | null): string {
  if (flash === null) return "";
  const style = flash.ok ? "flash" : "flash warn";
  return `<p class="${style}">${escapeHtml(flash.message)}</p>`;
}

/** A `POST` button; `field` is the one hidden input some actions need. */
function postForm(action: string, label: string, field?: { readonly name: string; readonly value: string }): string {
  const hidden =
    field === undefined
      ? ""
      : `<input type="hidden" name="${escapeHtml(field.name)}" value="${escapeHtml(field.value)}">`;
  return `<form method="post" action="${escapeHtml(action)}">${hidden}<button type="submit">${escapeHtml(label)}</button></form>`;
}

function accountHref(path: string, accountId: string): string {
  return `${path}/accounts/${encodeURIComponent(accountId)}`;
}

function statusLabel(status: AccountStatus): string {
  return status === "active" ? "正常" : "已停用";
}

function stateLabel(state: DeviceState): string {
  if (state === "active") return "受信任";
  if (state === "pending") return "待配对";
  return "已移除";
}

function auditTable(rows: readonly AuditRowView[]): string {
  if (rows.length === 0) return `<p class="muted">还没有审计事件。</p>`;
  const body = rows
    .map(
      (row) =>
        `<tr><td>${escapeHtml(formatTimestamp(row.createdAt))}</td><td>${escapeHtml(row.kind)}</td>` +
        `<td>${escapeHtml(row.accountId ?? "—")}</td><td>${escapeHtml(row.deviceId ?? "—")}</td>` +
        `<td>${escapeHtml(row.outcome ?? "—")}</td></tr>`,
    )
    .join("");
  return `<table><thead><tr><th>时间</th><th>类型</th><th>账号</th><th>设备</th><th>结果</th></tr></thead><tbody>${body}</tbody></table>`;
}

function page(title: string, path: string, active: NavSection, body: string): string {
  return document({ title, path, active, body });
}

/* ---------- 概览 ---------- */

export function overviewPage(view: OverviewView): string {
  const counts: readonly { readonly label: string; readonly value: string }[] = [
    { label: "账号", value: String(view.counts.accounts) },
    { label: "受信任设备", value: String(view.counts.activeDevices) },
    { label: "待配对设备", value: String(view.counts.pendingDevices) },
    { label: "账本条目", value: String(view.counts.ledgerEntries) },
    { label: "账本确认", value: String(view.counts.acks) },
    { label: "保险库内容", value: formatBytes(view.counts.vaultBytes) },
  ];
  const counters = counts
    .map(
      (count) =>
        `<div><div class="muted">${escapeHtml(count.label)}</div><div class="value">${escapeHtml(count.value)}</div></div>`,
    )
    .join("");
  const recent = view.audit.slice(0, 10);
  const body = `<h1>概览</h1>
${flashOf(view.flash)}
<dl>
<dt>协议版本</dt><dd>${escapeHtml(view.protocol)}</dd>
<dt>运行时长</dt><dd>${escapeHtml(formatDuration(view.uptimeMs))}</dd>
<dt>监听地址</dt><dd>${escapeHtml(view.listen)}</dd>
<dt>公开地址</dt><dd>${escapeHtml(view.publicOrigin)}</dd>
<dt>数据库文件</dt><dd>${escapeHtml(view.dbFileBytes === null ? "—" : formatBytes(view.dbFileBytes))}</dd>
</dl>
<h2>计数</h2>
<div class="counts">${counters}</div>
<h2>最近 10 条审计事件</h2>
${auditTable(recent)}`;
  return page("概览", view.path, "overview", body);
}

/* ---------- 账号 ---------- */

export function accountsPage(view: AccountsView): string {
  const rows = view.rows
    .map((row) => {
      const actions = [
        row.status === "active"
          ? postForm(`${view.path}/accounts/${encodeURIComponent(row.id)}/disable`, "停用")
          : postForm(`${view.path}/accounts/${encodeURIComponent(row.id)}/enable`, "启用"),
        postForm(`${view.path}/accounts/${encodeURIComponent(row.id)}/issue-code`, "发开通码", {
          name: "purpose",
          value: "activate",
        }),
        postForm(`${view.path}/accounts/${encodeURIComponent(row.id)}/issue-code`, "发重置码", {
          name: "purpose",
          value: "reset",
        }),
      ].join("");
      return (
        `<tr><td><a href="${escapeHtml(accountHref(view.path, row.id))}">${escapeHtml(row.id)}</a></td>` +
        `<td>${escapeHtml(row.email)}</td>` +
        `<td>${escapeHtml(statusLabel(row.status))}</td>` +
        `<td>${escapeHtml(String(row.devices))}（待配对 ${escapeHtml(String(row.pendingDevices))}）</td>` +
        `<td>${escapeHtml(formatTimestamp(row.createdAt))}</td>` +
        `<td>${row.hasGenesis ? "是" : '<span class="muted">否</span>'}</td>` +
        `<td>${actions}</td></tr>`
      );
    })
    .join("");
  const table =
    view.rows.length === 0
      ? `<p class="muted">没有匹配的账号。</p>`
      : `<table><thead><tr><th>账号 ID</th><th>邮箱</th><th>状态</th><th>设备</th><th>创建时间</th>` +
        `<th>创世设备</th><th>操作</th></tr></thead><tbody>${rows}</tbody></table>`;
  const body = `<h1>账号</h1>
${flashOf(view.flash)}
<form method="get" action="${escapeHtml(`${view.path}/accounts`)}">
<input type="search" name="q" value="${escapeHtml(view.query)}" placeholder="邮箱片段" aria-label="按邮箱片段搜索">
<button type="submit">搜索</button>
</form>
${table}
<p class="muted">最多显示 200 个账号。签发开通码/重置码后，代码只在跳转后的账号详情页显示一次。</p>`;
  return page("账号", view.path, "accounts", body);
}

/* ---------- 账号详情 ---------- */

export function accountPage(view: AccountView): string {
  const href = accountHref(view.path, view.id);
  const actions = [
    view.status === "active"
      ? postForm(`${href}/disable`, "停用账号")
      : postForm(`${href}/enable`, "启用账号"),
    postForm(`${href}/issue-code`, "签发开通码", { name: "purpose", value: "activate" }),
    postForm(`${href}/issue-code`, "签发重置码", { name: "purpose", value: "reset" }),
    postForm(`${href}/revoke-sessions`, "结束全部会话"),
  ].join("");
  const code =
    view.issuedCode === null
      ? ""
      : `<h2>新签发的代码</h2>
<p class="flash warn">这段代码只在这里显示一次，请立刻交给用户；离开本页后无法再次查看。</p>
<p><span class="code">${escapeHtml(view.issuedCode)}</span></p>
<p class="muted">24 小时内有效，且只能使用一次。</p>`;
  const ledger =
    view.ledger === null
      ? "还没有条目"
      : `#${escapeHtml(String(view.ledger.seq))} · ${escapeHtml(view.ledger.headHashPrefix)}`;
  const deviceRows = view.devices
    .map((device) => {
      const clear =
        device.relayState === "pending"
          ? postForm(
              `${href}/devices/${encodeURIComponent(device.deviceId)}/clear`,
              "清除待配对设备",
            )
          : `<span class="muted">—</span>`;
      return (
        `<tr><td>${escapeHtml(device.deviceId)}</td>` +
        `<td>${escapeHtml(device.label)}<br><span class="muted">${escapeHtml(device.platform)}</span></td>` +
        `<td>${escapeHtml(stateLabel(device.relayState))}</td>` +
        `<td>${device.sharing ? "共享中" : '<span class="muted">未共享</span>'}</td>` +
        `<td>${escapeHtml(device.lastSeenAt === null ? "从未" : formatTimestamp(device.lastSeenAt))}</td>` +
        `<td>${clear}</td></tr>`
      );
    })
    .join("");
  const devices =
    view.devices.length === 0
      ? `<p class="muted">这个账号还没有设备。</p>`
      : `<table><thead><tr><th>设备 ID</th><th>名称</th><th>中继状态</th><th>共享</th><th>最近在线</th>` +
        `<th>操作</th></tr></thead><tbody>${deviceRows}</tbody></table>`;
  const body = `<h1>账号详情</h1>
${flashOf(view.flash)}
<dl>
<dt>账号 ID</dt><dd>${escapeHtml(view.id)}</dd>
<dt>邮箱</dt><dd>${escapeHtml(view.email)}</dd>
<dt>状态</dt><dd>${escapeHtml(statusLabel(view.status))}</dd>
<dt>创建时间</dt><dd>${escapeHtml(formatTimestamp(view.createdAt))}</dd>
<dt>创世设备</dt><dd>${escapeHtml(view.genesisDeviceId ?? "—")}</dd>
<dt>账本头</dt><dd>${ledger}</dd>
<dt>会话</dt><dd>活跃 ${escapeHtml(String(view.sessions.live))} / 共 ${escapeHtml(String(view.sessions.total))}</dd>
</dl>
<h2>操作</h2>
<p>${actions}</p>
<p class="muted"><a href="${escapeHtml(`${view.path}/accounts`)}">返回账号列表</a></p>
${code}
<h2>设备</h2>
${devices}
<p class="muted">只有待配对设备可以清除；已受信任的设备必须由账号自己通过账本移除。</p>`;
  return page("账号详情", view.path, "accounts", body);
}

/* ---------- 审计 ---------- */

export function auditPage(view: AuditView): string {
  const options = [`<option value="">全部类型</option>`]
    .concat(
      view.kinds.map(
        (kind) =>
          `<option value="${escapeHtml(kind)}"${kind === view.kind ? " selected" : ""}>${escapeHtml(kind)}</option>`,
      ),
    )
    .join("");
  const body = `<h1>审计</h1>
${flashOf(view.flash)}
<form method="get" action="${escapeHtml(`${view.path}/audit`)}">
<select name="kind" aria-label="按类型筛选">${options}</select>
<button type="submit">筛选</button>
</form>
<p class="muted">最近 200 条审计事件，最新的在前。审计只记录事件，不记录代码、密码、令牌或密钥。</p>
${auditTable(view.rows)}`;
  return page("审计", view.path, "audit", body);
}

/* ---------- 失败页 ---------- */

export function errorPage(view: ErrorView): string {
  const body = `<h1>${escapeHtml(String(view.status))} · ${escapeHtml(view.title)}</h1>
<p>${escapeHtml(view.message)}</p>
<p class="muted"><a href="${escapeHtml(view.path)}">返回概览</a></p>`;
  return page(view.title, view.path, "none", body);
}
