import {
  BRAND_MARK,
  document,
  escapeHtml,
  formatBytes,
  formatDuration,
  formatTimestamp,
  type NavSection,
} from "./html.js";

/**
 * The admin pages, as pure functions of a view record (admin design:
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

export interface DeleteAccountView {
  readonly path: string;
  readonly id: string;
  readonly email: string;
  /** What the operator typed, echoed back so a typo does not empty the field. */
  readonly typed: string;
  /** Shown when the typed address did not match; `null` on the first look. */
  readonly error: string | null;
}

/* ---------- shared fragments ---------- */

type ButtonTone = "primary" | "secondary" | "ghost" | "danger" | "solid-danger";
type BadgeTone = "neutral" | "success" | "warning" | "danger";

function flashOf(flash: Flash | null): string {
  if (flash === null) return "";
  const style = flash.ok ? "flash" : "flash warn";
  return `<div class="${style}" role="${flash.ok ? "status" : "alert"}">${escapeHtml(flash.message)}</div>`;
}

function badge(label: string, tone: BadgeTone = "neutral"): string {
  return `<span class="badge${tone === "neutral" ? "" : ` ${tone}`}">${escapeHtml(label)}</span>`;
}

function pageHead(title: string, subtitle: string, aside = ""): string {
  return `<div class="page-head"><div><h1>${escapeHtml(title)}</h1><p class="page-subtitle">${escapeHtml(subtitle)}</p></div>${aside}</div>`;
}

/** A `POST` button; `field` is the one hidden input some actions need. */
function postForm(
  action: string,
  label: string,
  field?: { readonly name: string; readonly value: string },
  tone: ButtonTone = "secondary",
  small = false,
): string {
  const hidden =
    field === undefined
      ? ""
      : `<input type="hidden" name="${escapeHtml(field.name)}" value="${escapeHtml(field.value)}">`;
  const style = `btn${tone === "secondary" ? "" : ` ${tone}`}${small ? " small" : ""}`;
  return `<form method="post" action="${escapeHtml(action)}">${hidden}<button class="${style}" type="submit">${escapeHtml(label)}</button></form>`;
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
  if (rows.length === 0) return `<div class="empty">还没有审计事件。</div>`;
  const body = rows
    .map((row) => {
      const outcome =
        row.outcome === null
          ? `<span class="muted">—</span>`
          : badge(row.outcome, row.outcome === "ok" ? "success" : row.outcome === "refused" ? "danger" : "neutral");
      return (
        `<tr><td class="nowrap" data-label="时间">${escapeHtml(formatTimestamp(row.createdAt))}</td>` +
        `<td data-label="类型"><span class="mono">${escapeHtml(row.kind)}</span></td>` +
        `<td class="cell-id" data-label="账号"><span class="mono">${escapeHtml(row.accountId ?? "—")}</span></td>` +
        `<td class="cell-id" data-label="设备"><span class="mono">${escapeHtml(row.deviceId ?? "—")}</span></td>` +
        `<td data-label="结果">${outcome}</td></tr>`
      );
    })
    .join("");
  return `<div class="table-wrap"><table class="data-table audit-table"><thead><tr><th>时间</th><th>类型</th><th>账号</th><th>设备</th><th>结果</th></tr></thead><tbody>${body}</tbody></table></div>`;
}

function page(title: string, path: string, active: NavSection, body: string): string {
  return document({ title, path, active, body, logout: true });
}

export interface LoginView {
  readonly path: string;
  readonly username: string;
  readonly error: string | null;
}

export function loginPage(view: LoginView): string {
  const error = view.error === null ? "" : `<div class="flash warn" role="alert">${escapeHtml(view.error)}</div>`;
  const body = `<section class="login-card">
<span class="brand-mark large" aria-hidden="true">${BRAND_MARK}</span>
<p class="eyebrow">pi-relay 管理控制台</p>
<h1>管理员登录</h1>
<p class="login-lead">使用管理员账号和密码进入控制台。</p>
${error}
<form class="stack-form" method="post" action="${escapeHtml(`${view.path}/login`)}">
<div class="field"><label for="username">管理员账号</label>
<input type="text" id="username" name="username" value="${escapeHtml(view.username)}" placeholder="admin" autocomplete="username" required maxlength="64"></div>
<div class="field"><label for="password">管理员密码</label>
<input type="password" id="password" name="password" placeholder="请输入管理员密码" autocomplete="current-password" required maxlength="4096"></div>
<button class="btn primary block" type="submit">登录控制台</button>
</form>
<p class="login-foot">仅限授权管理员访问 · 会话最长 8 小时有效</p>
</section>`;
  return document({ title: "管理员登录", path: view.path, active: "none", body, logout: false });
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
        `<div class="stat"><dt class="stat-label">${escapeHtml(count.label)}</dt><dd class="stat-value">${escapeHtml(count.value)}</dd></div>`,
    )
    .join("");
  const recent = view.audit.slice(0, 10);
  const body = `${pageHead("概览", "中继运行状态与关键数据")}
${flashOf(view.flash)}
<dl class="stats">${counters}</dl>
<div class="overview-grid">
<section class="panel">
<h2>运行信息</h2>
<dl class="info-grid">
<div class="info-item"><dt>协议版本</dt><dd>${escapeHtml(view.protocol)}</dd></div>
<div class="info-item"><dt>运行时长</dt><dd>${escapeHtml(formatDuration(view.uptimeMs))}</dd></div>
<div class="info-item"><dt>监听地址</dt><dd class="mono">${escapeHtml(view.listen)}</dd></div>
<div class="info-item"><dt>公开地址</dt><dd class="mono">${escapeHtml(view.publicOrigin)}</dd></div>
<div class="info-item"><dt>数据库文件</dt><dd>${escapeHtml(view.dbFileBytes === null ? "—" : formatBytes(view.dbFileBytes))}</dd></div>
</dl>
</section>
<section class="panel backup-panel">
<h2>备份</h2>
${postForm(`${view.path}/backup`, "立即备份", undefined, "primary")}
<p class="note">在线备份写到数据目录下的 backups/，只保留最近 7 份；恢复要停服务并替换数据库文件。</p>
</section>
</div>
<section class="panel">
<div class="panel-head"><h2>最近 10 条审计事件</h2><a class="btn ghost small" href="${escapeHtml(`${view.path}/audit`)}">查看全部</a></div>
${auditTable(recent)}
</section>`;
  return page("概览", view.path, "overview", body);
}

/* ---------- 账号 ---------- */

export function accountsPage(view: AccountsView): string {
  const rows = view.rows
    .map((row) => {
      const href = `${view.path}/accounts/${encodeURIComponent(row.id)}`;
      const actions = [
        row.status === "active"
          ? postForm(`${href}/disable`, "停用", undefined, "danger", true)
          : postForm(`${href}/enable`, "启用", undefined, "secondary", true),
        postForm(`${href}/issue-code`, "生成激活码", { name: "purpose", value: "activate" }, "primary", true),
        postForm(`${href}/issue-code`, "重置码", { name: "purpose", value: "reset" }, "secondary", true),
      ].join("");
      return (
        `<tr><td data-label="账号"><a class="account-link" href="${escapeHtml(accountHref(view.path, row.id))}"><strong>${escapeHtml(row.email)}</strong><span class="mono">${escapeHtml(row.id)}</span></a></td>` +
        `<td data-label="状态">${badge(statusLabel(row.status), row.status === "active" ? "success" : "neutral")}</td>` +
        `<td data-label="设备"><span>${escapeHtml(String(row.devices))} 台</span>${row.pendingDevices > 0 ? `<br><span class="muted">待配对 ${escapeHtml(String(row.pendingDevices))}</span>` : ""}</td>` +
        `<td class="nowrap" data-label="创建时间">${escapeHtml(formatTimestamp(row.createdAt))}</td>` +
        `<td data-label="创世设备">${row.hasGenesis ? badge("是", "success") : badge("否")}</td>` +
        `<td class="actions-cell" data-label="操作"><div class="actions">${actions}</div></td></tr>`
      );
    })
    .join("");
  const table =
    view.rows.length === 0
      ? `<div class="empty">没有匹配的账号。</div>`
      : `<div class="table-wrap"><table class="data-table accounts-table"><thead><tr><th>账号</th><th>状态</th><th>设备</th><th>创建时间</th>` +
        `<th>创世设备</th><th>操作</th></tr></thead><tbody>${rows}</tbody></table></div>`;
  const body = `${pageHead("账号", "管理用户账号与一次性激活码")}
${flashOf(view.flash)}
<section class="panel create-panel">
<h2>新建账号</h2>
<form class="inline-form" method="post" action="${escapeHtml(`${view.path}/accounts`)}">
<input type="text" name="email" placeholder="user@example.com" aria-label="新账号的邮箱地址" autocomplete="off" spellcheck="false" required>
<button class="btn primary" type="submit">创建并生成激活码</button>
</form>
<p class="note">新账号没有口令；创建后立即显示的一次性激活码（开通码）24 小时内有效，只显示这一次。</p>
</section>
<section class="panel">
<div class="panel-head">
<h2>账号列表</h2>
<form class="inline-form search-form" method="get" action="${escapeHtml(`${view.path}/accounts`)}">
<input type="search" name="q" value="${escapeHtml(view.query)}" placeholder="按邮箱片段搜索" aria-label="按邮箱片段搜索">
<button class="btn" type="submit">搜索</button>
</form>
</div>
${table}
<p class="note">最多显示 200 个账号。签发开通码或重置码后，代码只在跳转后的账号详情页显示一次。</p>
</section>`;
  return page("账号", view.path, "accounts", body);
}

/* ---------- 账号详情 ---------- */

export function accountPage(view: AccountView): string {
  const href = accountHref(view.path, view.id);
  const actions = [
    view.status === "active"
      ? postForm(`${href}/disable`, "停用账号", undefined, "danger")
      : postForm(`${href}/enable`, "启用账号"),
    postForm(`${href}/issue-code`, "手动生成激活码", { name: "purpose", value: "activate" }, "primary"),
    postForm(`${href}/issue-code`, "签发重置码", { name: "purpose", value: "reset" }),
    postForm(`${href}/revoke-sessions`, "结束全部会话"),
    postForm(`${href}/reset-trust`, "重置信任链", undefined, "danger"),
    // This one only opens the confirmation page; it deletes nothing by itself.
    postForm(`${href}/delete`, "删除账号…", undefined, "solid-danger"),
  ].join("");
  const code =
    view.issuedCode === null
      ? ""
      : `<section class="panel code-panel">
<h2>新签发的代码</h2>
<p class="flash warn" role="alert">这段代码只在这里显示一次，请立刻交给用户；离开本页后无法再次查看。</p>
<p><span class="code">${escapeHtml(view.issuedCode)}</span></p>
<p class="note">24 小时内有效，且只能使用一次。</p>
</section>`;
  const ledger =
    view.ledger === null
      ? "还没有条目"
      : `<span class="mono">#${escapeHtml(String(view.ledger.seq))} · ${escapeHtml(view.ledger.headHashPrefix)}</span>`;
  const deviceRows = view.devices
    .map((device) => {
      const deviceHref = `${href}/devices/${encodeURIComponent(device.deviceId)}`;
      const control =
        device.relayState === "pending"
          ? postForm(`${deviceHref}/clear`, "清除待配对设备", undefined, "ghost", true)
          : device.relayState === "active"
            ? postForm(`${deviceHref}/block`, "封禁设备", undefined, "danger", true)
            : `<span class="muted">—</span>`;
      const tone: BadgeTone =
        device.relayState === "active" ? "success" : device.relayState === "pending" ? "warning" : "danger";
      return (
        `<tr><td class="cell-id" data-label="设备 ID"><span class="mono">${escapeHtml(device.deviceId)}</span></td>` +
        `<td data-label="名称"><strong>${escapeHtml(device.label)}</strong><br><span class="muted">${escapeHtml(device.platform)}</span></td>` +
        `<td data-label="中继状态">${badge(stateLabel(device.relayState), tone)}</td>` +
        `<td data-label="共享">${device.sharing ? badge("共享中", "success") : `<span class="muted">未共享</span>`}</td>` +
        `<td class="nowrap" data-label="最近在线">${escapeHtml(device.lastSeenAt === null ? "从未" : formatTimestamp(device.lastSeenAt))}</td>` +
        `<td class="actions-cell" data-label="操作">${control}</td></tr>`
      );
    })
    .join("");
  const devices =
    view.devices.length === 0
      ? `<div class="empty">这个账号还没有设备。</div>`
      : `<div class="table-wrap"><table class="data-table devices-table"><thead><tr><th>设备 ID</th><th>名称</th><th>中继状态</th><th>共享</th><th>最近在线</th>` +
        `<th>操作</th></tr></thead><tbody>${deviceRows}</tbody></table></div>`;
  const body = `${pageHead("账号详情", view.email, `<a class="btn ghost" href="${escapeHtml(`${view.path}/accounts`)}">← 返回账号列表</a>`)}
${flashOf(view.flash)}
${code}
<div class="detail-grid">
<section class="panel">
<h2>基本信息</h2>
<dl class="info-grid">
<div class="info-item"><dt>账号 ID</dt><dd class="mono">${escapeHtml(view.id)}</dd></div>
<div class="info-item"><dt>邮箱</dt><dd>${escapeHtml(view.email)}</dd></div>
<div class="info-item"><dt>状态</dt><dd>${badge(statusLabel(view.status), view.status === "active" ? "success" : "neutral")}</dd></div>
<div class="info-item"><dt>创建时间</dt><dd>${escapeHtml(formatTimestamp(view.createdAt))}</dd></div>
<div class="info-item"><dt>创世设备</dt><dd class="mono">${escapeHtml(view.genesisDeviceId ?? "—")}</dd></div>
<div class="info-item"><dt>账本头</dt><dd>${ledger}</dd></div>
<div class="info-item"><dt>会话</dt><dd>活跃 ${escapeHtml(String(view.sessions.live))} / 共 ${escapeHtml(String(view.sessions.total))}</dd></div>
</dl>
</section>
<section class="panel">
<h2>操作</h2>
<div class="actions">${actions}</div>
<p class="note">重置信任链会清空信任链、回执、配对信箱与保险库内容，全部设备回到待配对并签发新的开通码；删除账号会连带删除设备、信任链和保险库，无法恢复。</p>
</section>
</div>
<section class="panel">
<h2>设备</h2>
${devices}
<p class="note">封禁会吊销该设备的令牌并断开它的长连接，但不改信任链；把受信任的设备从账本里移除仍由账号自己完成。</p>
</section>`;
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
  const body = `${pageHead("审计", "查看近期管理动作与安全事件")}
${flashOf(view.flash)}
<section class="panel">
<form class="inline-form" method="get" action="${escapeHtml(`${view.path}/audit`)}">
<select name="kind" aria-label="按类型筛选">${options}</select>
<button class="btn primary" type="submit">筛选</button>
</form>
<p class="note">最近 200 条审计事件，最新的在前。审计只记录事件，不记录代码、密码、令牌或密钥。</p>
</section>
<section class="panel">
<h2>事件记录</h2>
${auditTable(view.rows)}
</section>`;
  return page("审计", view.path, "audit", body);
}

/* ---------- 失败页 ---------- */

export function errorPage(view: ErrorView): string {
  const body = `<div class="error-shell"><section class="panel error-panel">
<div class="error-code">${escapeHtml(String(view.status))}</div>
${badge("请求失败", "danger")}
<h1>${escapeHtml(view.title)}</h1>
<p>${escapeHtml(view.message)}</p>
<a class="btn primary" href="${escapeHtml(view.path)}">返回概览</a>
</section></div>`;
  return page(view.title, view.path, "none", body);
}

/* ---------- 删除确认 ---------- */

/**
 * The one page that asks before it destroys something. It is a form, not a
 * link, and it needs the address typed back, so neither a GET nor a stray click
 * can delete an account.
 */
export function deleteAccountPage(view: DeleteAccountView): string {
  const error = view.error === null ? "" : `<div class="flash warn" role="alert">${escapeHtml(view.error)}</div>`;
  const body = `<div class="narrow-shell">
${pageHead("删除账号", "此操作不可撤销", `<a class="btn ghost" href="${escapeHtml(accountHref(view.path, view.id))}">← 返回账号详情</a>`)}
${error}
<section class="panel danger-panel">
<p class="flash warn" role="alert">这一步会删除这个账号的设备、信任链、配对信箱、保险库内容和会话，无法恢复。</p>
<dl class="info-grid">
<div class="info-item"><dt>账号 ID</dt><dd class="mono">${escapeHtml(view.id)}</dd></div>
<div class="info-item"><dt>邮箱</dt><dd>${escapeHtml(view.email)}</dd></div>
</dl>
<form class="stack-form" method="post" action="${escapeHtml(`${view.path}/accounts/${encodeURIComponent(view.id)}/delete`)}">
<div class="field"><label for="confirm">把邮箱地址再输一遍以确认</label>
<input type="text" id="confirm" name="confirm" value="${escapeHtml(view.typed)}" aria-label="再次输入账号邮箱" autocomplete="off" spellcheck="false"></div>
<button class="btn solid-danger" type="submit">永久删除</button>
</form>
</section>
</div>`;
  return page("删除账号", view.path, "accounts", body);
}
