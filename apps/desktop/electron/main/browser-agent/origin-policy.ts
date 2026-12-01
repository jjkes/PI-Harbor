/**
 * Origin policy for page-mutating browser actions (ADR 0353 §9.3).
 *
 * Reading a page is always allowed: the agent may inspect anything the user
 * could open. *Acting* on a page is different — a click on an arbitrary site can
 * submit data — so mutation is confined to origins the user has admitted:
 * loopback by default, plus whatever Settings supplies later.
 *
 * The check runs per action against the page's *current* origin, not only at
 * navigate time: link clicks, redirects, and `window.location` all move the page
 * without going through our navigate path.
 */

import { BROWSER_DEFAULT_ORIGIN_RULES, isOriginAllowed, originOf } from "@pi-harbor/shared";

export type OriginVerdict =
  | { ok: true; origin: string | null }
  | { ok: false; origin: string | null; message: string };

/** Actions that can change page or remote state, and therefore need a verdict. */
export const MUTATING_BROWSER_ACTIONS: readonly string[] = [
  "click",
  "fill",
  "type",
  "press_key",
  "select_option",
  "set_checked",
  "evaluate",
  "cdp",
  "scroll",
  "hover",
  "styles",
];

export function needsOriginVerdict(action: string): boolean {
  return MUTATING_BROWSER_ACTIONS.includes(action);
}

/**
 * Verdict for acting on `currentUrl` under `rules`. A page with no parsable
 * origin (blank tab, `about:blank`) is not remote and is allowed; every other
 * origin must match a rule.
 */
export function mutationOriginVerdict(
  currentUrl: string,
  rules: readonly string[] = BROWSER_DEFAULT_ORIGIN_RULES,
): OriginVerdict {
  const url = currentUrl.trim();
  // An empty tab, a blank document, or a workspace file has no remote site to
  // act on, so there is nothing for the allowlist to decide.
  if (!url || url === "about:blank" || /^file:/i.test(url)) {
    return { ok: true, origin: null };
  }
  const origin = originOf(url);
  if (!origin) {
    // A URL that parses as neither http nor https (userinfo tricks, data:,
    // malformed input) must not inherit the blank-tab allowance.
    return {
      ok: false,
      origin: null,
      message:
        "The current page URL has no usable http(s) origin, so page actions are refused. " +
        "Navigate to a local dev server or ask the user to add the origin in Settings.",
    };
  }
  if (isOriginAllowed(origin, rules)) return { ok: true, origin };
  return {
    ok: false,
    origin,
    message:
      `Page actions are limited to approved origins, and ${origin} is not one of them. ` +
      "Read the page with snapshot/screenshot instead, navigate to a local dev server, " +
      "or ask the user to add this origin to the browser allowlist in Settings.",
  };
}

/** The rules a session admits: the built-in loopback set plus user additions. */
export function effectiveOriginRules(
  sessionRules: readonly string[] | undefined,
): readonly string[] {
  if (!sessionRules || sessionRules.length === 0) return BROWSER_DEFAULT_ORIGIN_RULES;
  return [...BROWSER_DEFAULT_ORIGIN_RULES, ...sessionRules];
}
