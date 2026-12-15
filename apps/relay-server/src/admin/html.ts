import { ADMIN_STYLES } from "./styles.js";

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
 * The `303` an action answers with. The browser follows it with `GET`; flash
 * text and an opaque one-time handoff id ride in its query, never a code.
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
  /** Authenticated pages offer navigation and POST logout; login does not. */
  readonly logout: boolean;
}

export const BRAND_MARK = `<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 3.25 19.25 6v5.35c0 4.15-2.67 7.57-7.25 9.4-4.58-1.83-7.25-5.25-7.25-9.4V6L12 3.25Z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/><path d="m8.4 12.05 2.35 2.35 4.85-5.05" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

const NAV: readonly { readonly section: NavSection; readonly href: (path: string) => string; readonly label: string }[] = [
  { section: "overview", href: (path) => path, label: "概览" },
  { section: "accounts", href: (path) => `${path}/accounts`, label: "账号" },
  { section: "audit", href: (path) => `${path}/audit`, label: "审计" },
];

/** The one document shell every page uses. */
export function document(options: DocumentOptions): string {
  const authenticated = options.logout;
  const brand = `<a class="brand" href="${escapeHtml(options.path)}" aria-label="pi-relay 管理控制台首页"><span class="brand-mark" aria-hidden="true">${BRAND_MARK}</span><span class="brand-copy"><strong>pi-relay</strong><small>管理控制台</small></span></a>`;
  const nav = authenticated
    ? `<nav class="main-nav" aria-label="管理导航">${NAV.map((entry) => {
        const current = entry.section === options.active ? ' aria-current="page"' : "";
        return `<a class="nav-link" href="${escapeHtml(entry.href(options.path))}"${current}>${escapeHtml(entry.label)}</a>`;
      }).join("")}</nav>`
    : "";
  const logout = authenticated
    ? `<div class="logout"><form method="post" action="${escapeHtml(`${options.path}/logout`)}"><button class="btn ghost small" type="submit">退出登录</button></form></div>`
    : "";
  const bodyClass = authenticated ? "" : ' class="login-body"';
  const mainClass = authenticated ? "shell" : "login-shell";
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>pi-relay 管理 · ${escapeHtml(options.title)}</title>
<style>${ADMIN_STYLES}</style>
</head>
<body${bodyClass}>
<header class="topbar"><div class="topbar-inner">${brand}${nav}${logout}</div></header>
<main class="${mainClass}">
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
