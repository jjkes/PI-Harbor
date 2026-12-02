/**
 * The admin surface's HTML layer: escaping, the document shell, the response
 * shape and the few formatters the pages share. There is no framework, no build
 * step and no client script; every page is a string built here or in `pages.ts`
 * (admin design: hand-written HTML, no JavaScript for the core actions).
 */

/**
 * The response the admin surface returns. `http/server.ts` writes it without
 * touching the body, and `headers` carries the security policy every page
 * needs.
 */
export interface AdminResponse {
  readonly status: number;
  readonly body: string;
  readonly headers?: Readonly<Record<string, string>>;
}

/**
 * Sent with every admin page (design: no script, no external resource, no
 * framing, no referrer). `default-src 'none'` blocks scripts, images, fonts and
 * every network fetch; the inline stylesheet is the only allowance.
 */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

/** The `&<>"'` escapes; every interpolated value in this module goes through it. */
export function escapeHtml(value: string): string {
  let escaped = "";
  for (const character of value) escaped += escapeCharacter(character);
  return escaped;
}

function escapeCharacter(character: string): string {
  switch (character) {
    case "&":
      return "&amp;";
    case "<":
      return "&lt;";
    case ">":
      return "&gt;";
    case '"':
      return "&quot;";
    case "'":
      return "&#39;";
    default:
      return character;
  }
}

/** An HTML answer with the full security header set. */
export function htmlResponse(
  status: number,
  body: string,
  headers?: Readonly<Record<string, string>>,
): AdminResponse {
  return { status, body, headers: { ...SECURITY_HEADERS, ...headers } };
}

/**
 * The `303` an action answers with. The browser follows it with `GET`, and the
 * flash message (and, for an issued code, the code itself) rides in its query.
 */
export function redirectResponse(location: string): AdminResponse {
  return { status: 303, body: "", headers: { ...SECURITY_HEADERS, location } };
}

/** Which navigation entry is the current page. */
export type NavSection = "overview" | "accounts" | "audit" | "none";

export interface DocumentOptions {
  readonly title: string;
  /** The configured admin path; every link is built from it. */
  readonly path: string;
  readonly active: NavSection;
  /** Already-escaped HTML. */
  readonly body: string;
}

const STYLES = `
:root { color-scheme: light dark; }
body { margin: 0 auto; max-width: 72rem; padding: 1.5rem; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; line-height: 1.5; }
header { border-bottom: 1px solid #8884; margin-bottom: 1.25rem; padding-bottom: .75rem; }
nav { display: flex; gap: 1.25rem; }
nav a { text-decoration: none; }
nav a[aria-current="page"] { font-weight: 600; text-decoration: underline; }
h1 { font-size: 1.4rem; margin: 0 0 1rem; }
h2 { font-size: 1.1rem; margin: 1.75rem 0 .5rem; }
table { border-collapse: collapse; width: 100%; }
th, td { border-bottom: 1px solid #8884; padding: .35rem .6rem; text-align: left; vertical-align: top; }
th { font-weight: 600; }
form { display: inline-block; margin: 0 .25rem .25rem 0; }
button, input[type="submit"] { font: inherit; padding: .15rem .55rem; cursor: pointer; }
input[type="search"], input[type="text"] { font: inherit; padding: .2rem .4rem; }
.flash { border-left: 3px solid #2a7; padding: .5rem .75rem; margin-bottom: 1rem; background: #2a72; }
.flash.warn { border-left-color: #b30; background: #b302; }
.code { display: inline-block; padding: .5rem .75rem; border: 1px dashed #888; font-family: ui-monospace, monospace; font-size: 1.1rem; letter-spacing: .05em; }
.muted { opacity: .7; }
.warn { color: #b30; }
dl { display: grid; grid-template-columns: max-content auto; gap: .2rem 1.25rem; margin: 0; }
dt { font-weight: 600; }
.counts { display: flex; flex-wrap: wrap; gap: 1.5rem; }
.counts div { min-width: 7rem; }
.counts .value { font-size: 1.5rem; font-variant-numeric: tabular-nums; }
`;

const NAV: readonly { readonly section: NavSection; readonly href: (path: string) => string; readonly label: string }[] = [
  { section: "overview", href: (path) => path, label: "概览" },
  { section: "accounts", href: (path) => `${path}/accounts`, label: "账号" },
  { section: "audit", href: (path) => `${path}/audit`, label: "审计" },
];

/** The one document shell every page uses. */
export function document(options: DocumentOptions): string {
  const nav = NAV.map((entry) => {
    const current = entry.section === options.active ? ' aria-current="page"' : "";
    return `<a href="${escapeHtml(entry.href(options.path))}"${current}>${escapeHtml(entry.label)}</a>`;
  }).join("");
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>pi-relay 管理 · ${escapeHtml(options.title)}</title>
<style>${STYLES}</style>
</head>
<body>
<header><nav>${nav}</nav></header>
<main>
${options.body}
</main>
</body>
</html>`;
}

/** `2026-01-01 00:00:00 UTC`; the relay writes every time in milliseconds. */
export function formatTimestamp(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 19).replace("T", " ")} UTC`;
}

/** Chinese durations, coarsest unit first: `2 天 3 小时`. */
export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days} 天 ${hours} 小时`;
  if (hours > 0) return `${hours} 小时 ${minutes} 分`;
  if (minutes > 0) return `${minutes} 分 ${seconds % 60} 秒`;
  return `${seconds} 秒`;
}

const BYTE_UNITS = ["B", "KiB", "MiB", "GiB", "TiB"] as const;

/** A stored size, in the largest unit that keeps it above one. */
export function formatBytes(bytes: number): string {
  let value = Math.max(0, bytes);
  let unit = 0;
  while (value >= 1024 && unit < BYTE_UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return unit === 0 ? `${value} B` : `${value.toFixed(1)} ${BYTE_UNITS[unit]}`;
}
