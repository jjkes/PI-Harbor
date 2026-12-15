/**
 * The admin console's complete stylesheet. It is inlined into every page by
 * `html.ts`; no external font, image or script is fetched. Light and dark
 * palettes follow `prefers-color-scheme`, and all controls keep visible
 * keyboard focus rings.
 */
export const ADMIN_STYLES = `
:root {
  color-scheme: light dark;
  --bg: #f4f7fb;
  --glow-one: rgba(37, 99, 235, .10);
  --glow-two: rgba(14, 165, 233, .08);
  --surface: #ffffff;
  --surface-2: #f8fafc;
  --topbar: rgba(255, 255, 255, .88);
  --border: #e2e8f0;
  --border-strong: #cbd5e1;
  --text: #0f172a;
  --text-2: #334155;
  --muted: #64748b;
  --accent: #2563eb;
  --accent-hover: #1d4ed8;
  --accent-soft: #eff6ff;
  --accent-border: #bfdbfe;
  --accent-text: #1d4ed8;
  --on-accent: #ffffff;
  --success: #047857;
  --success-bg: #ecfdf5;
  --success-border: #a7f3d0;
  --warning: #b45309;
  --warning-bg: #fffbeb;
  --warning-border: #fde68a;
  --danger: #b91c1c;
  --danger-hover: #991b1b;
  --danger-bg: #fef2f2;
  --danger-border: #fecaca;
  --focus-ring: rgba(37, 99, 235, .22);
  --row-hover: rgba(37, 99, 235, .035);
  --shadow-sm: 0 1px 2px rgba(15, 23, 42, .05);
  --shadow: 0 10px 32px rgba(15, 23, 42, .07);
  --shadow-lg: 0 24px 70px rgba(15, 23, 42, .14);
}

@media (prefers-color-scheme: dark) {
  :root {
    --bg: #080d16;
    --glow-one: rgba(59, 130, 246, .16);
    --glow-two: rgba(14, 165, 233, .10);
    --surface: #101827;
    --surface-2: #0c1422;
    --topbar: rgba(8, 13, 22, .86);
    --border: #223044;
    --border-strong: #33445c;
    --text: #e5edf9;
    --text-2: #c2cede;
    --muted: #8b9ab0;
    --accent: #3b82f6;
    --accent-hover: #60a5fa;
    --accent-soft: #12233f;
    --accent-border: #1e3a5f;
    --accent-text: #7db3ff;
    --on-accent: #ffffff;
    --success: #6ee7b7;
    --success-bg: #062d25;
    --success-border: #115e4b;
    --warning: #fbbf24;
    --warning-bg: #35260a;
    --warning-border: #6b4e12;
    --danger: #fca5a5;
    --danger-hover: #fecaca;
    --danger-bg: #35131a;
    --danger-border: #7f1d1d;
    --focus-ring: rgba(96, 165, 250, .28);
    --row-hover: rgba(96, 165, 250, .06);
    --shadow-sm: 0 1px 2px rgba(0, 0, 0, .24);
    --shadow: 0 12px 34px rgba(0, 0, 0, .28);
    --shadow-lg: 0 28px 80px rgba(0, 0, 0, .46);
  }
}

* { box-sizing: border-box; }

html { min-height: 100%; }

body {
  min-height: 100vh;
  margin: 0;
  color: var(--text);
  background-color: var(--bg);
  background-image:
    radial-gradient(60rem 34rem at 10% -8%, var(--glow-one), transparent 62%),
    radial-gradient(46rem 28rem at 100% 0%, var(--glow-two), transparent 58%);
  background-attachment: fixed;
  font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  font-size: 16px;
  line-height: 1.55;
  -webkit-font-smoothing: antialiased;
}

a { color: var(--accent-text); text-decoration: none; }
a:hover { text-decoration: underline; text-underline-offset: 3px; }

button, input, select { font: inherit; }

.topbar {
  position: sticky;
  top: 0;
  z-index: 20;
  border-bottom: 1px solid var(--border);
  background: var(--topbar);
  -webkit-backdrop-filter: saturate(180%) blur(14px);
  backdrop-filter: saturate(180%) blur(14px);
}

.topbar-inner {
  display: flex;
  align-items: center;
  gap: 22px;
  width: min(calc(100% - 48px), 1220px);
  min-height: 64px;
  margin: 0 auto;
}

.brand {
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 10px;
  color: var(--text);
  text-decoration: none;
}
.brand:hover { text-decoration: none; }

.brand-mark {
  display: grid;
  flex: 0 0 auto;
  width: 34px;
  height: 34px;
  place-items: center;
  border-radius: 10px;
  color: #ffffff;
  background: linear-gradient(135deg, #2563eb, #0ea5e9);
  box-shadow: 0 5px 14px rgba(37, 99, 235, .30);
}
.brand-mark svg { width: 20px; height: 20px; }
.brand-mark.large { width: 48px; height: 48px; margin-bottom: 18px; border-radius: 14px; }
.brand-mark.large svg { width: 27px; height: 27px; }

.brand-copy { display: flex; flex-direction: column; line-height: 1.15; }
.brand-copy strong { font-size: .94rem; letter-spacing: -.015em; }
.brand-copy small { margin-top: 3px; color: var(--muted); font-size: .66rem; font-weight: 600; letter-spacing: .08em; }

.main-nav { display: flex; align-items: center; gap: 4px; }
.nav-link {
  display: inline-flex;
  align-items: center;
  padding: 8px 13px;
  border-radius: 9px;
  color: var(--text-2);
  font-size: .86rem;
  font-weight: 600;
  white-space: nowrap;
  transition: background .15s ease, color .15s ease;
}
.nav-link:hover { color: var(--text); background: var(--surface-2); text-decoration: none; }
.nav-link[aria-current="page"] { color: var(--accent-text); background: var(--accent-soft); }

.logout { margin-left: auto; }
.logout form, .actions form, .panel-head form { margin: 0; }

.shell {
  width: min(calc(100% - 48px), 1220px);
  margin: 34px auto 60px;
}

.page-head {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 18px;
  margin-bottom: 24px;
}
.page-head h1 { margin: 0; }
.page-subtitle { margin: 6px 0 0; color: var(--muted); font-size: .88rem; }

h1 {
  margin: 0 0 18px;
  font-size: clamp(1.55rem, 2.8vw, 2rem);
  font-weight: 720;
  line-height: 1.2;
  letter-spacing: -.035em;
}
h2 {
  margin: 0 0 14px;
  font-size: 1rem;
  font-weight: 680;
  line-height: 1.35;
  letter-spacing: -.015em;
}

.panel {
  margin-bottom: 20px;
  padding: 22px;
  border: 1px solid var(--border);
  border-radius: 14px;
  background: var(--surface);
  box-shadow: var(--shadow);
}
.panel > :last-child { margin-bottom: 0; }

.panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 14px;
}
.panel-head h2 { margin: 0; }

.overview-grid, .detail-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.35fr) minmax(280px, .65fr);
  gap: 20px;
  align-items: start;
}
.detail-grid { grid-template-columns: minmax(0, 1.08fr) minmax(320px, .92fr); }
.overview-grid > .panel, .detail-grid > .panel { margin-bottom: 0; }
.overview-grid + .panel, .detail-grid + .panel { margin-top: 20px; }

.info-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px 28px;
  margin: 0;
}
.info-item { min-width: 0; padding-bottom: 14px; border-bottom: 1px solid var(--border); }
.info-item dt { margin: 0 0 4px; color: var(--muted); font-size: .76rem; font-weight: 600; }
.info-item dd { margin: 0; color: var(--text); font-size: .89rem; font-weight: 550; overflow-wrap: anywhere; }

.stats {
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  gap: 14px;
  margin: 0 0 20px;
}
.stat {
  position: relative;
  overflow: hidden;
  min-width: 0;
  padding: 16px 17px 15px;
  border: 1px solid var(--border);
  border-radius: 13px;
  background: var(--surface);
  box-shadow: var(--shadow-sm);
}
.stat::after {
  position: absolute;
  right: -24px;
  bottom: -30px;
  width: 82px;
  height: 82px;
  border-radius: 50%;
  background: var(--accent-soft);
  content: "";
  opacity: .75;
}
.stat > * { position: relative; z-index: 1; }
.stat-label { display: block; color: var(--muted); font-size: .75rem; font-weight: 600; }
.stat-value {
  display: block;
  margin: 7px 0 0;
  color: var(--text);
  font-size: 1.6rem;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  line-height: 1.15;
  letter-spacing: -.045em;
}

.backup-panel { background: linear-gradient(145deg, var(--surface), var(--surface-2)); }

.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 8px 13px;
  border: 1px solid var(--border-strong);
  border-radius: 9px;
  color: var(--text);
  background: var(--surface);
  box-shadow: var(--shadow-sm);
  font-size: .83rem;
  font-weight: 620;
  line-height: 1.25;
  white-space: nowrap;
  cursor: pointer;
  text-decoration: none;
  transition: background .15s ease, border-color .15s ease, color .15s ease, box-shadow .15s ease;
}
.btn:hover { border-color: var(--border-strong); background: var(--surface-2); text-decoration: none; }
.btn.primary { border-color: var(--accent); color: var(--on-accent); background: var(--accent); box-shadow: 0 5px 14px rgba(37, 99, 235, .20); }
.btn.primary:hover { border-color: var(--accent-hover); background: var(--accent-hover); }
.btn.ghost { border-color: transparent; color: var(--text-2); background: transparent; box-shadow: none; }
.btn.ghost:hover { color: var(--text); background: var(--surface-2); }
.btn.danger { border-color: var(--danger-border); color: var(--danger); background: var(--danger-bg); box-shadow: none; }
.btn.danger:hover { border-color: var(--danger); background: var(--danger-bg); }
.btn.solid-danger { border-color: var(--danger); color: #ffffff; background: var(--danger); }
.btn.solid-danger:hover { border-color: var(--danger-hover); background: var(--danger-hover); }
.btn.small { padding: 5px 9px; border-radius: 7px; font-size: .77rem; }
.btn.block { width: 100%; padding: 10px 16px; }

.btn:focus-visible, input:focus-visible, select:focus-visible, a:focus-visible {
  outline: 3px solid var(--focus-ring);
  outline-offset: 2px;
}

input[type="text"], input[type="search"], input[type="password"], select {
  min-height: 40px;
  padding: 9px 12px;
  border: 1px solid var(--border-strong);
  border-radius: 9px;
  color: var(--text);
  background: var(--surface);
  font-size: .88rem;
  box-shadow: inset 0 1px 2px rgba(15, 23, 42, .03);
  transition: border-color .15s ease, box-shadow .15s ease;
}
input::placeholder { color: var(--muted); opacity: .76; }
input:hover, select:hover { border-color: var(--muted); }
input:focus, select:focus { border-color: var(--accent); outline: none; box-shadow: 0 0 0 3px var(--focus-ring); }

.inline-form { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.inline-form input[type="text"], .inline-form input[type="search"] { flex: 1 1 250px; width: auto; }
.inline-form select { flex: 0 1 280px; width: auto; min-width: 190px; }
.search-form { flex: 1 1 340px; justify-content: flex-end; max-width: 520px; }
.search-form input[type="search"] { min-width: 150px; }

.stack-form { display: grid; gap: 16px; }
.field { display: grid; gap: 7px; }
.field label { color: var(--text-2); font-size: .82rem; font-weight: 620; }
.field input { width: 100%; }

.actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 0; }
.note { margin: 14px 0 0; color: var(--muted); font-size: .82rem; line-height: 1.65; }
.muted { color: var(--muted); }
.warn { color: var(--warning); }

.flash {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  margin: 0 0 18px;
  padding: 11px 13px;
  border: 1px solid var(--success-border);
  border-radius: 10px;
  color: var(--success);
  background: var(--success-bg);
  font-size: .86rem;
  font-weight: 520;
  box-shadow: var(--shadow-sm);
}
.flash::before {
  display: inline-grid;
  flex: 0 0 auto;
  width: 19px;
  height: 19px;
  margin-top: 1px;
  place-items: center;
  border-radius: 50%;
  color: var(--surface);
  background: var(--success);
  content: "✓";
  font-size: .68rem;
  font-weight: 800;
}
.flash.warn { border-color: var(--warning-border); color: var(--warning); background: var(--warning-bg); }
.flash.warn::before { background: var(--warning); content: "!"; }

.table-wrap {
  overflow-x: auto;
  border: 1px solid var(--border);
  border-radius: 11px;
  background: var(--surface);
}
.data-table { width: 100%; border-collapse: collapse; font-size: .84rem; }
.data-table.accounts-table { min-width: 980px; }
.data-table.devices-table { min-width: 760px; }
.data-table.audit-table { min-width: 680px; }
.data-table th {
  padding: 10px 13px;
  border-bottom: 1px solid var(--border);
  color: var(--muted);
  background: var(--surface-2);
  font-size: .72rem;
  font-weight: 680;
  letter-spacing: .025em;
  text-align: left;
  white-space: nowrap;
}
.data-table td { padding: 12px 13px; border-bottom: 1px solid var(--border); vertical-align: middle; }
.data-table tbody tr:last-child td { border-bottom: 0; }
.data-table tbody tr:hover { background: var(--row-hover); }
.data-table .nowrap { white-space: nowrap; }
.data-table .cell-id { max-width: 230px; overflow-wrap: anywhere; }
.data-table .actions-cell { min-width: 220px; }
.data-table .actions { gap: 6px; }

.mono { font-family: ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace; font-size: .82em; }

.account-link { display: inline-flex; flex-direction: column; gap: 2px; color: var(--text); }
.account-link:hover { color: var(--accent-text); text-decoration: none; }
.account-link strong { font-size: .87rem; font-weight: 650; }
.account-link .mono { color: var(--muted); font-weight: 500; }
.account-link:hover .mono { color: var(--accent-text); }

.badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 9px;
  border: 1px solid var(--border);
  border-radius: 999px;
  color: var(--muted);
  background: var(--surface-2);
  font-size: .73rem;
  font-weight: 620;
  line-height: 1.4;
  white-space: nowrap;
}
.badge::before { width: 6px; height: 6px; border-radius: 50%; background: currentColor; content: ""; }
.badge.success { border-color: var(--success-border); color: var(--success); background: var(--success-bg); }
.badge.warning { border-color: var(--warning-border); color: var(--warning); background: var(--warning-bg); }
.badge.danger { border-color: var(--danger-border); color: var(--danger); background: var(--danger-bg); }

.empty {
  padding: 30px 18px;
  border: 1px dashed var(--border-strong);
  border-radius: 11px;
  color: var(--muted);
  background: var(--surface-2);
  font-size: .85rem;
  text-align: center;
}

.code-panel {
  border-color: var(--warning-border);
  background: linear-gradient(150deg, var(--surface), var(--warning-bg));
}
.code-panel .flash { margin-bottom: 14px; }
.code {
  display: block;
  padding: 16px 18px;
  border: 1px dashed var(--warning-border);
  border-radius: 10px;
  color: var(--text);
  background: var(--surface);
  font-family: ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace;
  font-size: clamp(.95rem, 2.2vw, 1.3rem);
  font-weight: 680;
  line-height: 1.5;
  letter-spacing: .075em;
  overflow-wrap: anywhere;
  user-select: all;
}

.create-panel { border-color: var(--accent-border); background: linear-gradient(140deg, var(--surface), var(--accent-soft)); }
.create-panel .note { margin-top: 12px; }

.narrow-shell { width: min(calc(100% - 32px), 700px); margin: 36px auto 60px; }
.error-shell { width: min(calc(100% - 32px), 560px); margin: 68px auto; }
.error-panel { padding: 34px; text-align: center; }
.error-code {
  margin-bottom: 10px;
  color: var(--accent-text);
  font-size: clamp(2.6rem, 9vw, 4.4rem);
  font-weight: 760;
  font-variant-numeric: tabular-nums;
  line-height: 1;
  letter-spacing: -.06em;
}
.error-panel h1 { margin: 12px 0 8px; font-size: 1.4rem; }
.error-panel p { margin: 0 0 22px; color: var(--muted); font-size: .9rem; }
.danger-panel { border-color: var(--danger-border); }

.login-body { display: flex; flex-direction: column; }
.login-shell {
  display: flex;
  flex: 1;
  align-items: center;
  width: min(calc(100% - 32px), 440px);
  margin: 0 auto;
  padding: 44px 0 64px;
}
.login-card {
  width: 100%;
  padding: 34px;
  border: 1px solid var(--border);
  border-radius: 20px;
  background: var(--surface);
  box-shadow: var(--shadow-lg);
}
.login-card .eyebrow { margin: 0 0 7px; color: var(--muted); font-size: .71rem; font-weight: 700; letter-spacing: .08em; }
.login-card h1 { margin: 0 0 7px; font-size: 1.55rem; }
.login-lead { margin: 0 0 24px; color: var(--muted); font-size: .87rem; }
.login-card .flash { margin-bottom: 18px; }
.login-foot { margin: 18px 0 0; color: var(--muted); font-size: .74rem; text-align: center; }

@media (max-width: 1000px) {
  .stats { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .overview-grid, .detail-grid { grid-template-columns: 1fr; }
}

@media (max-width: 760px) {
  .topbar-inner { flex-wrap: wrap; gap: 8px 12px; padding: 10px 0 8px; }
  .brand-copy small { display: none; }
  .main-nav { order: 3; width: 100%; padding-top: 4px; overflow-x: auto; }
  .nav-link { padding: 7px 11px; }
  .logout { margin-left: auto; }
  .shell { width: min(calc(100% - 28px), 1220px); margin: 24px auto 44px; }
  .page-head { align-items: flex-start; flex-direction: column; gap: 12px; margin-bottom: 18px; }
  .panel { padding: 18px; border-radius: 12px; }
  .panel-head { align-items: flex-start; flex-direction: column; }
  .search-form { flex: none; width: 100%; max-width: none; justify-content: flex-start; }
  .login-card { padding: 26px 22px; border-radius: 16px; }
  .table-wrap { overflow: visible; border: 0; border-radius: 0; background: transparent; }
  .data-table.accounts-table, .data-table.devices-table, .data-table.audit-table { min-width: 0; }
  .data-table thead { display: none; }
  .data-table, .data-table tbody, .data-table tr, .data-table td { display: block; width: 100%; }
  .data-table tbody { display: grid; gap: 12px; }
  .data-table tr {
    padding: 14px;
    border: 1px solid var(--border);
    border-radius: 11px;
    background: var(--surface);
    box-shadow: var(--shadow-sm);
  }
  .data-table tbody tr:hover { background: var(--surface); }
  .data-table td {
    display: grid;
    grid-template-columns: 84px minmax(0, 1fr);
    gap: 10px;
    align-items: start;
    padding: 6px 0;
    border: 0;
  }
  .data-table td::before { padding-top: 2px; color: var(--muted); content: attr(data-label); font-size: .73rem; font-weight: 620; }
  .data-table td > .badge { justify-self: start; }
  .data-table td.nowrap { white-space: normal; overflow-wrap: anywhere; }
  .data-table .cell-id { max-width: none; }
  .data-table .actions-cell { display: block; min-width: 0; padding-top: 10px; }
  .data-table .actions-cell::before { display: block; margin-bottom: 8px; }
  .data-table .actions { gap: 8px; }
}

@media (max-width: 520px) {
  .stats { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
  .stat { padding: 13px 14px; }
  .stat-value { font-size: 1.4rem; }
  .info-grid { grid-template-columns: 1fr; gap: 12px; }
  .inline-form { align-items: stretch; flex-direction: column; }
  .inline-form input[type="text"], .inline-form input[type="search"], .inline-form select { flex: none; width: 100%; min-width: 0; }
  .inline-form .btn { width: 100%; }
  .actions .btn { flex: 1 1 auto; }
  .error-panel { padding: 26px 20px; }
}
`;
