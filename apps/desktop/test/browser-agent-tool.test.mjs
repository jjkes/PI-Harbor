/**
 * Builtin Browser tool (ADR 0353 §6): action routing, argument validation, and
 * host error mapping. The Electron guest page is the external edge, so the tool
 * is driven here against a fake host.
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { BROWSER_ACTIONS } from "@pi-harbor/shared";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createBrowserTool } = await import("../electron/main/browser-agent/tool.ts");

/** The origin verdict is interleaved with every mutating action. */
const acted = (calls) => calls.filter((call) => call.op !== "check_origin");

function harness(overrides = {}, options = {}) {
  const calls = [];
  const audit = [];
  const host = {
    navigate: async (input, sessionId) => {
      calls.push({ op: "navigate", input, sessionId });
      return { url: "http://localhost:5173/", title: "Fixture", isLoading: false };
    },
    snapshot: async (sessionId) => {
      calls.push({ op: "snapshot", sessionId });
      return { tree: "- e1 WebArea", url: "http://localhost:5173/", title: "Fixture" };
    },
    screenshot: async (input, sessionId) => {
      calls.push({ op: "screenshot", input, sessionId });
      return { mimeType: "image/jpeg", data: "QUJD", path: "/scratch/shot.jpg" };
    },
    click: async (uid, sessionId) => {
      calls.push({ op: "click", uid, sessionId });
    },
    fill: async (uid, text, sessionId) => {
      calls.push({ op: "fill", uid, text, sessionId });
    },
    evaluate: async (expression, sessionId) => {
      calls.push({ op: "evaluate", expression, sessionId });
      return 42;
    },
    consoleLog: (input, sessionId) => {
      calls.push({ op: "console", input, sessionId });
      return {
        path: "/scratch/browser/console.log",
        totalLines: 12,
        preview: ["1\t1\terror\tboom"],
        since: input.since ?? 0,
        lines: ["1\t1\terror\tboom"],
        rotated: false,
      };
    },
    checkMutableOrigin: (sessionId) => {
      calls.push({ op: "check_origin", sessionId });
      return { ok: true, origin: "http://localhost:5173" };
    },
    type: async (uid, text, sessionId) => {
      calls.push({ op: "type", uid, text, sessionId });
    },
    pick: async (sessionId) => {
      calls.push({ op: "pick", sessionId });
      return {
        selector: "#save",
        role: "button",
        name: "Save",
        text: "Save",
        box: { x: 10, y: 20, width: 80, height: 30 },
        styles: { display: "inline-flex", gap: "8px" },
      };
    },
    styles: async (uid, panel, sessionId) => {
      calls.push({ op: "styles", uid, panel, sessionId });
      return panel === "matched"
        ? { computed: { display: "flex" }, matched: [".card"] }
        : { computed: { display: "flex" } };
    },
    listTabs: (sessionId) => {
      calls.push({ op: "list_tabs", sessionId });
      return [
        { tabId: "t1", title: "One", url: "http://localhost:5173/", active: true, loading: false },
        { tabId: "t2", title: "Two", url: "http://localhost:5173/app", active: false, loading: false },
      ];
    },
    selectTab: (sessionId, tabId) => {
      calls.push({ op: "select_tab", sessionId, tabId });
      return true;
    },
    closeTabOwned: (sessionId, tabId) => {
      calls.push({ op: "close_tab", sessionId, tabId });
      return true;
    },
    openTab: async (input, sessionId) => {
      calls.push({ op: "open_tab", input, sessionId });
      return { tabId: "t3", state: { url: input.url ?? "", title: "New" } };
    },
    devServers: async (sessionId) => {
      calls.push({ op: "dev_servers", sessionId });
      return {
        servers: [{ url: "http://localhost:5173/", port: 5173, source: "probe" }],
        hint: "Dev server detected at http://localhost:5173/; navigate there instead of guessing a port.",
      };
    },
    networkLog: (input, sessionId) => {
      calls.push({ op: "network", input, sessionId });
      return {
        path: "/scratch/browser/network.jsonl",
        totalLines: 3,
        preview: [{ method: "GET", url: "/api/x", status: 500 }],
        since: input.since ?? 0,
        entries: [{ method: "GET", url: "/api/x", status: 500 }],
        rotated: true,
      };
    },
    cdpCommand: async (method, params, sessionId) => {
      calls.push({ op: "cdp", method, params, sessionId });
      return { ok: true };
    },
    back: async (sessionId) => {
      calls.push({ op: "back", sessionId });
      return true;
    },
    forward: async (sessionId) => {
      calls.push({ op: "forward", sessionId });
      return false;
    },
    reload: async (sessionId) => {
      calls.push({ op: "reload", sessionId });
    },
    hover: async (uid, sessionId) => {
      calls.push({ op: "hover", uid, sessionId });
      return { x: 12, y: 34 };
    },
    selectOption: async (uid, value, sessionId) => {
      calls.push({ op: "select_option", uid, value, sessionId });
      return { selected: value };
    },
    setChecked: async (uid, checked, sessionId) => {
      calls.push({ op: "set_checked", uid, checked, sessionId });
      return { checked };
    },
    scroll: async (input, sessionId) => {
      calls.push({ op: "scroll", input, sessionId });
      return { scrollX: 0, scrollY: 400 };
    },
    pressKey: async (keys, sessionId) => {
      calls.push({ op: "press_key", keys, sessionId });
      return { key: "Enter", modifiers: 2 };
    },
    waitFor: async (input, sessionId) => {
      calls.push({ op: "wait_for", input, sessionId });
      return { ok: true, elapsedMs: 120 };
    },
    ...overrides,
  };
  const tool = createBrowserTool(() => host, { audit: (entry) => audit.push(entry), ...options });
  const run = (args, signal = new AbortController().signal) =>
    tool({ sessionId: "s1", toolCallId: "t1", args, signal });
  return { tool, calls, audit, run };
}

test("rejects a missing or unknown action without touching the page", async () => {
  const { calls, run } = harness();
  const missing = await run({});
  assert.equal(missing.ok, false);
  assert.equal(missing.isError, true);
  assert.equal(missing.errorCode, "BROWSER_ACTION_BLOCKED");
  assert.match(String(missing.content), /`action` is required/);

  const unknown = await run({ action: "teleport" });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.errorCode, "BROWSER_ACTION_BLOCKED");
  assert.match(String(unknown.content), /unknown action "teleport"/);
  assert.deepEqual(calls, []);
});

test("navigate requires a url or a workspace path", async () => {
  const { calls, run } = harness();
  const result = await run({ action: "navigate" });
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, "BROWSER_ACTION_BLOCKED");
  assert.deepEqual(calls, []);

  const url = await run({ action: "navigate", url: "http://localhost:5173/" });
  assert.equal(url.ok, true);
  assert.deepEqual(calls, [
    { op: "navigate", input: { url: "http://localhost:5173/" }, sessionId: "s1" },
  ]);
});

test("snapshot returns the tree with its page identity", async () => {
  const { run } = harness();
  const result = await run({ action: "snapshot" });
  assert.equal(result.ok, true);
  assert.deepEqual(result.content, {
    ok: true,
    action: "snapshot",
    tree: "- e1 WebArea",
    url: "http://localhost:5173/",
    title: "Fixture",
  });
});

test("screenshot carries an image block a vision model can read", async () => {
  const { run } = harness();
  const result = await run({ action: "screenshot", fullPage: true });
  assert.equal(result.ok, true);
  const content = result.content;
  assert.equal(content.path, "/scratch/shot.jpg");
  assert.equal(content.mimeType, "image/jpeg");
  assert.deepEqual(content.images, [{ mimeType: "image/jpeg", data: "QUJD" }]);
  assert.match(content.text, /saved at \/scratch\/shot\.jpg/);
});

test("click and fill address the element by uid", async () => {
  const { calls, run } = harness();
  const click = await run({ action: "click", uid: "e7" });
  assert.equal(click.ok, true);
  assert.deepEqual(click.content, { ok: true, action: "click", uid: "e7" });

  const missingUid = await run({ action: "click" });
  assert.equal(missingUid.ok, false);
  assert.match(String(missingUid.content), /`uid` is required/);

  await run({ action: "fill", uid: "e9", text: "a@b.c" });
  assert.deepEqual(acted(calls), [
    { op: "click", uid: "e7", sessionId: "s1" },
    { op: "fill", uid: "e9", text: "a@b.c", sessionId: "s1" },
  ]);
  // Every mutating attempt is judged, including the one that then failed
  // argument validation: three attempts, three verdicts.
  assert.equal(calls.filter((call) => call.op === "check_origin").length, 3);
});

test("evaluate, console, and cdp forward their arguments and results", async () => {
  const { calls, run } = harness();
  const evaluated = await run({ action: "evaluate", expression: "1 + 1" });
  assert.deepEqual(evaluated.content, { ok: true, action: "evaluate", result: 42 });

  const consoleResult = await run({
    action: "console",
    limit: 5000,
    level: "error",
    since: 3,
  });
  assert.deepEqual(consoleResult.content, {
    ok: true,
    action: "console",
    path: "/scratch/browser/console.log",
    totalLines: 12,
    preview: ["1\t1\terror\tboom"],
    since: 3,
    rotated: false,
    messages: ["1\t1\terror\tboom"],
  });

  const network = await run({ action: "network", since: 2, limit: 10 });
  assert.deepEqual(network.content, {
    ok: true,
    action: "network",
    path: "/scratch/browser/network.jsonl",
    totalLines: 3,
    preview: [{ method: "GET", url: "/api/x", status: 500 }],
    since: 2,
    rotated: true,
    entries: [{ method: "GET", url: "/api/x", status: 500 }],
  });

  const cdpResult = await run({
    action: "cdp",
    method: "DOM.getDocument",
    params: { depth: 1 },
  });
  assert.deepEqual(cdpResult.content, {
    ok: true,
    action: "cdp",
    result: { ok: true },
  });
  // The page limit is bounded before it reaches the host, and the cursor and
  // level filters are forwarded unchanged.
  assert.deepEqual(acted(calls), [
    { op: "evaluate", expression: "1 + 1", sessionId: "s1" },
    {
      op: "console",
      input: { since: 3, limit: 500, level: "error" },
      sessionId: "s1",
    },
    { op: "network", input: { since: 2, limit: 10 }, sessionId: "s1" },
    { op: "cdp", method: "DOM.getDocument", params: { depth: 1 }, sessionId: "s1" },
  ]);
});

test("host failures keep a typed error code the model can act on", async () => {
  const { run } = harness({
    click: async () => {
      throw Object.assign(new Error("could not resolve e7"), { code: "NOT_FOUND" });
    },
    cdpCommand: async () => {
      throw Object.assign(new Error("not allowed"), { code: "PERMISSION_DENIED" });
    },
    snapshot: async () => {
      throw new Error("guest is gone");
    },
  });
  const missing = await run({ action: "click", uid: "e7" });
  assert.equal(missing.ok, false);
  assert.equal(missing.isError, true);
  assert.equal(missing.errorCode, "BROWSER_UID_NOT_FOUND");

  const denied = await run({ action: "cdp", method: "Network.enable" });
  assert.equal(denied.errorCode, "BROWSER_CDP_METHOD_NOT_ALLOWED");

  const failed = await run({ action: "snapshot" });
  assert.equal(failed.errorCode, "BROWSER_ACTION_FAILED");
  assert.match(String(failed.content), /guest is gone/);
});

test("an unavailable host and a cancelled turn fail without side effects", async () => {
  const tool = createBrowserTool(() => null);
  const unavailable = await tool({
    sessionId: "s1",
    toolCallId: "t1",
    args: { action: "snapshot" },
    signal: new AbortController().signal,
  });
  assert.equal(unavailable.errorCode, "BROWSER_NO_PAGE");

  const { calls, run } = harness();
  const controller = new AbortController();
  controller.abort();
  const cancelled = await run({ action: "snapshot" }, controller.signal);
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.errorCode, "BROWSER_ACTION_BLOCKED");
  assert.deepEqual(calls, []);
});

test("history, hover, scroll, keys, and waits route to the host", async () => {
  const { calls, run } = harness();

  const back = await run({ action: "back" });
  assert.deepEqual(back.content, { ok: true, action: "back", navigated: true });
  const forward = await run({ action: "forward" });
  // A history end is reported as a fact, not as an error.
  assert.equal(forward.ok, true);
  assert.equal(forward.content.navigated, false);
  assert.match(forward.content.hint, /No older history entry/);
  await run({ action: "reload" });

  const hovered = await run({ action: "hover", uid: "e5" });
  assert.deepEqual(hovered.content, {
    ok: true,
    action: "hover",
    uid: "e5",
    point: { x: 12, y: 34 },
  });

  const scrolled = await run({ action: "scroll", deltaY: 2, unit: "page" });
  assert.deepEqual(scrolled.content, {
    ok: true,
    action: "scroll",
    scrollX: 0,
    scrollY: 400,
  });

  const pressed = await run({ action: "press_key", keys: ["CTRL", "Enter"] });
  assert.deepEqual(pressed.content, {
    ok: true,
    action: "press_key",
    key: "Enter",
    modifiers: 2,
  });
  // A single-chord string is accepted too.
  await run({ action: "press_key", key: "CTRL+Enter" });

  const waited = await run({
    action: "wait_for",
    until: "selector",
    value: "#done",
    timeoutMs: 900,
  });
  assert.deepEqual(waited.content, {
    ok: true,
    action: "wait_for",
    elapsedMs: 120,
  });

  const badUntil = await run({ action: "wait_for", until: "sometime" });
  assert.equal(badUntil.ok, false);
  assert.match(String(badUntil.content), /must be load, selector, text, or url/);

  assert.deepEqual(
    acted(calls).map((call) => call.op),
    ["back", "forward", "reload", "hover", "scroll", "press_key", "press_key", "wait_for"],
  );
  const actions = acted(calls);
  assert.deepEqual(actions[4].input, { deltaX: 0, deltaY: 2, unit: "page" });
  assert.deepEqual(actions[5].keys, ["CTRL", "Enter"]);
  assert.deepEqual(actions[6].keys, ["CTRL+Enter"]);
  assert.deepEqual(actions[7].input, {
    until: "selector",
    value: "#done",
    timeoutMs: 900,
  });
});

test("select_option and set_checked report the resulting control state", async () => {
  const { calls, run } = harness();
  const selected = await run({ action: "select_option", uid: "e30", value: "Pro" });
  assert.deepEqual(selected.content, {
    ok: true,
    action: "select_option",
    uid: "e30",
    selected: "Pro",
  });
  const checked = await run({ action: "set_checked", uid: "e31", checked: true });
  assert.deepEqual(checked.content, {
    ok: true,
    action: "set_checked",
    uid: "e31",
    checked: true,
  });
  // Absent `checked` is false, never undefined, so the host always gets a state.
  await run({ action: "set_checked", uid: "e31" });

  const missingValue = await run({ action: "select_option", uid: "e30" });
  assert.equal(missingValue.ok, false);
  assert.match(String(missingValue.content), /`value` is required/);

  assert.deepEqual(acted(calls), [
    { op: "select_option", uid: "e30", value: "Pro", sessionId: "s1" },
    { op: "set_checked", uid: "e31", checked: true, sessionId: "s1" },
    { op: "set_checked", uid: "e31", checked: false, sessionId: "s1" },
  ]);
});

test("dev_servers reports candidates with the navigation hint", async () => {
  const { calls, run } = harness();
  const result = await run({ action: "dev_servers" });
  assert.deepEqual(result.content, {
    ok: true,
    action: "dev_servers",
    servers: [{ url: "http://localhost:5173/", port: 5173, source: "probe" }],
    hint: "Dev server detected at http://localhost:5173/; navigate there instead of guessing a port.",
  });
  assert.deepEqual(calls, [{ op: "dev_servers", sessionId: "s1" }]);
});

test("tabs lists, opens, selects, and closes only this session's tabs", async () => {
  const { calls, run } = harness();

  const listed = await run({ action: "tabs" });
  assert.deepEqual(listed.content, {
    ok: true,
    action: "tabs",
    tabs: [
      { tabId: "t1", title: "One", url: "http://localhost:5173/", active: true, loading: false },
      { tabId: "t2", title: "Two", url: "http://localhost:5173/app", active: false, loading: false },
    ],
    activeTabId: "t1",
  });

  const opened = await run({ action: "tabs", tabAction: "new", url: "http://localhost:5173/two" });
  assert.equal(opened.content.tabId, "t3");
  assert.equal(opened.content.tabAction, "new");

  const noTarget = await run({ action: "tabs", tabAction: "new" });
  assert.equal(noTarget.ok, false);
  assert.match(String(noTarget.content), /`url` or `path` is required/);

  const missingId = await run({ action: "tabs", tabAction: "select" });
  assert.equal(missingId.ok, false);
  assert.match(String(missingId.content), /`tabId` is required/);

  await run({ action: "tabs", tabAction: "select", tabId: "t2" });
  await run({ action: "tabs", tabAction: "close", tabId: "t2" });

  const unknown = await run({ action: "tabs", tabAction: "reorder" });
  assert.equal(unknown.ok, false);
  assert.match(String(unknown.content), /must be list, new, select, or close/);

  assert.deepEqual(
    calls.map((call) => call.op),
    ["list_tabs", "open_tab", "select_tab", "close_tab"],
  );
  assert.deepEqual(calls[1].input, { url: "http://localhost:5173/two" });
});

test("page mutation is refused on an origin the session has not admitted", async () => {
  const { calls, run } = harness({
    checkMutableOrigin: (sessionId) => {
      calls.push({ op: "check_origin", sessionId });
      return {
        ok: false,
        origin: "https://example.com",
        message: "Page actions are limited to approved origins",
      };
    },
  });
  const refused = await run({ action: "click", uid: "e7" });
  assert.equal(refused.ok, false);
  assert.equal(refused.errorCode, "BROWSER_ORIGIN_NOT_ALLOWED");
  assert.match(String(refused.content), /approved origins/);
  // The click never reached the host.
  assert.deepEqual(calls, [{ op: "check_origin", sessionId: "s1" }]);

  // Reading the page stays possible: the verdict only guards mutation.
  const snapshot = await run({ action: "snapshot" });
  assert.equal(snapshot.ok, true);
  assert.deepEqual(calls.map((call) => call.op), ["check_origin", "snapshot"]);
});

test("an admitted origin lets the action through", async () => {
  const { calls, run } = harness();
  const clicked = await run({ action: "click", uid: "e7" });
  assert.equal(clicked.ok, true);
  assert.deepEqual(calls.map((call) => call.op), ["check_origin", "click"]);
});

test("styles reads the computed map, and matched selectors on request", async () => {
  const { calls, run } = harness();
  const computed = await run({ action: "styles", uid: "e12" });
  assert.deepEqual(computed.content, {
    ok: true,
    action: "styles",
    uid: "e12",
    panel: "computed",
    computed: { display: "flex" },
  });

  const matched = await run({ action: "styles", uid: "e12", panel: "matched" });
  assert.deepEqual(matched.content.matched, [".card"]);

  const missing = await run({ action: "styles" });
  assert.equal(missing.ok, false);
  assert.match(String(missing.content), /`uid` is required/);

  assert.deepEqual(acted(calls), [
    { op: "styles", uid: "e12", panel: "computed", sessionId: "s1" },
    { op: "styles", uid: "e12", panel: "matched", sessionId: "s1" },
  ]);
});

test("every browser attempt leaves one structural audit record", async () => {
  const { audit, run } = harness();
  await run({ action: "snapshot" });
  await run({ action: "click", uid: "e7" });
  // Argument validation never reaches the browser, so it leaves no record; the
  // log stays a record of what could have touched a page.
  await run({ action: "teleport" });

  assert.deepEqual(audit, [
    { sessionId: "s1", surface: "browser", action: "snapshot", outcome: "ok" },
    {
      sessionId: "s1",
      surface: "browser",
      action: "click",
      outcome: "ok",
    },
  ]);
  // The record never carries typed text or coordinates.
  for (const entry of audit) {
    assert.deepEqual(Object.keys(entry).sort(), [
      "action",
      "errorCode",
      "outcome",
      "sessionId",
      "surface",
    ].filter((key) => key in entry).sort());
  }
});

test("a refused origin is audited as blocked with the origin it targeted", async () => {
  const { audit, run } = harness({
    checkMutableOrigin: () => ({
      ok: false,
      origin: "https://example.com",
      message: "not admitted",
    }),
  });
  await run({ action: "click", uid: "e7" });
  assert.deepEqual(audit, [
    {
      sessionId: "s1",
      surface: "browser",
      action: "click",
      outcome: "blocked",
      errorCode: "BROWSER_ORIGIN_NOT_ALLOWED",
      target: "https://example.com",
    },
  ]);
});

test("pick returns the element the user clicked, and a hint when nobody did", async () => {
  const picked = await harness().run({ action: "pick" });
  assert.equal(picked.ok, true);
  assert.deepEqual(picked.content.picked, {
    selector: "#save",
    role: "button",
    name: "Save",
    text: "Save",
    box: { x: 10, y: 20, width: 80, height: 30 },
    styles: { display: "inline-flex", gap: "8px" },
  });

  const quiet = await harness({ pick: async () => null }).run({ action: "pick" });
  assert.equal(quiet.ok, true);
  assert.match(String(quiet.content.hint), /No element was picked/);
});

test("type inserts text at the focused element, or wherever focus is", async () => {
  const { calls, run } = harness();
  const targeted = await run({ action: "type", uid: "e9", text: "a@b.c" });
  assert.deepEqual(targeted.content, {
    ok: true,
    action: "type",
    uid: "e9",
    characters: 5,
  });
  // Without a uid the text goes wherever focus already is.
  const free = await run({ action: "type", text: "hello" });
  assert.deepEqual(free.content, { ok: true, action: "type", characters: 5 });

  const empty = await run({ action: "type" });
  assert.equal(empty.ok, false);
  assert.match(String(empty.content), /`text` is required/);

  assert.deepEqual(acted(calls), [
    { op: "type", uid: "e9", text: "a@b.c", sessionId: "s1" },
    { op: "type", uid: null, text: "hello", sessionId: "s1" },
  ]);
});

test("every declared action reaches its own handler, not the placeholder default", async () => {
  // The shared vocabulary is what the model is told it may call. A declared
  // action without a `case` falls through to the "not available yet" default —
  // the exact gap `type` sat in before it was implemented.
  for (const action of BROWSER_ACTIONS) {
    const { run } = harness();
    const result = await run({
      action,
      url: "http://localhost:5173/",
      path: "index.html",
      uid: "e1",
      text: "hello",
      value: "a",
      keys: "ENTER",
      until: "load",
      method: "Runtime.evaluate",
      tabAction: "list",
    });
    assert.doesNotMatch(
      String(result.content),
      /is not available yet/,
      `declared action "${action}" has no handler`,
    );
  }
});
