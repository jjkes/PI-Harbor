/**
 * Builtin `Browser` tool (ADR 0353 §6).
 *
 * The tool used to be registered by the bundled `pi.browser` plugin. It is now
 * served by the main process next to `BrowserPreview`, for three reasons the
 * plugin could not satisfy: the call has to pass the host-core permission gate
 * (a plugin tool never does), the action has to be audited, and disabling the
 * browser chrome plugin must not disable the agent's ability to drive a page.
 *
 * This module is transport only: it validates the action, calls the one
 * `BrowserHost` that also serves `pi.browser.*`, and shapes the result the model
 * sees. All CDP, uid, tab, and origin policy stays in `browser-host.ts` /
 * `browser-cdp.ts`.
 */

import { BROWSER_ACTIONS, type BrowserActionName } from "@pi-harbor/shared";
import { needsOriginVerdict } from "./origin-policy";
import type { AgentAuditSink } from "../agent-audit";
import type { LocalToolHandler } from "../agent-sidecar";

/**
 * The subset of `BrowserHost` this tool needs. Declared structurally so the
 * tool can be tested against a fake without an Electron guest page.
 */
export type BrowserToolOptions = {
  /** Where each completed attempt is reported; host-core owns the storage. */
  audit?: AgentAuditSink;
};

export type BrowserToolHost = {
  navigate(
    input: { url?: string; path?: string },
    sessionId?: string,
    tabId?: string,
  ): Promise<unknown>;
  snapshot(
    sessionId?: string,
    tabId?: string,
  ): Promise<{ tree: string; url: string; title: string }>;
  screenshot(
    input: { fullPage?: boolean },
    sessionId?: string,
    tabId?: string,
  ): Promise<{ mimeType: string; data: string; path?: string }>;
  click(uid: string, sessionId?: string, tabId?: string): Promise<void>;
  fill(
    uid: string,
    text: string,
    sessionId?: string,
    tabId?: string,
  ): Promise<void>;
  evaluate(
    expression: string,
    sessionId?: string,
    tabId?: string,
  ): Promise<unknown>;
  consoleLog(
    input: {
      offset?: number;
      limit?: number;
      level?: "all" | "log" | "info" | "warn" | "error" | "debug";
      since?: number;
    },
    sessionId?: string,
  ): {
    path: string;
    totalLines: number;
    preview: string[];
    since: number;
    lines: string[];
    rotated: boolean;
  } | null;
  devServers(
    sessionId?: string,
  ): Promise<{ servers: unknown[]; hint?: string }>;
  pick(sessionId?: string, tabId?: string): Promise<{
    selector: string;
    role: string;
    name: string;
    text: string;
    box: { x: number; y: number; width: number; height: number };
    styles: Record<string, string>;
  } | null>;
  styles(
    uid: string,
    panel: "computed" | "matched",
    sessionId?: string,
    tabId?: string,
  ): Promise<{ computed: Record<string, string>; matched?: string[] }>;
  checkMutableOrigin(sessionId?: string): {
    ok: boolean;
    origin: string | null;
    message?: string;
  };
  listTabs(sessionId: string): {
    tabId: string;
    title: string;
    url: string;
    active: boolean;
    loading: boolean;
  }[];
  selectTab(sessionId: string, tabId: string): boolean;
  closeTabOwned(sessionId: string, tabId: string | null): boolean;
  openTab(
    input: { url?: string; path?: string },
    sessionId: string,
  ): Promise<{ tabId: string; state: unknown }>;
  networkLog(
    input: { offset?: number; limit?: number; since?: number },
    sessionId?: string,
  ): {
    path: string;
    totalLines: number;
    preview: unknown[];
    since: number;
    entries: unknown[];
    rotated: boolean;
  } | null;
  cdpCommand(
    method: string,
    params?: unknown,
    sessionId?: string,
    tabId?: string,
  ): Promise<unknown>;
  back(sessionId?: string, tabId?: string): Promise<boolean>;
  forward(sessionId?: string, tabId?: string): Promise<boolean>;
  reload(sessionId?: string, tabId?: string): Promise<void>;
  type(
    uid: string | null,
    text: string,
    sessionId?: string,
    tabId?: string,
  ): Promise<void>;
  hover(
    uid: string,
    sessionId?: string,
    tabId?: string,
  ): Promise<{ x: number; y: number }>;
  selectOption(
    uid: string,
    value: string,
    sessionId?: string,
    tabId?: string,
  ): Promise<{ selected: string | null }>;
  setChecked(
    uid: string,
    checked: boolean,
    sessionId?: string,
    tabId?: string,
  ): Promise<{ checked: boolean }>;
  scroll(
    input: { uid?: string; deltaX?: number; deltaY?: number; unit?: "px" | "page" },
    sessionId?: string,
    tabId?: string,
  ): Promise<{ scrollX: number; scrollY: number }>;
  pressKey(
    keys: readonly string[],
    sessionId?: string,
    tabId?: string,
  ): Promise<{ key: string; modifiers: number }>;
  waitFor(
    input: {
      until: "load" | "selector" | "text" | "url";
      value?: string;
      timeoutMs?: number;
    },
    sessionId?: string,
    tabId?: string,
  ): Promise<{ ok: true; elapsedMs: number }>;
};

/** Host error codes mapped onto the tool's own vocabulary (ADR 0353 §12). */
const HOST_ERROR_CODES: Record<string, string> = {
  PERMISSION_DENIED: "BROWSER_CDP_METHOD_NOT_ALLOWED",
  NOT_FOUND: "BROWSER_UID_NOT_FOUND",
};

function readString(args: unknown, key: string): string {
  if (!args || typeof args !== "object") return "";
  const value = (args as Record<string, unknown>)[key];
  return typeof value === "string" ? value : "";
}

function readLimit(args: unknown): number | undefined {
  if (!args || typeof args !== "object") return undefined;
  const value = (args as Record<string, unknown>).limit;
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.min(Math.max(Math.trunc(value), 1), 500);
}

function readNumber(args: unknown, key: string): number | undefined {
  if (!args || typeof args !== "object") return undefined;
  const value = (args as Record<string, unknown>)[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readStringList(args: unknown, key: string): string[] {
  if (!args || typeof args !== "object") return [];
  const value = (args as Record<string, unknown>)[key];
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

function readParams(args: unknown): unknown {
  if (!args || typeof args !== "object") return undefined;
  const value = (args as Record<string, unknown>).params;
  return value && typeof value === "object" ? value : undefined;
}

function isActionName(value: string): value is BrowserActionName {
  return (BROWSER_ACTIONS as readonly string[]).includes(value);
}

function failure(action: string, error: unknown) {
  const code =
    error && typeof error === "object" && "code" in error
      ? String((error as { code?: unknown }).code ?? "")
      : "";
  const message = error instanceof Error ? error.message : String(error);
  return {
    ok: false,
    isError: true,
    errorCode: HOST_ERROR_CODES[code] ?? "BROWSER_ACTION_FAILED",
    content: `Browser ${action}: ${message}`,
  };
}

function invalid(action: string, message: string) {
  return {
    ok: false,
    isError: true,
    errorCode: "BROWSER_ACTION_BLOCKED",
    content: `Browser ${action}: ${message}`,
  };
}

/**
 * Build the local-tool handler. `getHost` is read per call so a runtime that
 * starts before the browser host exists still serves the tool once it does.
 */
export function createBrowserTool(
  getHost: () => BrowserToolHost | null,
  options: BrowserToolOptions = {},
): LocalToolHandler {
  return async ({ sessionId, args, signal }) => {
    const action = readString(args, "action").trim();
    if (!action) {
      return {
        ok: false,
        isError: true,
        errorCode: "BROWSER_ACTION_BLOCKED",
        content: `Browser: \`action\` is required. Use one of ${BROWSER_ACTIONS.join(", ")}.`,
      };
    }
    if (!isActionName(action)) {
      return {
        ok: false,
        isError: true,
        errorCode: "BROWSER_ACTION_BLOCKED",
        content: `Browser: unknown action "${action}"; use ${BROWSER_ACTIONS.join(", ")}.`,
      };
    }
    if (signal.aborted) {
      return {
        ok: false,
        isError: true,
        errorCode: "BROWSER_ACTION_BLOCKED",
        content: "Browser: the turn was cancelled before the action ran.",
      };
    }
    const host = getHost();
    if (!host) {
      options.audit?.({
        sessionId,
        surface: "browser",
        action,
        outcome: "blocked",
        errorCode: "BROWSER_NO_PAGE",
      });
      return {
        ok: false,
        isError: true,
        errorCode: "BROWSER_NO_PAGE",
        content: "Browser: the browser is not available in this build.",
      };
    }
    /** Report the attempt once, whichever way the switch exits. */
    const report = (
      outcome: "ok" | "failed" | "blocked",
      errorCode?: string,
      target?: string,
    ): void => {
      options.audit?.({
        sessionId,
        surface: "browser",
        action,
        outcome,
        ...(errorCode ? { errorCode } : {}),
        ...(target ? { target } : {}),
      });
    };
    // Page-mutating actions run only on an admitted origin. The check is per
    // action because a link click or redirect can move the page without going
    // through `navigate` (ADR 0353 §9.3).
    if (needsOriginVerdict(action)) {
      const verdict = host.checkMutableOrigin(sessionId);
      if (!verdict.ok) {
        report("blocked", "BROWSER_ORIGIN_NOT_ALLOWED", verdict.origin ?? undefined);
        return {
          ok: false,
          isError: true,
          errorCode: "BROWSER_ORIGIN_NOT_ALLOWED",
          content: `Browser ${action}: ${verdict.message ?? "origin not allowed"}`,
        };
      }
    }
    let result: Awaited<ReturnType<LocalToolHandler>>;
    try {
      // One exit point, so the audit record and the returned result cannot
      // disagree about what happened.
      const outcome = await (async (): Promise<Awaited<ReturnType<LocalToolHandler>>> => {
        switch (action) {
        case "navigate": {
          const url = readString(args, "url").trim();
          const path = readString(args, "path").trim();
          if (!url && !path) {
            return invalid(action, "`url` or `path` is required.");
          }
          const state = await host.navigate(
            url ? { url } : { path },
            sessionId,
          );
          return { ok: true, content: { ok: true, action, state } };
        }
        case "snapshot": {
          const snapshot = await host.snapshot(sessionId);
          return {
            ok: true,
            content: {
              ok: true,
              action,
              tree: snapshot.tree,
              url: snapshot.url,
              title: snapshot.title,
            },
          };
        }
        case "screenshot": {
          const fullPage = args && typeof args === "object"
            ? (args as Record<string, unknown>).fullPage === true
            : false;
          const shot = await host.screenshot({ fullPage }, sessionId);
          return {
            ok: true,
            content: {
              ok: true,
              action,
              text: shot.path
                ? `Captured screenshot (${shot.mimeType}) saved at ${shot.path}.`
                : `Captured screenshot (${shot.mimeType}).`,
              path: shot.path,
              mimeType: shot.mimeType,
              images: [{ mimeType: shot.mimeType, data: shot.data }],
            },
          };
        }
        case "back":
        case "forward": {
          const moved = await (action === "back"
            ? host.back(sessionId)
            : host.forward(sessionId));
          return {
            ok: true,
            content: {
              ok: true,
              action,
              navigated: moved,
              ...(moved ? {} : { hint: "No older history entry; the page did not move." }),
            },
          };
        }
        case "reload": {
          await host.reload(sessionId);
          return { ok: true, content: { ok: true, action } };
        }
        case "pick": {
          const picked = await host.pick(sessionId);
          if (!picked) {
            return {
              ok: true,
              content: {
                ok: true,
                action,
                hint: "No element was picked within 15 seconds. Snapshot and address the element by uid instead.",
              },
            };
          }
          return { ok: true, content: { ok: true, action, picked } };
        }
        case "styles": {
          const uid = readString(args, "uid").trim();
          if (!uid) return invalid(action, "`uid` is required; snapshot first.");
          const panel = readString(args, "panel") === "matched" ? "matched" : "computed";
          const styles = await host.styles(uid, panel, sessionId);
          return { ok: true, content: { ok: true, action, uid, panel, ...styles } };
        }
        case "select_option": {
          const uid = readString(args, "uid").trim();
          const value = readString(args, "value").trim();
          if (!uid) return invalid(action, "`uid` is required; snapshot first.");
          if (!value) return invalid(action, "`value` is required.");
          const selected = await host.selectOption(uid, value, sessionId);
          return { ok: true, content: { ok: true, action, uid, ...selected } };
        }
        case "set_checked": {
          const uid = readString(args, "uid").trim();
          if (!uid) return invalid(action, "`uid` is required; snapshot first.");
          const checked = args && typeof args === "object"
            ? (args as Record<string, unknown>).checked === true
            : false;
          const state = await host.setChecked(uid, checked, sessionId);
          return { ok: true, content: { ok: true, action, uid, ...state } };
        }
        case "type": {
          const text = readString(args, "text");
          if (!text) return invalid(action, "`text` is required.");
          const uid = readString(args, "uid").trim();
          await host.type(uid || null, text, sessionId);
          return {
            ok: true,
            content: { ok: true, action, ...(uid ? { uid } : {}), characters: text.length },
          };
        }
        case "hover": {
          const uid = readString(args, "uid").trim();
          if (!uid) return invalid(action, "`uid` is required; snapshot first.");
          const point = await host.hover(uid, sessionId);
          return { ok: true, content: { ok: true, action, uid, point } };
        }
        case "scroll": {
          const uid = readString(args, "uid").trim();
          const unit = readString(args, "unit") === "page" ? "page" : "px";
          const position = await host.scroll(
            {
              ...(uid ? { uid } : {}),
              deltaX: readNumber(args, "deltaX") ?? 0,
              deltaY: readNumber(args, "deltaY") ?? 0,
              unit,
            },
            sessionId,
          );
          return { ok: true, content: { ok: true, action, ...position } };
        }
        case "press_key": {
          const keys = readStringList(args, "keys");
          const chord = readString(args, "key").trim();
          const pressed = await host.pressKey(
            keys.length > 0 ? keys : chord ? [chord] : [],
            sessionId,
          );
          return { ok: true, content: { ok: true, action, ...pressed } };
        }
        case "wait_for": {
          const until = readString(args, "until").trim();
          if (!["load", "selector", "text", "url"].includes(until)) {
            return invalid(action, "`until` must be load, selector, text, or url.");
          }
          const waited = await host.waitFor(
            {
              until: until as "load" | "selector" | "text" | "url",
              value: readString(args, "value"),
              ...(readNumber(args, "timeoutMs") !== undefined
                ? { timeoutMs: readNumber(args, "timeoutMs") }
                : {}),
            },
            sessionId,
          );
          return {
            ok: true,
            content: { ok: true, action, elapsedMs: waited.elapsedMs },
          };
        }
        case "tabs": {
          const tabAction = readString(args, "tabAction").trim() || "list";
          if (tabAction === "list") {
            const tabs = host.listTabs(sessionId);
            return {
              ok: true,
              content: {
                ok: true,
                action,
                tabs,
                activeTabId: tabs.find((tab) => tab.active)?.tabId ?? null,
              },
            };
          }
          if (tabAction === "new") {
            const url = readString(args, "url").trim();
            const path = readString(args, "path").trim();
            if (!url && !path) {
              return invalid(action, "`url` or `path` is required to open a tab.");
            }
            const opened = await host.openTab(url ? { url } : { path }, sessionId);
            return {
              ok: true,
              content: { ok: true, action, tabAction, tabId: opened.tabId, state: opened.state },
            };
          }
          if (tabAction === "select" || tabAction === "close") {
            const tabId = readString(args, "tabId").trim();
            if (!tabId) {
              return invalid(action, "`tabId` is required; list tabs first.");
            }
            if (tabAction === "select") host.selectTab(sessionId, tabId);
            else host.closeTabOwned(sessionId, tabId);
            return { ok: true, content: { ok: true, action, tabAction, tabId } };
          }
          return invalid(action, "`tabAction` must be list, new, select, or close.");
        }
        case "dev_servers": {
          const found = await host.devServers(sessionId);
          return {
            ok: true,
            content: {
              ok: true,
              action,
              servers: found.servers,
              ...(found.hint ? { hint: found.hint } : {}),
            },
          };
        }
        case "click": {
          const uid = readString(args, "uid").trim();
          if (!uid) return invalid(action, "`uid` is required; snapshot first.");
          await host.click(uid, sessionId);
          return { ok: true, content: { ok: true, action, uid } };
        }
        case "fill": {
          const uid = readString(args, "uid").trim();
          if (!uid) return invalid(action, "`uid` is required; snapshot first.");
          await host.fill(uid, readString(args, "text"), sessionId);
          return { ok: true, content: { ok: true, action, uid } };
        }
        case "evaluate": {
          const expression = readString(args, "expression");
          if (!expression) return invalid(action, "`expression` is required.");
          return {
            ok: true,
            content: { ok: true, action, result: await host.evaluate(expression, sessionId) },
          };
        }
        case "console": {
          const level = readString(args, "level");
          const page = host.consoleLog(
            {
              ...(readNumber(args, "offset") !== undefined
                ? { offset: readNumber(args, "offset") }
                : {}),
              ...(readNumber(args, "since") !== undefined
                ? { since: readNumber(args, "since") }
                : {}),
              ...(readLimit(args) !== undefined ? { limit: readLimit(args) } : {}),
              ...(level === "log" || level === "info" || level === "warn" ||
              level === "error" || level === "debug" || level === "all"
                ? { level }
                : {}),
            },
            sessionId,
          );
          if (!page) {
            return {
              ok: false,
              isError: true,
              errorCode: "BROWSER_NO_PAGE",
              content:
                "Browser console: this session has no scratch directory, so no console log is being kept.",
            };
          }
          return {
            ok: true,
            content: {
              ok: true,
              action,
              path: page.path,
              totalLines: page.totalLines,
              preview: page.preview,
              since: page.since,
              rotated: page.rotated,
              messages: page.lines,
            },
          };
        }
        case "network": {
          const page = host.networkLog(
            {
              ...(readNumber(args, "offset") !== undefined
                ? { offset: readNumber(args, "offset") }
                : {}),
              ...(readNumber(args, "since") !== undefined
                ? { since: readNumber(args, "since") }
                : {}),
              ...(readLimit(args) !== undefined ? { limit: readLimit(args) } : {}),
            },
            sessionId,
          );
          if (!page) {
            return {
              ok: false,
              isError: true,
              errorCode: "BROWSER_NO_PAGE",
              content:
                "Browser network: this session has no scratch directory, so no network log is being kept.",
            };
          }
          return {
            ok: true,
            content: {
              ok: true,
              action,
              path: page.path,
              totalLines: page.totalLines,
              preview: page.preview,
              since: page.since,
              rotated: page.rotated,
              entries: page.entries,
            },
          };
        }
        case "cdp": {
          const method = readString(args, "method").trim();
          if (!method) return invalid(action, "`method` is required.");
          return {
            ok: true,
            content: {
              ok: true,
              action,
              result: await host.cdpCommand(method, readParams(args), sessionId),
            },
          };
        }
        default:
          // Actions planned for later phases reach here until their handler
          // lands; the enum above keeps the model inside the supported set.
          return {
            ok: false,
            isError: true,
            errorCode: "BROWSER_ACTION_BLOCKED",
            content: `Browser: action "${action}" is not available yet. Use ${BROWSER_ACTIONS.join(", ")}.`,
          };
        }
      })();
      result = outcome;
    } catch (error) {
      const failed = failure(action, error);
      report("failed", String(failed.errorCode));
      return failed;
    }
    report(result.ok ? "ok" : "blocked", result.ok ? undefined : String(result.errorCode));
    return result;
  };
}
