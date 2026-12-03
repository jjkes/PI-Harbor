import type { BrowserWindow, WebContents } from "electron";
import type { BrowserState } from "@pi-harbor/shared";
import type { BrowserPane } from "./browser-view";
import { BrowserCdp } from "./browser-cdp";
import {
  BrowserSessionLogs,
  type ConsoleLogPage,
  type NetworkLogPage,
} from "./browser-agent/logs";
import {
  devServerHint,
  probeLoopbackServers,
  type DevServer,
} from "./browser-agent/dev-servers";
import {
  effectiveOriginRules,
  mutationOriginVerdict,
} from "./browser-agent/origin-policy";
import { LEGACY_BROWSER_PARTITION } from "./browser-partition";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

export const BROWSER_PLUGIN_ID = "pi.browser";
export const BROWSER_VIEW_ID = "browser";
const BROWSER_REVEAL_TIMEOUT_MS = 5_000;
const BROWSER_CDP_TIMEOUT_MS = 30_000;
const DEFAULT_BROWSER_TAB_ID = "plugin:pi.browser/browser";

export type BrowserRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type BrowserNavigateInput = {
  url?: string;
  path?: string;
};

/**
 * Translate a plugin-page hole into window coordinates and clamp it so the
 * guest cannot cover chat/composer outside the calling plugin view.
 */
export function clampGuestBounds(
  view: BrowserRect,
  hole: BrowserRect,
): BrowserRect | null {
  const x = Math.max(view.x, view.x + hole.x);
  const y = Math.max(view.y, view.y + hole.y);
  const right = Math.min(view.x + view.width, view.x + hole.x + hole.width);
  const bottom = Math.min(view.y + view.height, view.y + hole.y + hole.height);
  const width = Math.floor(right - x);
  const height = Math.floor(bottom - y);
  if (width < 1 || height < 1) return null;
  return {
    x: Math.floor(x),
    y: Math.floor(y),
    width,
    height,
  };
}

/**
 * Convert a chrome page's hole from its own CSS pixels to DIP.
 *
 * A docked view follows the app's Appearance type scale as page zoom
 * (`PluginViewHost`), so a rect the page measured at 125% covers 1.25 DIP per
 * pixel in the window. Without this the guest page would sit in a hole smaller
 * than the one the chrome actually draws from 100% type upward.
 */
export function scaleGuestHole(hole: BrowserRect, scale: unknown): BrowserRect {
  const factor = Number(scale);
  if (!Number.isFinite(factor) || factor <= 0 || factor === 1) return hole;
  return {
    x: hole.x * factor,
    y: hole.y * factor,
    width: hole.width * factor,
    height: hole.height * factor,
  };
}

function asRect(value: unknown): BrowserRect | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const x = Number(record.x);
  const y = Number(record.y);
  const width = Number(record.width);
  const height = Number(record.height);
  if (![x, y, width, height].every((n) => Number.isFinite(n))) return null;
  return { x, y, width, height };
}

export type BrowserHostDeps = {
  createPane: (
    onState: (state: BrowserState) => void,
    onOpenUrl: (url: string) => void,
    partition: string,
  ) => BrowserPane;
  /**
   * Storage partition for a session's pages (ADR 0353 §8.2). Without one the
   * pane keeps the legacy global partition.
   */
  partitionFor?: (sessionId: string) => string;
  onOpenUrl?: (url: string, sessionId?: string) => void;
  isPluginLoaded: (pluginId: string) => boolean;
  getFileRoots: (sessionId?: string) => Promise<readonly string[]>;
  getScratchDir?: (sessionId?: string) => string | null;
  onState: (state: BrowserState) => void;
  onPresentationState?: (state: BrowserState) => void;
  onRevealView?: (sessionId: string, tabId?: string, location?: BrowserNavigateInput) => void;
};

type ChromeSurface = {
  pluginId: string;
  viewId: string;
  visible: boolean;
  bounds: BrowserRect;
  /**
   * Page zoom the chrome page is painting at. The page measures its guest hole
   * in its own CSS pixels, so once the host scales that page with the app's
   * type scale one chrome CSS pixel covers `scale` DIP (see `scaleGuestHole`).
   */
  scale?: number;
};

type BrowserRevealWaiter = {
  sessionId: string;
  resolve: () => void;
  reject: (error: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
};

type BrowserPage = {
  key: string;
  sessionId: string;
  tabId: string | null;
  pane: BrowserPane;
  cdp: BrowserCdp;
  state: BrowserState | null;
  started: boolean;
  navigationVersion: number;
  navigating: boolean;
};

/**
 * Bound any CDP round trip on the guest. A page that opens a native dialog
 * or runs a busy loop never answers `debugger.sendCommand`, and neither the
 * CDP layer nor the RPC timeout table bounds it (#1611) — without this the
 * agent's browser tool call hangs forever. On timeout the whole debugger
 * session is detached as recovery, which also drops previously created
 * snapshot uids; the tool result explains the timeout so the agent can
 * re-snapshot.
 */
function withCdpDeadline<T>(
  page: BrowserPage,
  wc: WebContents,
  run: () => Promise<T>,
  label: string,
): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => {
      const error = Object.assign(
        new Error(`browser ${label} timed out after ${BROWSER_CDP_TIMEOUT_MS}ms`),
        { code: "TIMEOUT" },
      );
      reject(error);
      try {
        page.cdp.detach(wc);
      } catch {
        // Preserve the timeout result if the guest is already shutting down.
      }
    }, BROWSER_CDP_TIMEOUT_MS);
  });
  return Promise.race([Promise.resolve().then(run), timedOut])
    .finally(() => { if (timeout) clearTimeout(timeout); });
}

function captureScreenshotWithDeadline<T>(
  page: BrowserPage,
  capture: (wc: WebContents) => Promise<T>,
): Promise<T> {
  return page.pane.captureScreenshot((wc) =>
    withCdpDeadline(page, wc, () => capture(wc), "screenshot"),
  );
}

/** How long a `pick` waits for the user's click before answering `null`. */
const BROWSER_PICK_MS = 15_000;

/** `wait_for` bounds. Mirrors the budgets in ADR 0353 section 6.4. */
const BROWSER_WAIT_DEFAULT_MS = 5_000;
const BROWSER_WAIT_MAX_MS = 15_000;
const BROWSER_WAIT_POLL_MS = 150;

/**
 * The condition a `wait_for` call polls, as a page expression that evaluates
 * to `true` once it holds. Anything the caller could inject is JSON-quoted.
 */
function waitExpression(input: {
  until: "load" | "selector" | "text" | "url";
  value?: string;
}): string {
  const value = String(input.value ?? "");
  if (input.until !== "load" && !value) {
    throw Object.assign(
      new Error(`wait_for ${input.until} needs a value`),
      { code: "INVALID_ARGUMENT" },
    );
  }
  const quoted = JSON.stringify(value);
  switch (input.until) {
    case "load":
      return 'document.readyState === "complete"';
    case "selector":
      return `document.querySelector(${quoted}) !== null`;
    case "text":
      return `((document.body && document.body.innerText) || "").includes(${quoted})`;
    case "url":
      return `location.href.includes(${quoted})`;
  }
}

/** Host-owned pages, keyed by conversation and resource tab. */
export class BrowserHost {
  private readonly deps: BrowserHostDeps;
  private readonly pages = new Map<string, BrowserPage>();
  private readonly sessionLogs = new Map<string, BrowserSessionLogs>();
  /** Extra origins a session admits beyond the built-in loopback rules. */
  private readonly sessionOriginRules = new Map<string, string[]>();
  private readonly locations = new Map<string, string>();
  private readonly selectedTabs = new Map<string, string | null>();
  private readonly connectedTabs = new Map<string, string | null>();
  private readonly revealWaiters = new Set<BrowserRevealWaiter>();
  private active: BrowserPage | null = null;
  private window: BrowserWindow | null = null;
  private chrome: ChromeSurface | null = null;
  private hole: BrowserRect | null = null;
  private holePluginId: string | null = null;

  constructor(deps: BrowserHostDeps) { this.deps = deps; }

  setWindow(window: BrowserWindow | null): void {
    this.window = window;
    if (!window) { this.disposeGuest(); return; }
    for (const page of this.pages.values()) page.pane.setWindow(window);
    this.applyGuest();
  }

  setChromeSurface(surface: ChromeSurface | null): void {
    this.chrome = surface;
    this.applyGuest();
    this.resolveVisibleRevealWaiters();
  }

  async reveal(sessionId?: string): Promise<void> {
    const id = sessionId?.trim();
    if (!id) throw this.unavailableError("Browser reveal requires an active session.");
    if (!this.deps.isPluginLoaded(BROWSER_PLUGIN_ID)) {
      throw this.unavailableError("The Browser plugin is unavailable.");
    }
    if (this.isBrowserVisibleForSession(id)) return;
    const revealView = this.deps.onRevealView;
    if (!revealView) throw this.unavailableError("Browser view cannot be opened by this host.");

    let waiter: BrowserRevealWaiter | undefined;
    const visible = new Promise<void>((resolve, reject) => {
      const entry: BrowserRevealWaiter = {
        sessionId: id,
        resolve,
        reject: (error) => reject(error),
        timeout: setTimeout(() => {
          this.rejectRevealWaiter(
            entry,
            this.unavailableError(
              "Browser view did not become visible for the calling session. Switch to that session and retry.",
            ),
          );
        }, BROWSER_REVEAL_TIMEOUT_MS),
      };
      waiter = entry;
      this.revealWaiters.add(entry);
    });

    try {
      const tabId = this.active?.sessionId === id
        ? this.active.tabId ?? undefined
        : this.selectedTabs.get(id) ?? undefined;
      revealView(id, tabId);
    } catch (error) {
      if (waiter) {
        this.rejectRevealWaiter(
          waiter,
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    }
    return visible;
  }

  getContext(): { sessionId?: string; tabId?: string } {
    return this.active ? this.contextFor(this.active) : {};
  }

  private contextFor(page: BrowserPage): { sessionId?: string; tabId?: string } {
    return {
      ...(page.sessionId ? { sessionId: page.sessionId } : {}),
      ...(page.tabId ? { tabId: page.tabId } : {}),
    };
  }

  private isBrowserVisibleForSession(sessionId: string): boolean {
    return this.chrome?.visible === true &&
      this.chrome.pluginId === BROWSER_PLUGIN_ID &&
      this.chrome.viewId === BROWSER_VIEW_ID &&
      this.active?.sessionId === sessionId;
  }

  private resolveVisibleRevealWaiters(): void {
    for (const waiter of [...this.revealWaiters]) {
      if (!this.isBrowserVisibleForSession(waiter.sessionId)) continue;
      this.revealWaiters.delete(waiter);
      clearTimeout(waiter.timeout);
      waiter.resolve();
    }
  }

  private rejectRevealWaiter(waiter: BrowserRevealWaiter, error: Error): void {
    if (!this.revealWaiters.delete(waiter)) return;
    clearTimeout(waiter.timeout);
    waiter.reject(error);
  }

  private unavailableError(message: string): Error & { code: string } {
    return Object.assign(new Error(message), { code: "UNAVAILABLE" });
  }

  private assertBrowserViewVisible(): void {
    if (
      this.chrome?.visible === true &&
      this.chrome.pluginId === BROWSER_PLUGIN_ID &&
      this.chrome.viewId === BROWSER_VIEW_ID
    ) return;
    throw Object.assign(
      new Error("Browser view must be visible before browser operations can run"),
      { code: "UNAVAILABLE" },
    );
  }

  private key(sessionId: string, tabId: string | null): string {
    return JSON.stringify([sessionId, tabId]);
  }

  private pageFor(sessionId: string, tabId: string | null): BrowserPage {
    const key = this.key(sessionId, tabId);
    const existing = this.pages.get(key);
    if (existing) return existing;
    const partition = this.deps.partitionFor?.(sessionId) ?? LEGACY_BROWSER_PARTITION;
    const page: BrowserPage = {
      key, sessionId, tabId, cdp: new BrowserCdp(), state: null,
      started: false, navigationVersion: 0, navigating: false,
      pane: this.deps.createPane(
        (state) => {
          if (this.pages.get(key) !== page) return;
          page.state = state;
          if (state.url && !page.navigating) this.locations.set(key, state.url);
          this.publishPage(page);
        },
        (url) => {
          if (this.pages.get(key) === page) this.deps.onOpenUrl?.(url, sessionId || undefined);
        },
        partition,
      ),
    };
    page.pane.setWindow(this.window);
    // Console and network output go to this session's log files. The sinks are
    // attached before the first CDP attach, which is what enables `Network`.
    const logs = this.logsFor(sessionId);
    if (logs) {
      page.cdp.setConsoleSink((message) => logs.appendConsole(message));
      page.cdp.setNetworkSink((entry) => logs.appendNetwork(entry));
    }
    this.pages.set(key, page);
    return page;
  }

  /**
   * The session's browser log directory, created on first use. A session
   * without a scratch directory keeps no log: an unwritable path is not a
   * reason to fail a page action.
   */
  logsFor(sessionId: string): BrowserSessionLogs | null {
    const existing = this.sessionLogs.get(sessionId);
    if (existing) return existing;
    const scratch = this.deps.getScratchDir?.(sessionId);
    if (!scratch) return null;
    try {
      const logs = new BrowserSessionLogs(join(scratch, "browser"));
      this.sessionLogs.set(sessionId, logs);
      return logs;
    } catch {
      return null;
    }
  }

  private publishPage(page: BrowserPage): void {
    const state = this.stateFor(page);
    if (!state) return;
    this.deps.onState(state);
    if (this.active === page) this.deps.onPresentationState?.(state);
  }

  private publishCurrent(): void {
    const state = this.getState() ?? {
      url: "", title: "", isLoading: false, canGoBack: false, canGoForward: false,
      ...this.getContext(),
    };
    this.deps.onState(state);
    this.deps.onPresentationState?.(state);
  }

  setChromeSession(sessionId: string | undefined, tabId?: string, location?: string): boolean {
    const id = sessionId?.trim() || "";
    const tab = tabId ?? (this.active?.sessionId === id
      ? this.active.tabId : this.selectedTabs.get(id) ?? null);
    const page = this.pageFor(id, tab);
    if (this.active === page) return false;
    this.active?.pane.setVisible(false);
    this.active = page;
    this.selectedTabs.set(id, tab);
    const target = this.locations.get(page.key) ?? location?.trim();
    const navigate = !page.started && !page.navigating;
    if (target && navigate) {
      page.started = false;
      page.state = null;
      this.publishCurrent();
      this.applyGuest();
      void this.navigatePage(page, target).catch((error) => {
        console.warn("Browser tab restore failed", error);
      });
    } else {
      this.publishCurrent();
      this.applyGuest();
    }
    return true;
  }

  setGuestHole(pluginId: string, hole: unknown): BrowserRect | null {
    this.hole = asRect(hole);
    this.holePluginId = pluginId;
    this.applyGuest();
    return this.guestBounds();
  }

  setGuestVisible(pluginId: string, visible: boolean): void {
    if (!visible && this.holePluginId === pluginId) {
      this.active?.pane.setVisible(false);
    } else if (visible) {
      this.applyGuest();
    }
  }

  /** A new preview has its own page even before the renderer mounts its tab. */
  async openTab(input: BrowserNavigateInput, sessionId: string): Promise<{ tabId: string; state: BrowserState | null }> {
    this.assertPluginAvailable();
    const id = sessionId.trim();
    if (!id) throw this.unavailableError("Browser navigation requires a session.");
    const tabId = `plugin:pi.browser/browser:${randomUUID()}`;
    const page = this.pageFor(id, tabId);
    this.selectedTabs.set(id, tabId);
    this.connectedTabs.set(id, tabId);
    const navigation = this.navigatePage(page, String(input.path ?? input.url ?? "").trim());
    this.deps.onRevealView?.(id, tabId, input);
    return { tabId, state: await navigation };
  }

  async navigate(input: BrowserNavigateInput, sessionId?: string, tabId?: string): Promise<BrowserState | null> {
    this.assertPluginAvailable();
    const target = String(input.path ?? input.url ?? "").trim();
    let page: BrowserPage;
    if (sessionId !== undefined) {
      const id = sessionId.trim();
      if (!id) throw this.unavailableError("Browser navigation requires a session.");
      const selected = tabId ?? this.connectedTabs.get(id) ?? this.selectedTabs.get(id) ?? DEFAULT_BROWSER_TAB_ID;
      const key = this.key(id, selected);
      const existing = this.pages.get(key);
      if (tabId !== undefined && !existing) throw this.unavailableError("The Browser tab is closed.");
      page = existing ?? this.pageFor(id, selected);
      if (tabId === undefined) this.connectedTabs.set(id, selected);
      if (!existing) this.selectedTabs.set(id, selected);
      const navigation = target ? this.navigatePage(page, target) : Promise.resolve(this.stateFor(page));
      if (!existing) this.deps.onRevealView?.(id, selected);
      return navigation;
    }
    page = this.operationPage();
    return target ? this.navigatePage(page, target) : this.stateFor(page);
  }

  private async navigatePage(page: BrowserPage, target: string): Promise<BrowserState | null> {
    const version = ++page.navigationVersion;
    page.navigating = true;
    this.locations.set(page.key, target);
    const current = () => this.pages.get(page.key) === page && page.navigationVersion === version;
    let roots: readonly string[];
    try {
      roots = await this.getFileRoots(page.sessionId || undefined);
    } catch (error) {
      if (!current()) return null;
      page.navigating = false;
      page.started = false;
      page.state = { url: target, title: "", isLoading: false, canGoBack: false,
        canGoForward: false, loadError: error instanceof Error ? error.message : String(error) };
      this.publishPage(page);
      if (this.active === page) this.applyGuest();
      return null;
    }
    if (!current()) return null;
    let state: BrowserState | null;
    try {
      state = await page.pane.navigateAndWait(target, roots[0] ?? null);
    } catch (error) {
      if (!current()) return null;
      page.navigating = false;
      page.started = false;
      page.state = { url: target, title: "", isLoading: false, canGoBack: false,
        canGoForward: false, loadError: error instanceof Error ? error.message : String(error) };
      this.publishPage(page);
      if (this.active === page) this.applyGuest();
      return null;
    }
    if (!current()) return null;
    page.navigating = false;
    page.started = state !== null;
    page.state = state ?? page.pane.getState();
    this.locations.set(page.key, state?.url || target);
    if (!state && !page.state?.loadError) {
      page.state = { url: target, title: "", isLoading: false,
        canGoBack: false, canGoForward: false, loadError: "INVALID_URL" };
    }
    this.publishPage(page);
    if (this.active === page) this.applyGuest();
    return state ? { ...state, ...this.contextFor(page) } : null;
  }

  private assertPluginAvailable(): void {
    if (!this.deps.isPluginLoaded(BROWSER_PLUGIN_ID)) {
      throw this.unavailableError("The Browser plugin is unavailable.");
    }
  }

  /** Trusted tool session identity never falls back to the visible page. */
  private operationPage(sessionId?: string, tabId?: string): BrowserPage {
    this.assertPluginAvailable();
    if (sessionId !== undefined) {
      const id = sessionId.trim();
      const tab = tabId ?? this.connectedTabs.get(id) ?? this.selectedTabs.get(id);
      const page = id && tab !== undefined ? this.pages.get(this.key(id, tab)) : undefined;
      if (!page) throw this.unavailableError("No Browser page is connected to this session. Navigate or open a preview first.");
      if (tabId === undefined) this.connectedTabs.set(id, page.tabId);
      return page;
    }
    // Unscoped plugin/UI calls retain their existing visible-page boundary.
    this.assertBrowserViewVisible();
    if (!this.active) throw this.unavailableError("browser guest is not available");
    return this.active;
  }

  private stateFor(page: BrowserPage): BrowserState | null {
    return page.state ? { ...page.state, ...this.contextFor(page) } : null;
  }

  action(action: "back" | "forward" | "reload" | "stop", sessionId?: string, tabId?: string): void {
    const page = this.operationPage(sessionId, tabId);
    if (page.state) page.pane.action(action);
  }

  getState(): BrowserState | null {
    return this.active ? this.stateFor(this.active) : null;
  }

  getStateForPlugin(sessionId?: string, tabId?: string): BrowserState | null {
    return this.stateFor(this.operationPage(sessionId, tabId));
  }

  /** Rehydrate side-panel tabs after a renderer reload; DOM stays in Main. */
  /**
   * Tabs this session owns, with the active one marked. A tab id is a
   * capability: it is only ever returned to the session that owns it.
   */
  listTabs(sessionId: string): {
    tabId: string;
    title: string;
    url: string;
    active: boolean;
    loading: boolean;
  }[] {
    const id = sessionId.trim();
    if (!id) return [];
    const active = this.selectedTabs.get(id) ?? this.connectedTabs.get(id) ?? null;
    return [...this.pages.values()]
      .filter((page) => page.sessionId === id && page.tabId !== null)
      .map((page) => {
        const state = this.stateFor(page);
        return {
          tabId: page.tabId as string,
          title: state?.title ?? "",
          url: state?.url ?? "",
          active: page.tabId === active,
          loading: state?.isLoading ?? page.navigating,
        };
      });
  }

  /** Make one of the session's tabs active for later calls and the chrome. */
  selectTab(sessionId: string, tabId: string): boolean {
    const id = sessionId.trim();
    const page = this.pages.get(this.key(id, tabId));
    if (!page || page.sessionId !== id) {
      throw Object.assign(new Error("That Browser tab is not open in this session."), {
        code: "NOT_FOUND",
      });
    }
    this.selectedTabs.set(id, tabId);
    this.connectedTabs.set(id, tabId);
    this.setChromeSession(id, tabId);
    return true;
  }

  /** Close a tab only if this session owns it. */
  closeTabOwned(sessionId: string, tabId: string | null): boolean {
    const id = sessionId.trim();
    const target = tabId ?? this.selectedTabs.get(id) ?? this.connectedTabs.get(id) ?? null;
    if (target !== null) {
      const page = this.pages.get(this.key(id, target));
      if (!page || page.sessionId !== id) {
        throw Object.assign(new Error("That Browser tab is not open in this session."), {
          code: "NOT_FOUND",
        });
      }
    }
    this.closeTab(id, target);
    return true;
  }

  getPages(sessionId: string): BrowserState[] {
    if (!this.deps.isPluginLoaded(BROWSER_PLUGIN_ID)) return [];
    return [...this.pages.values()].filter((page) => page.sessionId === sessionId && page.tabId !== null)
      .map((page) => this.stateFor(page) ?? {
        url: "", title: "", isLoading: page.navigating, canGoBack: false, canGoForward: false,
        ...this.contextFor(page),
      });
  }

  openExternal(sessionId?: string, tabId?: string): void {
    const page = this.operationPage(sessionId, tabId);
    if (page.started) page.pane.openExternal();
  }

  private currentPage(sessionId?: string, tabId?: string): BrowserPage {
    const page = this.operationPage(sessionId, tabId);
    if (!page.started) throw this.unavailableError("browser guest is not available");
    return page;
  }

  private requireWebContents(page: BrowserPage): WebContents {
    const wc = page.pane.getWebContents();
    if (!wc || wc.isDestroyed()) throw this.unavailableError("browser guest is not available");
    return wc;
  }

  async snapshot(sessionId?: string, tabId?: string): Promise<{ tree: string; url: string; title: string }> {
    const page = this.currentPage(sessionId, tabId);
    const wc = this.requireWebContents(page);
    return withCdpDeadline(page, wc, () => page.cdp.snapshot(wc), "snapshot");
  }

  async screenshot(input: { fullPage?: boolean } = {}, sessionId?: string, tabId?: string): Promise<{ mimeType: string; data: string; path?: string }> {
    const page = this.currentPage(sessionId, tabId);
    const shot = await captureScreenshotWithDeadline(page, (wc) => page.cdp.screenshot(wc, input));
    const scratch = this.deps.getScratchDir?.(sessionId ?? page.sessionId);
    if (!scratch) return shot;
    try {
      mkdirSync(scratch, { recursive: true });
      const path = join(scratch, `browser-screenshot-${Date.now()}.jpg`);
      writeFileSync(path, Buffer.from(shot.data, "base64"));
      return { ...shot, path };
    } catch { return shot; }
  }

  async click(uid: string, sessionId?: string, tabId?: string): Promise<void> {
    const page = this.currentPage(sessionId, tabId);
    return page.pane.withStableViewport((wc) =>
      withCdpDeadline(page, wc, () => page.cdp.click(wc, uid), "click"),
    );
  }
  async fill(uid: string, text: string, sessionId?: string, tabId?: string): Promise<void> {
    const page = this.currentPage(sessionId, tabId);
    const wc = this.requireWebContents(page);
    return withCdpDeadline(page, wc, () => page.cdp.fill(wc, uid, text), "fill");
  }
  /**
   * Arm the element picker: the user clicks an element in the page and the
   * call resolves with its DOM description. `null` means the wait ended
   * without a pick (timeout or Escape).
   */
  async pick(
    sessionId?: string,
    tabId?: string,
  ): Promise<{
    selector: string;
    role: string;
    name: string;
    text: string;
    box: { x: number; y: number; width: number; height: number };
    styles: Record<string, string>;
  } | null> {
    const page = this.currentPage(sessionId, tabId);
    const wc = this.requireWebContents(page);
    return withCdpDeadline(page, wc, () => page.cdp.pick(wc, BROWSER_PICK_MS), "pick");
  }
  async styles(
    uid: string,
    panel: "computed" | "matched",
    sessionId?: string,
    tabId?: string,
  ): Promise<{ computed: Record<string, string>; matched?: string[] }> {
    const page = this.currentPage(sessionId, tabId);
    const wc = this.requireWebContents(page);
    return withCdpDeadline(page, wc, () => page.cdp.styles(wc, uid, panel), "styles");
  }
  async selectOption(
    uid: string,
    value: string,
    sessionId?: string,
    tabId?: string,
  ): Promise<{ selected: string | null }> {
    const page = this.currentPage(sessionId, tabId);
    const wc = this.requireWebContents(page);
    return withCdpDeadline(page, wc, () => page.cdp.selectOption(wc, uid, value), "select_option");
  }
  async setChecked(
    uid: string,
    checked: boolean,
    sessionId?: string,
    tabId?: string,
  ): Promise<{ checked: boolean }> {
    const page = this.currentPage(sessionId, tabId);
    const wc = this.requireWebContents(page);
    return withCdpDeadline(page, wc, () => page.cdp.setChecked(wc, uid, checked), "set_checked");
  }
  async type(
    uid: string | null,
    text: string,
    sessionId?: string,
    tabId?: string,
  ): Promise<void> {
    const page = this.currentPage(sessionId, tabId);
    const wc = this.requireWebContents(page);
    return withCdpDeadline(page, wc, () => page.cdp.type(wc, uid, text), "type");
  }
  async hover(uid: string, sessionId?: string, tabId?: string): Promise<{ x: number; y: number }> {
    const page = this.currentPage(sessionId, tabId);
    return page.pane.withStableViewport((wc) =>
      withCdpDeadline(page, wc, () => page.cdp.hover(wc, uid), "hover"),
    );
  }
  async scroll(
    input: { uid?: string; deltaX?: number; deltaY?: number; unit?: "px" | "page" },
    sessionId?: string,
    tabId?: string,
  ): Promise<{ scrollX: number; scrollY: number }> {
    const page = this.currentPage(sessionId, tabId);
    return page.pane.withStableViewport((wc) =>
      withCdpDeadline(page, wc, () => page.cdp.scroll(wc, input), "scroll"),
    );
  }
  async pressKey(keys: readonly string[], sessionId?: string, tabId?: string): Promise<{ key: string; modifiers: number }> {
    const page = this.currentPage(sessionId, tabId);
    const wc = this.requireWebContents(page);
    return withCdpDeadline(page, wc, () => page.cdp.pressKey(wc, keys), "press_key");
  }
  /** Step through the page's own history; false means there is no entry. */
  async back(sessionId?: string, tabId?: string): Promise<boolean> {
    const page = this.currentPage(sessionId, tabId);
    const wc = this.requireWebContents(page);
    return withCdpDeadline(page, wc, () => page.cdp.historyStep(wc, -1), "back");
  }
  async forward(sessionId?: string, tabId?: string): Promise<boolean> {
    const page = this.currentPage(sessionId, tabId);
    const wc = this.requireWebContents(page);
    return withCdpDeadline(page, wc, () => page.cdp.historyStep(wc, 1), "forward");
  }
  async reload(sessionId?: string, tabId?: string): Promise<void> {
    const page = this.currentPage(sessionId, tabId);
    const wc = this.requireWebContents(page);
    return withCdpDeadline(page, wc, () => page.cdp.reload(wc), "reload");
  }
  /**
   * Poll the page until a condition holds. Bounded by the caller's timeout and
   * by `waitMaxMs`, so a wait can never keep a turn open on its own.
   */
  async waitFor(
    input: { until: "load" | "selector" | "text" | "url"; value?: string; timeoutMs?: number },
    sessionId?: string,
    tabId?: string,
  ): Promise<{ ok: true; elapsedMs: number }> {
    const page = this.currentPage(sessionId, tabId);
    const wc = this.requireWebContents(page);
    const timeout = Math.min(
      Math.max(Number(input.timeoutMs) || BROWSER_WAIT_DEFAULT_MS, 50),
      BROWSER_WAIT_MAX_MS,
    );
    const expression = waitExpression(input);
    const started = Date.now();
    for (;;) {
      const matched = await withCdpDeadline(
        page,
        wc,
        () => page.cdp.evaluate(wc, expression),
        "wait_for",
      );
      if (matched === true) return { ok: true, elapsedMs: Date.now() - started };
      if (Date.now() - started >= timeout) {
        throw Object.assign(
          new Error(`wait_for ${input.until} timed out after ${timeout}ms`),
          { code: "WAIT_TIMEOUT" },
        );
      }
      await new Promise((resolve) => setTimeout(resolve, BROWSER_WAIT_POLL_MS));
    }
  }
  async evaluate(expression: string, sessionId?: string, tabId?: string): Promise<unknown> {
    const page = this.currentPage(sessionId, tabId);
    const wc = this.requireWebContents(page);
    return withCdpDeadline(page, wc, () => page.cdp.evaluate(wc, expression), "evaluate");
  }
  /**
   * Page the console log. `messages` keeps the plugin API's old shape; the
   * file path, total count, and preview are what the agent tool returns.
   */
  consoleLog(
    input: { offset?: number; limit?: number; level?: "all" | "log" | "info" | "warn" | "error" | "debug"; since?: number } = {},
    sessionId?: string,
  ): ConsoleLogPage | null {
    return this.logsFor(sessionId ?? "")?.readConsole(input) ?? null;
  }

  networkLog(
    input: { offset?: number; limit?: number; since?: number } = {},
    sessionId?: string,
  ): NetworkLogPage | null {
    return this.logsFor(sessionId ?? "")?.readNetwork(input) ?? null;
  }

  /** Origins this session admits beyond loopback, e.g. from Settings later. */
  setOriginRules(sessionId: string, rules: readonly string[]): void {
    this.sessionOriginRules.set(sessionId, [...rules]);
  }

  /**
   * Whether a page-mutating action may run on the page the session is looking
   * at. Read-only actions never call this; the verdict is per action because
   * any navigation — including a link click — can change the origin.
   */
  checkMutableOrigin(sessionId?: string): {
    ok: boolean;
    origin: string | null;
    message?: string;
  } {
    let currentUrl = "";
    try {
      const page = this.operationPage(sessionId);
      currentUrl = this.stateFor(page)?.url ?? "";
    } catch {
      // No connected page: the action itself reports the missing page.
      return { ok: true, origin: null };
    }
    const rules = effectiveOriginRules(
      sessionId ? this.sessionOriginRules.get(sessionId.trim()) : undefined,
    );
    return mutationOriginVerdict(currentUrl, rules);
  }

  /**
   * Running loopback servers, plus the one-line hint when the current page is
   * not on one of them. Probing never starts or stops anything.
   */
  async devServers(sessionId?: string): Promise<{ servers: DevServer[]; hint?: string }> {
    const servers = await probeLoopbackServers();
    let currentUrl = "";
    try {
      const page = this.operationPage(sessionId);
      currentUrl = this.stateFor(page)?.url ?? "";
    } catch {
      // No page for this session yet: the hint is then purely advisory.
    }
    const hint = devServerHint(servers, currentUrl);
    return { servers, ...(hint ? { hint } : {}) };
  }

  console(limit?: number, sessionId?: string, tabId?: string): { messages: ReturnType<BrowserCdp["console"]> } {
    const page = this.operationPage(sessionId, tabId);
    if (!page.started) return { messages: [] };
    const wc = this.requireWebContents(page);
    void page.cdp.attach(wc);
    return { messages: page.cdp.console(limit) };
  }
  async cdpCommand(method: string, params?: unknown, sessionId?: string, tabId?: string): Promise<unknown> {
    const page = this.currentPage(sessionId, tabId);
    const wc = this.requireWebContents(page);
    if (method === "Page.captureScreenshot") {
      return captureScreenshotWithDeadline(page, (view) => page.cdp.send(view, method, params));
    }
    return withCdpDeadline(page, wc, () => page.cdp.send(wc, method, params), `cdp ${method}`);
  }

  /** Resolve containment roots from the owning session, not the visible UI. */
  getFileRoots(sessionId?: string): Promise<readonly string[]> {
    return this.deps.getFileRoots(sessionId);
  }

  async previewFile(): Promise<{ ok: true } | { ok: false; content: string }> {
    if (!this.deps.isPluginLoaded(BROWSER_PLUGIN_ID)) return {
      ok: false, content: "BrowserPreview: the Browser plugin is disabled. Enable pi.browser in Plugins to preview HTML.",
    };
    return { ok: true };
  }

  closeTab(sessionId: string, tabId: string | null): void {
    const key = this.key(sessionId, tabId);
    const page = this.pages.get(key);
    if (page) {
      this.pages.delete(key);
      page.navigationVersion += 1;
      page.cdp.detach(page.pane.getWebContents() ?? undefined);
      page.pane.dispose();
      if (this.active === page) this.active = null;
    }
    this.locations.delete(key);
    if (this.selectedTabs.get(sessionId) === tabId) this.selectedTabs.delete(sessionId);
  }

  closeSession(sessionId: string): void {
    for (const page of [...this.pages.values()]) {
      if (page.sessionId !== sessionId) continue;
      this.closeTab(sessionId, page.tabId);
    }
    this.selectedTabs.delete(sessionId);
    this.connectedTabs.delete(sessionId);
    // The log files stay on disk with the session scratch directory; only the
    // writer is dropped, so a deleted session cannot keep a file handle or a
    // map entry alive.
    this.sessionLogs.delete(sessionId);
    for (const key of this.locations.keys()) {
      if (JSON.parse(key)[0] === sessionId) this.locations.delete(key);
    }
  }

  dispose(): void { this.disposeGuest(); }

  /** Presentation is renderer-owned; page lifetime is not. */
  detachPresentation(): void {
    for (const page of this.pages.values()) page.pane.setVisible(false);
    this.active = null;
    this.chrome = null;
    this.hole = null;
    this.holePluginId = null;
  }

  disposeGuest(): void {
    for (const waiter of [...this.revealWaiters]) {
      this.rejectRevealWaiter(
        waiter,
        this.unavailableError("Browser view was closed before it became visible."),
      );
    }
    for (const page of this.pages.values()) {
      page.navigationVersion += 1;
      page.cdp.detach(page.pane.getWebContents() ?? undefined);
      page.pane.dispose();
    }
    this.pages.clear();
    this.locations.clear();
    this.selectedTabs.clear();
    this.connectedTabs.clear();
    this.detachPresentation();
  }

  private guestBounds(): BrowserRect | null {
    if (!this.chrome?.visible || !this.hole || this.holePluginId !== this.chrome.pluginId) return null;
    return clampGuestBounds(
      this.chrome.bounds,
      scaleGuestHole(this.hole, this.chrome.scale),
    );
  }

  private applyGuest(): void {
    if (!this.active) return;
    const bounds = this.guestBounds();
    if (!bounds || !this.active.started) { this.active.pane.setVisible(false); return; }
    this.active.pane.setBounds(bounds);
    this.active.pane.setVisible(true);
  }
}
