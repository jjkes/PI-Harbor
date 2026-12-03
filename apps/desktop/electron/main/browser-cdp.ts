import type { WebContents } from "electron";
import { parseKeyChord } from "./browser-keys";

/** Chrome DevTools Protocol revision attached to the work-panel guest. */
export const BROWSER_CDP_PROTOCOL = "1.3";

/**
 * Deny-by-default CDP methods the public `pi.browser.cdp` API may send.
 * Cookie, storage, target, and network-interception methods stay off this list.
 */
export const BROWSER_CDP_ALLOWLIST = new Set([
  "Page.enable",
  "Page.reload",
  "Page.captureScreenshot",
  "Page.getLayoutMetrics",
  "Page.bringToFront",
  "Page.getNavigationHistory",
  "Page.navigateToHistoryEntry",
  "DOM.enable",
  "DOM.getDocument",
  "DOM.querySelector",
  "DOM.querySelectorAll",
  "DOM.getBoxModel",
  "DOM.describeNode",
  "DOM.scrollIntoViewIfNeeded",
  "DOM.getOuterHTML",
  "DOM.getAttributes",
  "Runtime.enable",
  "Runtime.evaluate",
  "Runtime.callFunctionOn",
  "Runtime.getProperties",
  "Runtime.awaitPromise",
  "Input.dispatchMouseEvent",
  "Input.dispatchKeyEvent",
  "Input.insertText",
  "Accessibility.enable",
  "Accessibility.getFullAXTree",
  "Accessibility.getPartialAXTree",
  "Console.enable",
  "Network.enable",
  "Network.disable",
  "CSS.enable",
  "CSS.getComputedStyleForNode",
  "CSS.getMatchedStylesForNode",
]);

const MAX_EVALUATE_CHARS = 64 * 1024;
const MAX_CONSOLE_MESSAGES = 100;
const SCREENSHOT_MAX_WIDTH = 1280;
const SCREENSHOT_MAX_HEIGHT = 2048;

export type BrowserConsoleMessage = {
  type: string;
  text: string;
  timestamp: number;
};

export type AxNode = {
  nodeId?: string;
  ignored?: boolean;
  role?: { value?: string };
  name?: { value?: string };
  backendDOMNodeId?: number;
  childIds?: string[];
};

/** One captured request/response pair, as written to the network log. */
export type NetworkCaptureEntry = {
  method: string;
  url: string;
  status?: number;
  mimeType?: string;
  size?: number;
  durationMs?: number;
  failed?: string;
  type?: string;
};

export type SnapshotResult = {
  tree: string;
  url: string;
  title: string;
};

export function isAllowedCdpMethod(method: string): boolean {
  return BROWSER_CDP_ALLOWLIST.has(method.trim());
}

/**
 * Flatten an accessibility tree into indented text with stable `eN` uids.
 * Ignored nodes are skipped; uids map to backend DOM node ids for click/fill.
 */
export function flattenAxTree(nodes: AxNode[]): {
  tree: string;
  uids: Map<string, number>;
} {
  const byId = new Map<string, AxNode>();
  for (const node of nodes) {
    if (typeof node.nodeId === "string") byId.set(node.nodeId, node);
  }
  const childIds = new Set<string>();
  for (const node of nodes) {
    for (const id of node.childIds ?? []) childIds.add(id);
  }
  const roots = nodes.filter(
    (node) => typeof node.nodeId === "string" && !childIds.has(node.nodeId),
  );
  const uids = new Map<string, number>();
  const lines: string[] = [];
  let next = 1;

  const walk = (node: AxNode, depth: number) => {
    if (!node.ignored) {
      const role = node.role?.value?.trim() || "Generic";
      const name = node.name?.value?.trim() ?? "";
      const uid = `e${next}`;
      next += 1;
      if (typeof node.backendDOMNodeId === "number") {
        uids.set(uid, node.backendDOMNodeId);
      }
      const label = name ? `${role} ${JSON.stringify(name)}` : role;
      lines.push(`${"  ".repeat(depth)}- ${uid} ${label}`);
    }
    for (const childId of node.childIds ?? []) {
      const child = byId.get(childId);
      if (child) walk(child, node.ignored ? depth : depth + 1);
    }
  };
  for (const root of roots) walk(root, 0);
  return { tree: lines.join("\n") || "(empty)", uids };
}

function consoleText(args: unknown): string {
  if (!Array.isArray(args)) return String(args ?? "");
  return args
    .map((arg) => {
      if (!arg || typeof arg !== "object") return String(arg);
      const record = arg as { value?: unknown; description?: string; type?: string };
      if (typeof record.value === "string") return record.value;
      if (record.value !== undefined) return String(record.value);
      if (typeof record.description === "string") return record.description;
      return record.type ?? "";
    })
    .filter(Boolean)
    .join(" ");
}

/**
 * The page-side half of `pick`: highlight what the pointer is over, resolve
 * once with the clicked element's shape, and resolve `null` on timeout or
 * Escape. Built as a string so the timeout lives inside the promise.
 */
export function pickExpression(timeoutMs: number): string {
  return `new Promise((resolve) => {
    const selectorFor = (element) => {
      if (element.id) return "#" + CSS.escape(element.id);
      const testId = element.getAttribute("data-testid");
      if (testId) return '[data-testid="' + CSS.escape(testId) + '"]';
      const parts = [];
      let node = element;
      while (node && node.nodeType === 1 && parts.length < 6) {
        let part = node.tagName.toLowerCase();
        const parent = node.parentElement;
        if (parent) {
          const siblings = Array.from(parent.children).filter((c) => c.tagName === node.tagName);
          if (siblings.length > 1) part += ":nth-of-type(" + (siblings.indexOf(node) + 1) + ")";
        }
        parts.unshift(part);
        node = parent;
      }
      return parts.join(" > ");
    };
    const overlay = document.createElement("div");
    overlay.setAttribute("data-pi-pick", "1");
    Object.assign(overlay.style, {
      position: "fixed", pointerEvents: "none", zIndex: "2147483647",
      border: "2px solid #4c8bf5", background: "rgba(76,139,245,0.12)",
      borderRadius: "2px", transition: "all 60ms linear",
    });
    let current = null;
    const move = (event) => {
      const target = document.elementFromPoint(event.clientX, event.clientY);
      if (!target || target === overlay || overlay.contains(target)) return;
      current = target;
      const rect = target.getBoundingClientRect();
      overlay.style.left = rect.left + "px";
      overlay.style.top = rect.top + "px";
      overlay.style.width = rect.width + "px";
      overlay.style.height = rect.height + "px";
    };
    const finish = (value) => {
      document.removeEventListener("mousemove", move, true);
      document.removeEventListener("click", click, true);
      document.removeEventListener("keydown", key, true);
      overlay.remove();
      clearTimeout(timer);
      resolve(value);
    };
    const click = (event) => {
      event.preventDefault();
      event.stopPropagation();
      const target = current || document.elementFromPoint(event.clientX, event.clientY);
      if (!target) return finish(null);
      const rect = target.getBoundingClientRect();
      const style = getComputedStyle(target);
      const styles = {};
      for (const name of ["display", "position", "color", "background-color", "font-size", "font-weight", "padding", "margin", "border-radius", "gap"]) {
        styles[name] = style.getPropertyValue(name);
      }
      finish({
        selector: selectorFor(target),
        role: target.getAttribute("role") || target.tagName.toLowerCase(),
        name: (target.getAttribute("aria-label") || target.getAttribute("name") || "").slice(0, 200),
        text: (target.textContent || "").trim().slice(0, 200),
        box: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
        styles,
      });
    };
    const key = (event) => {
      if (event.key === "Escape") finish(null);
    };
    const timer = setTimeout(() => finish(null), ${Math.max(250, Math.round(timeoutMs))});
    document.addEventListener("mousemove", move, true);
    document.addEventListener("click", click, true);
    document.addEventListener("keydown", key, true);
    (document.body || document.documentElement).appendChild(overlay);
  })`;
}

/** Flatten a CDP computed-style array into a property map. */
export function computedStyleRecord(
  entries: readonly { name?: string; value?: string }[] | undefined,
): Record<string, string> {
  const record: Record<string, string> = {};
  for (const entry of entries ?? []) {
    if (typeof entry?.name === "string" && typeof entry.value === "string") {
      record[entry.name] = entry.value;
    }
  }
  return record;
}

/** Selectors of the rules that match an element, de-duplicated, in CDP order. */
export function matchedSelectors(
  rules: readonly { rule?: { selectorList?: { text?: string } } }[] | undefined,
): string[] {
  const seen = new Set<string>();
  const selectors: string[] = [];
  for (const entry of rules ?? []) {
    const text = entry.rule?.selectorList?.text?.trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    selectors.push(text);
  }
  return selectors;
}

/**
 * CDP session bound to one guest WebContents. Re-attaches when the view is
 * recreated. Snapshot uids are valid only until the next snapshot.
 */
export class BrowserCdp {
  private attachedId: number | null = null;
  private uids = new Map<string, number>();
  private messages: BrowserConsoleMessage[] = [];
  private onDebuggerMessage?: (
    event: unknown,
    method: string,
    params: unknown,
  ) => void;
  private consoleSink?: (message: BrowserConsoleMessage) => void;
  private networkSink?: (entry: NetworkCaptureEntry) => void;
  /** Requests still in flight, keyed by CDP request id. */
  private networkPending = new Map<
    string,
    { method: string; url: string; type?: string; startedAt: number; status?: number; mimeType?: string }
  >();

  /**
   * Where captured console messages go. The host attaches a per-session log so
   * the messages reach disk; without a sink they stay in the ring buffer only.
   */
  setConsoleSink(sink: (message: BrowserConsoleMessage) => void): void {
    this.consoleSink = sink;
  }

  /**
   * Where finished network requests go. Setting a sink is what turns
   * `Network.enable` on for this page; the bodies of responses are never
   * requested, so a page cannot exfiltrate them into the log.
   */
  setNetworkSink(sink: (entry: NetworkCaptureEntry) => void): void {
    this.networkSink = sink;
  }

  isAttached(wc: WebContents): boolean {
    return this.attachedId === wc.id && !wc.isDestroyed() && wc.debugger.isAttached();
  }

  async attach(wc: WebContents): Promise<void> {
    if (wc.isDestroyed()) {
      throw new Error("browser guest is not available");
    }
    if (this.isAttached(wc)) return;
    this.detach();
    if (!wc.debugger.isAttached()) {
      wc.debugger.attach(BROWSER_CDP_PROTOCOL);
    }
    this.attachedId = wc.id;
    this.onDebuggerMessage = (_event, method, params) => {
      if (method.startsWith("Network.")) {
        this.captureNetworkEvent(method, params);
        return;
      }
      if (method !== "Runtime.consoleAPICalled" && method !== "Console.messageAdded") {
        return;
      }
      const record = params && typeof params === "object" ? (params as Record<string, unknown>) : {};
      const type =
        typeof record.type === "string"
          ? record.type
          : typeof (record.message as { level?: string } | undefined)?.level === "string"
            ? (record.message as { level: string }).level
            : "log";
      const text =
        method === "Console.messageAdded"
          ? String((record.message as { text?: string } | undefined)?.text ?? "")
          : consoleText(record.args);
      const message = { type, text, timestamp: Date.now() };
      this.messages.push(message);
      if (this.messages.length > MAX_CONSOLE_MESSAGES) this.messages.shift();
      this.consoleSink?.(message);
    };
    wc.debugger.on("message", this.onDebuggerMessage);
    await wc.debugger.sendCommand("Runtime.enable");
    await wc.debugger.sendCommand("Console.enable");
    if (this.networkSink) {
      await wc.debugger.sendCommand("Network.enable", { maxTotalBufferSize: 0 });
    }
    await wc.debugger.sendCommand("Page.enable");
    await wc.debugger.sendCommand("DOM.enable");
    await wc.debugger.sendCommand("Accessibility.enable");
    // Chromium ignores input on detached guests unless it emulates focus.
    // This does not focus or attach a native window, so background tools can
    // interact with their own page without disturbing the visible session.
    await wc.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
  }

  detach(wc?: WebContents): void {
    const target = wc && !wc.isDestroyed() ? wc : null;
    if (target?.debugger.isAttached()) {
      if (this.onDebuggerMessage) {
        target.debugger.off("message", this.onDebuggerMessage);
      }
      try {
        target.debugger.detach();
      } catch {
        // Already detached.
      }
    }
    this.onDebuggerMessage = undefined;
    this.attachedId = null;
    this.uids.clear();
    // A detach drops the in-flight view: those requests never finish and must
    // not be reported as if they had.
    this.networkPending.clear();
  }

  async send(wc: WebContents, method: string, params?: unknown): Promise<unknown> {
    if (!isAllowedCdpMethod(method)) {
      throw Object.assign(new Error(`CDP method not allowed: ${method}`), {
        code: "PERMISSION_DENIED",
      });
    }
    await this.attach(wc);
    return wc.debugger.sendCommand(
      method,
      (params && typeof params === "object" ? params : {}) as Record<string, unknown>,
    );
  }

  async snapshot(wc: WebContents): Promise<SnapshotResult> {
    await this.attach(wc);
    const raw = (await wc.debugger.sendCommand("Accessibility.getFullAXTree")) as {
      nodes?: AxNode[];
    };
    const flattened = flattenAxTree(Array.isArray(raw?.nodes) ? raw.nodes : []);
    this.uids = flattened.uids;
    return {
      tree: flattened.tree,
      url: wc.getURL(),
      title: wc.getTitle(),
    };
  }

  async screenshot(
    wc: WebContents,
    input: { fullPage?: boolean } = {},
  ): Promise<{ mimeType: string; data: string }> {
    await this.attach(wc);
    let clip: { x: number; y: number; width: number; height: number; scale: number } | undefined;
    if (input.fullPage) {
      const metrics = (await wc.debugger.sendCommand("Page.getLayoutMetrics")) as {
        contentSize?: { width?: number; height?: number };
        cssContentSize?: { width?: number; height?: number };
      };
      const size = metrics.cssContentSize ?? metrics.contentSize ?? { width: 0, height: 0 };
      const width = Math.max(1, Number(size.width) || 1);
      const height = Math.max(1, Number(size.height) || 1);
      const scale = Math.min(
        1,
        SCREENSHOT_MAX_WIDTH / width,
        SCREENSHOT_MAX_HEIGHT / height,
      );
      clip = { x: 0, y: 0, width, height, scale };
    }
    const result = (await wc.debugger.sendCommand("Page.captureScreenshot", {
      format: "jpeg",
      quality: 70,
      ...(clip ? { clip, captureBeyondViewport: true } : {}),
    })) as { data?: string };
    if (typeof result?.data !== "string" || !result.data) {
      throw new Error("screenshot produced no data");
    }
    return { mimeType: "image/jpeg", data: result.data };
  }

  /**
   * Visible center of a uid in viewport CSS pixels, scrolled into view first.
   * CDP box quads can include the detached native view's offscreen offset, so
   * the element is resolved in its own page viewport instead.
   */
  private async elementPoint(
    wc: WebContents,
    uid: string,
  ): Promise<{ x: number; y: number }> {
    const backendNodeId = this.requireUid(uid);
    await this.attach(wc);
    await wc.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: false });
    await wc.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
    const resolved = (await wc.debugger.sendCommand("DOM.resolveNode", { backendNodeId })) as {
      object?: { objectId?: string };
    };
    const objectId = resolved.object?.objectId;
    if (!objectId) throw Object.assign(new Error(`could not resolve ${uid}`), { code: "NOT_FOUND" });
    const evaluated = (await wc.debugger.sendCommand("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: `function () {
        const view = this.ownerDocument.defaultView;
        let rect = this.getBoundingClientRect();
        if (rect.left < 0 || rect.top < 0 || rect.right > view.innerWidth || rect.bottom > view.innerHeight) {
          this.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        }
        return new Promise(resolve => view.requestAnimationFrame(() => view.requestAnimationFrame(() => {
          rect = this.getBoundingClientRect();
          const left = Math.max(0, rect.left), right = Math.min(view.innerWidth, rect.right);
          const top = Math.max(0, rect.top), bottom = Math.min(view.innerHeight, rect.bottom);
          resolve(right > left && bottom > top ? { x: (left + right) / 2, y: (top + bottom) / 2 } : null);
        })));
      }`,
      awaitPromise: true,
      returnByValue: true,
    })) as { result?: { value?: { x?: number; y?: number } | null } };
    const point = evaluated.result?.value;
    if (typeof point?.x !== "number" || typeof point.y !== "number" || !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
      throw Object.assign(new Error(`no visible box for ${uid}`), { code: "NOT_FOUND" });
    }
    return { x: point.x, y: point.y };
  }

  private async readPage<T>(wc: WebContents, expression: string): Promise<T | null> {
    await this.attach(wc);
    const result = (await wc.debugger.sendCommand("Runtime.evaluate", {
      expression,
      returnByValue: true,
    })) as { result?: { value?: T }; exceptionDetails?: unknown };
    if (result.exceptionDetails) return null;
    return result.result?.value ?? null;
  }

  /**
   * Insert text as trusted keyboard input. An optional uid is focused first, so
   * a field that is not already focused still receives the text; without one
   * the text lands wherever focus currently is (after `press_key` navigation,
   * for example). `Input.insertText` delivers the string as one edit instead of
   * per-character events, so IME-hostile inputs do not mangle it.
   */
  async type(wc: WebContents, uid: string | null, text: string): Promise<void> {
    await this.attach(wc);
    if (uid) {
      const objectId = await this.resolveObject(wc, uid);
      await wc.debugger.sendCommand("Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: `function () {
          this.focus({ preventScroll: true });
          if (this instanceof HTMLElement && this.isContentEditable) {
            const selection = this.ownerDocument.getSelection();
            const range = this.ownerDocument.createRange();
            range.selectNodeContents(this);
            range.collapse(false);
            selection?.removeAllRanges();
            selection?.addRange(range);
          }
        }`,
      });
    }
    await wc.debugger.sendCommand("Input.insertText", { text });
  }

  async click(wc: WebContents, uid: string): Promise<void> {
    const { x, y } = await this.elementPoint(wc, uid);
    await wc.debugger.sendCommand("Input.dispatchMouseEvent", {
      type: "mouseMoved", x, y, button: "none", buttons: 0,
    });
    await wc.debugger.sendCommand("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    await wc.debugger.sendCommand("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button: "left",
      clickCount: 1,
      buttons: 0,
    });
  }

  /** Move the pointer onto a uid without pressing, so hover state settles. */
  async hover(wc: WebContents, uid: string): Promise<{ x: number; y: number }> {
    const point = await this.elementPoint(wc, uid);
    await wc.debugger.sendCommand("Input.dispatchMouseEvent", {
      type: "mouseMoved", x: point.x, y: point.y, button: "none", buttons: 0,
    });
    return point;
  }

  /**
   * Wheel-scroll at a uid, or at the viewport centre when no uid is given.
   * `unit: "page"` multiplies by the viewport height; the result reports where
   * the page actually ended up so a model can tell a no-op from a scroll.
   */
  async scroll(
    wc: WebContents,
    input: { uid?: string; deltaX?: number; deltaY?: number; unit?: "px" | "page" },
  ): Promise<{ scrollX: number; scrollY: number }> {
    const point = input.uid
      ? await this.elementPoint(wc, input.uid)
      : await this.viewportCenter(wc);
    const pageHeight = input.unit === "page" ? (await this.viewportSize(wc))?.height ?? 1 : 1;
    await wc.debugger.sendCommand("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: point.x,
      y: point.y,
      deltaX: Math.round((input.deltaX ?? 0) * pageHeight),
      deltaY: Math.round((input.deltaY ?? 0) * pageHeight),
      button: "none",
      buttons: 0,
    });
    const position = await this.readPage<{ x?: number; y?: number }>(
      wc,
      "({ x: window.scrollX, y: window.scrollY })",
    );
    return { scrollX: Number(position?.x) || 0, scrollY: Number(position?.y) || 0 };
  }

  private async viewportSize(
    wc: WebContents,
  ): Promise<{ width: number; height: number } | null> {
    const size = await this.readPage<{ width?: number; height?: number }>(
      wc,
      "({ width: window.innerWidth, height: window.innerHeight })",
    );
    if (!size) return null;
    return { width: Number(size.width) || 0, height: Number(size.height) || 0 };
  }

  private async viewportCenter(
    wc: WebContents,
  ): Promise<{ x: number; y: number }> {
    const size = await this.viewportSize(wc);
    if (!size) {
      throw Object.assign(new Error("the page reported no viewport"), {
        code: "TOOL_FAILED",
      });
    }
    return { x: Math.round(size.width / 2), y: Math.round(size.height / 2) };
  }

  /**
   * Trusted key press from canonical chord tokens (`["CTRL","SHIFT","Enter"]`),
   * so shortcuts land as real keyboard events rather than DOM calls.
   */
  async pressKey(
    wc: WebContents,
    keys: readonly string[],
  ): Promise<{ key: string; modifiers: number }> {
    await this.attach(wc);
    const chord = parseKeyChord(keys);
    const base = {
      modifiers: chord.modifiers,
      key: chord.key,
      code: chord.code,
      windowsVirtualKeyCode: chord.virtualKeyCode,
      nativeVirtualKeyCode: chord.virtualKeyCode,
    };
    await wc.debugger.sendCommand("Input.dispatchKeyEvent", {
      ...base,
      type: chord.text ? "keyDown" : "rawKeyDown",
      ...(chord.text ? { text: chord.text, unmodifiedText: chord.text } : {}),
    });
    await wc.debugger.sendCommand("Input.dispatchKeyEvent", {
      ...base,
      type: "keyUp",
    });
    return { key: chord.key, modifiers: chord.modifiers };
  }

  /** History step through the page's own entries; false at either end. */
  async historyStep(wc: WebContents, direction: -1 | 1): Promise<boolean> {
    await this.attach(wc);
    const history = (await wc.debugger.sendCommand("Page.getNavigationHistory")) as {
      currentIndex?: number;
      entries?: { id?: number }[];
    };
    const index = Number(history.currentIndex ?? -1) + direction;
    const target = history.entries?.[index];
    if (typeof target?.id !== "number") return false;
    await wc.debugger.sendCommand("Page.navigateToHistoryEntry", { entryId: target.id });
    return true;
  }

  /**
   * Let the user click an element in the page. Resolves `null` when the wait
   * ends without a pick, so the model can fall back to a snapshot.
   */
  async pick(
    wc: WebContents,
    timeoutMs: number,
  ): Promise<{
    selector: string;
    role: string;
    name: string;
    text: string;
    box: { x: number; y: number; width: number; height: number };
    styles: Record<string, string>;
  } | null> {
    await this.attach(wc);
    const result = (await wc.debugger.sendCommand("Runtime.evaluate", {
      expression: pickExpression(timeoutMs),
      awaitPromise: true,
      returnByValue: true,
    })) as {
      result?: { value?: unknown };
      exceptionDetails?: { exception?: { description?: string }; text?: string };
    };
    if (result.exceptionDetails) {
      throw Object.assign(
        new Error(
          result.exceptionDetails.exception?.description ??
            result.exceptionDetails.text ??
            "pick failed",
        ),
        { code: "TOOL_FAILED" },
      );
    }
    const value = result.result?.value;
    return value && typeof value === "object" ? (value as never) : null;
  }

  async reload(wc: WebContents): Promise<void> {
    await this.attach(wc);
    await wc.debugger.sendCommand("Page.reload", { ignoreCache: false });
  }

  async fill(wc: WebContents, uid: string, text: string): Promise<void> {
    const backendNodeId = this.requireUid(uid);
    await this.attach(wc);
    const resolved = (await wc.debugger.sendCommand("DOM.resolveNode", { backendNodeId })) as {
      object?: { objectId?: string };
    };
    const objectId = resolved.object?.objectId;
    if (!objectId) {
      throw Object.assign(new Error(`could not resolve ${uid}`), { code: "NOT_FOUND" });
    }
    await wc.debugger.sendCommand("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: `function (value) {
        this.focus({ preventScroll: true });
        if ("value" in this) {
          this.value = value;
          this.dispatchEvent(new Event("input", { bubbles: true }));
          this.dispatchEvent(new Event("change", { bubbles: true }));
          return;
        }
        this.textContent = value;
        this.dispatchEvent(new Event("input", { bubbles: true }));
      }`,
      arguments: [{ value: text }],
    });
  }

  /**
   * Choose a `<select>` option by value or visible label. Returns the value the
   * control actually holds afterwards, so a miss is visible to the model.
   */
  async selectOption(
    wc: WebContents,
    uid: string,
    value: string,
  ): Promise<{ selected: string | null }> {
    const objectId = await this.resolveObject(wc, uid);
    const result = (await wc.debugger.sendCommand("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: `function (wanted) {
        if (!(this instanceof HTMLSelectElement)) return { selected: null, notSelect: true };
        const options = Array.from(this.options || []);
        const match = options.find((option) =>
          option.value === wanted || (option.label || "").trim() === wanted ||
          (option.text || "").trim() === wanted);
        if (!match) return { selected: this.value || null, missing: true };
        match.selected = true;
        this.dispatchEvent(new Event("input", { bubbles: true }));
        this.dispatchEvent(new Event("change", { bubbles: true }));
        return { selected: this.value || null };
      }`,
      arguments: [{ value }],
      returnByValue: true,
    })) as {
      result?: { value?: { selected?: string | null; notSelect?: boolean; missing?: boolean } };
    };
    const outcome = result.result?.value;
    if (outcome?.notSelect) {
      throw Object.assign(new Error(`${uid} is not a select element`), {
        code: "INVALID_ARGUMENT",
      });
    }
    if (outcome?.missing) {
      throw Object.assign(
        new Error(`no option matches "${value}" in ${uid}`),
        { code: "NOT_FOUND" },
      );
    }
    return { selected: outcome?.selected ?? null };
  }

  /** Check or uncheck a checkbox/radio and report the resulting state. */
  async setChecked(
    wc: WebContents,
    uid: string,
    checked: boolean,
  ): Promise<{ checked: boolean }> {
    const objectId = await this.resolveObject(wc, uid);
    const result = (await wc.debugger.sendCommand("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: `function (wanted) {
        if (!("checked" in this)) return { checked: false, notCheckable: true };
        if (this.checked !== wanted) {
          this.click();
          if (this.checked !== wanted) {
            this.checked = wanted;
            this.dispatchEvent(new Event("input", { bubbles: true }));
            this.dispatchEvent(new Event("change", { bubbles: true }));
          }
        }
        return { checked: Boolean(this.checked) };
      }`,
      arguments: [{ value: checked }],
      returnByValue: true,
    })) as {
      result?: { value?: { checked?: boolean; notCheckable?: boolean } };
    };
    const outcome = result.result?.value;
    if (outcome?.notCheckable) {
      throw Object.assign(new Error(`${uid} is not checkable`), {
        code: "INVALID_ARGUMENT",
      });
    }
    return { checked: Boolean(outcome?.checked) };
  }

  /**
   * Read an element's styles. `computed` returns the resolved property map;
   * `matched` also returns the selectors of the rules that apply, which is what
   * a model needs to find the component that owns a look.
   */
  async styles(
    wc: WebContents,
    uid: string,
    panel: "computed" | "matched" = "computed",
  ): Promise<{ computed: Record<string, string>; matched?: string[] }> {
    const backendNodeId = this.requireUid(uid);
    await this.attach(wc);
    await wc.debugger.sendCommand("CSS.enable");
    const described = (await wc.debugger.sendCommand("DOM.describeNode", {
      backendNodeId,
    })) as { node?: { nodeId?: number } };
    const nodeId = described.node?.nodeId;
    if (typeof nodeId !== "number") {
      throw Object.assign(new Error(`could not resolve ${uid}`), { code: "NOT_FOUND" });
    }
    const computedStyle = (await wc.debugger.sendCommand("CSS.getComputedStyleForNode", {
      nodeId,
    })) as { computedStyle?: { name?: string; value?: string }[] };
    const computed = computedStyleRecord(computedStyle.computedStyle);
    if (panel !== "matched") return { computed };
    const matched = (await wc.debugger.sendCommand("CSS.getMatchedStylesForNode", {
      nodeId,
    })) as { matchedCSSRules?: { rule?: { selectorList?: { text?: string } } }[] };
    return { computed, matched: matchedSelectors(matched.matchedCSSRules) };
  }

  private async resolveObject(wc: WebContents, uid: string): Promise<string> {
    const backendNodeId = this.requireUid(uid);
    await this.attach(wc);
    const resolved = (await wc.debugger.sendCommand("DOM.resolveNode", { backendNodeId })) as {
      object?: { objectId?: string };
    };
    const objectId = resolved.object?.objectId;
    if (!objectId) {
      throw Object.assign(new Error(`could not resolve ${uid}`), { code: "NOT_FOUND" });
    }
    return objectId;
  }

  async evaluate(wc: WebContents, expression: string): Promise<unknown> {
    await this.attach(wc);
    const result = (await wc.debugger.sendCommand("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })) as {
      result?: { value?: unknown; description?: string; type?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    };
    if (result.exceptionDetails) {
      const message =
        result.exceptionDetails.exception?.description ||
        result.exceptionDetails.text ||
        "evaluation failed";
      throw Object.assign(new Error(message), { code: "TOOL_FAILED" });
    }
    const value = result.result?.value ?? result.result?.description ?? null;
    const serialized = JSON.stringify(value);
    if (serialized && serialized.length > MAX_EVALUATE_CHARS) {
      return {
        truncated: true,
        value: serialized.slice(0, MAX_EVALUATE_CHARS),
      };
    }
    return value;
  }

  console(limit = 50): BrowserConsoleMessage[] {
    const cap = Math.min(MAX_CONSOLE_MESSAGES, Math.max(1, Math.floor(limit) || 50));
    return this.messages.slice(-cap);
  }

  /**
   * Fold the Network domain's event stream into one entry per request. Only
   * metadata is kept: method, URL, status, size, duration, failure.
   */
  private captureNetworkEvent(method: string, params: unknown): void {
    if (!this.networkSink) return;
    const record = params && typeof params === "object"
      ? (params as Record<string, unknown>)
      : {};
    const requestId = typeof record.requestId === "string" ? record.requestId : "";
    if (!requestId) return;
    const timestamp = typeof record.timestamp === "number" ? record.timestamp : Date.now() / 1000;
    switch (method) {
      case "Network.requestWillBeSent": {
        const request = record.request as { method?: string; url?: string } | undefined;
        this.networkPending.set(requestId, {
          method: String(request?.method ?? "GET"),
          url: String(request?.url ?? ""),
          type: typeof record.type === "string" ? record.type : undefined,
          startedAt: timestamp,
        });
        return;
      }
      case "Network.responseReceived": {
        const pending = this.networkPending.get(requestId);
        if (!pending) return;
        const response = record.response as
          | { status?: number; mimeType?: string }
          | undefined;
        pending.status = typeof response?.status === "number" ? response.status : undefined;
        pending.mimeType = typeof response?.mimeType === "string" ? response.mimeType : undefined;
        return;
      }
      case "Network.loadingFinished": {
        const pending = this.networkPending.get(requestId);
        if (!pending) return;
        this.networkPending.delete(requestId);
        this.networkSink({
          method: pending.method,
          url: pending.url,
          ...(pending.status !== undefined ? { status: pending.status } : {}),
          ...(pending.mimeType !== undefined ? { mimeType: pending.mimeType } : {}),
          ...(typeof record.encodedDataLength === "number"
            ? { size: record.encodedDataLength }
            : {}),
          durationMs: Math.max(0, Math.round((timestamp - pending.startedAt) * 1000)),
          ...(pending.type !== undefined ? { type: pending.type } : {}),
        });
        return;
      }
      case "Network.loadingFailed": {
        const pending = this.networkPending.get(requestId);
        if (!pending) return;
        this.networkPending.delete(requestId);
        this.networkSink({
          method: pending.method,
          url: pending.url,
          failed: String(record.errorText ?? "failed"),
          durationMs: Math.max(0, Math.round((timestamp - pending.startedAt) * 1000)),
          ...(pending.type !== undefined ? { type: pending.type } : {}),
        });
        return;
      }
      default:
        return;
    }
  }

  private requireUid(uid: string): number {
    const id = this.uids.get(uid.trim());
    if (typeof id !== "number") {
      throw Object.assign(
        new Error(`unknown or stale uid "${uid}"; call snapshot first`),
        { code: "INVALID_ARGUMENT" },
      );
    }
    return id;
  }
}
