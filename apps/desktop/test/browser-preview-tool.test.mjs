import { readAppSource, readMainSource } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const sidecarSource = await readFile(
  new URL("../../../packages/host-runtime/src/agent-sidecar.ts", import.meta.url),
  "utf8",
);
const mainSource = await readMainSource();
const appSource = await readAppSource();
const apiSource = await readFile(
  new URL("../src/lib/api.ts", import.meta.url),
  "utf8",
);
const protocolSource = await readFile(
  new URL("../../../packages/shared/src/protocol.ts", import.meta.url),
  "utf8",
);
const runtimeSource = await readFile(
  new URL("../../../packages/agent-runtime/src/runtime.ts", import.meta.url),
  "utf8",
);
const pluginRuntimeSource = await readFile(
  new URL("../electron/main/plugin-runtime.ts", import.meta.url),
  "utf8",
);
const browserPluginSource = await readFile(
  new URL("../resources/plugins/pi.browser/main.js", import.meta.url),
  "utf8",
);
const pluginServicesSource = await readFile(
  new URL("../electron/main/services/plugin-services.ts", import.meta.url),
  "utf8",
);

test("sidecar routes main-local tools before the host-core proxy", () => {
  // Local tools short-circuit tools.execute; other methods still proxy.
  assert.match(sidecarSource, /setLocalTool\(name: string, handler: LocalToolHandler\)/);
  assert.match(
    sidecarSource,
    /method === "tools\.execute"\s*\?\s*this\.localTools\.get/,
  );
  // Host availability is only required on the proxy path, after local
  // dispatch — a local tool must work even if host-core is restarting.
  const proxyBranch = sidecarSource.slice(
    sidecarSource.indexOf('msg.method === "host.proxy"'),
  );
  assert.ok(
    proxyBranch.indexOf("this.localTools.get") <
      proxyBranch.indexOf('throw new Error("host unavailable")'),
  );
});

test("main serves BrowserPreview from its originating session workspace", async () => {
  assert.match(mainSource, /s\.setLocalTool\("BrowserPreview"/);
  // The local tool receives session identity from the sidecar and resolves the
  // workspace from that durable session, never from the visible shell project.
  const handler = mainSource.slice(
    mainSource.indexOf('s.setLocalTool("BrowserPreview"'),
    mainSource.indexOf("sidecar = s;"),
  );
  assert.match(handler, /async \(\{ args, sessionId \}\)/);
  assert.match(handler, /browserHost\.getFileRoots\(sessionId\)/);
  assert.doesNotMatch(handler, /workspace\.get/);
  assert.match(handler, /browserHost\.previewFile\(\)/);
  const services = await readFile(new URL("../electron/main/services/plugin-services.ts", import.meta.url), "utf8");
  const roots = services.slice(services.indexOf("getFileRoots: async"), services.indexOf("getScratchDir:"));
  assert.match(roots, /"session\.get", \{ id: sessionId \}/);
  // An isolated (ADR 0329) or workspace-bound session previews the checkout
  // its tools run in: the shared resolver asks host-core for that root, and
  // the session's scratch directory stays reachable beside it.
  assert.match(roots, /resolveBoundSessionRoot\(host, sessionId, res\.session\)/);
  assert.match(roots, /return \[bound, join\(dataDir, "scratch", sessionId\)\]/);
  // Every other session previews its project folders, as before.
  assert.match(roots, /projectFolderPaths\(res\.session\.projectPath/);
  assert.ok(
    handler.indexOf("resolveLocalFile(raw, root)") <
      handler.indexOf("browserHost.openTab"),
  );
  assert.doesNotMatch(handler, /browserPane\.navigate/);
  assert.match(handler, /await browserHost\.openTab\(\{ path: file \}, sessionId\)/);
  assert.match(protocolSource, /browserPreview: "pi-harbor\/browser\/event\/preview"/);
});

test("renderer routes browser preview events to the originating session", () => {
  assert.match(
    apiSource,
    /onBrowserPreview:[\s\S]*event: \{[\s\S]*sessionId: string;[\s\S]*tabId\?: string;[\s\S]*revealOnly\?: boolean/,
  );
  const previewHandler =
    appSource.match(/api\.onBrowserPreview\([\s\S]*?\n\s*\}\);/)?.[0] ?? "";
  assert.ok(previewHandler, "browser preview renderer handler exists");
  assert.match(
    previewHandler,
    /openWorkPanelTabForSession\(\s*event\.sessionId,[\s\S]*browserPluginTabForReveal/,
  );
  assert.doesNotMatch(
    appSource,
    /api\.onBrowserPreview\(\(\) => \{\s*useAppStore\.getState\(\)\.openWorkPanelTab/,
  );
  assert.match(appSource, /event\.revealOnly/);
  assert.match(appSource, /offBrowserPreview\(\);/);
});

test("plugin HTML open routes through the active session without Browser CDP", () => {
  assert.match(apiSource, /onBrowserOpenFile:[\s\S]*IPC\.event\.browserOpenFile/);
  const hostOpen = pluginServicesSource.match(/openInBrowser: async \(fullPath\) => \{[\s\S]*?\n    \},/)?.[0] ?? "";
  assert.ok(hostOpen, "host filesystem service dispatches Browser-open events");
  assert.match(hostOpen, /browserHost\.previewFile\(\)/);
  assert.match(hostOpen, /IPC\.event\.browserOpenFile, \{ path: fullPath \}/);
  const rendererHandler =
    appSource.match(/api\.onBrowserOpenFile\([\s\S]*?\n    \}\);/)?.[0] ?? "";
  assert.ok(rendererHandler, "renderer Browser-open event handler exists");
  assert.match(rendererHandler, /state\.activeSessionId/);
  assert.match(rendererHandler, /openWorkPanelTabForSession\([\s\S]*browserPluginTab\(path\)/);
  assert.match(protocolSource, /browserOpenFile: "pi-harbor\/browser\/event\/openFile"/);
  assert.match(pluginRuntimeSource, /openInBrowser: async \(pathFromRoot: string\) =>/);
  assert.match(pluginRuntimeSource, /api: "fs\.openInBrowser"/);
  assert.doesNotMatch(hostOpen, /browser\.cdp|invokeBrowser/);
});

test("agent runtime exposes BrowserPreview in every mode and prompts for it", () => {
  // The complete registry includes BrowserPreview even though the active
  // provider context may defer its schema until ToolSearch activates it.
  const builderStart = runtimeSource.indexOf("const tools =");
  const builderEnd = runtimeSource.indexOf(
    "const builtins = tools.map(exec)",
    builderStart,
  );
  assert.ok(builderStart >= 0 && builderEnd > builderStart);
  assert.match(runtimeSource.slice(builderStart, builderEnd), /"BrowserPreview"/);
  // `path` carries an alias alongside it (D273), so assert the entry and its
  // canonical argument rather than one exact line of source.
  assert.match(
    runtimeSource,
    /BrowserPreview: \{\s*path: pathParam\([^)]*\),\s*file_path: aliasParam\("path"\),\s*\}/,
  );
  // BrowserPreview tool description mentions live-reload behaviour.
  assert.match(runtimeSource, /live-reloads/);
});

test("Browser tool is builtin and served by main, not by the chrome plugin", () => {
  // ADR 0353 D1: the plugin keeps the chrome and stops registering an agent
  // tool, so every call passes the host-core permission gate.
  assert.doesNotMatch(browserPluginSource, /registerTool/);
  assert.doesNotMatch(browserPluginSource, /unregisterTool/);
  // The builtin declaration carries the same operating rules the plugin tool
  // used to state for the model.
  const browserDescription = runtimeSource.slice(
    runtimeSource.indexOf('case "Browser":'),
    runtimeSource.indexOf('case "BrowserPreview":'),
  );
  assert.match(browserDescription, /panel is hidden or another session is visible/);
  assert.match(browserDescription, /never take focus/);
  assert.match(browserDescription, /stays valid only until the next snapshot/);
  // Both declaration lists include it: Agent for every action, contract modes
  // for the read-only actions host-core admits.
  assert.match(runtimeSource, /"BrowserPreview",\n            "Browser",/);
  assert.match(runtimeSource, /"BrowserPreview", "Browser", "Bash"/);
  // Main serves it from the same BrowserHost the plugin chrome drives.
  assert.match(
    mainSource,
    /s\.setLocalTool\(\s*"Browser",\s*createBrowserTool\(/,
  );
});

test("Browser Plan-mode safety is host-owned and decided per action", () => {
  // ADR 0353 §9.2: the builtin tool is one tool with mixed risk, so the
  // runtime forwards the read-only action it is about to run and host-core
  // admits the call only then. Evaluate/cdp raise the card to high risk.
  const policy = runtimeSource.slice(
    runtimeSource.indexOf("private browserPermissionParams("),
    runtimeSource.indexOf("private isPlanSafePluginTool("),
  );
  assert.match(policy, /BROWSER_PLAN_SAFE_ACTIONS\.some/);
  assert.match(policy, /planSafeActions: \[action\]/);
  assert.match(policy, /action === "evaluate" \|\| action === "cdp" \? "high"/);
  // ADR 0353 §9.2: `manual` marks mutating actions as confirmation-class, and
  // host-core keeps the card even under Auto.
  assert.match(policy, /this\.browserApproval === "manual"/);
  assert.match(policy, /requiresConfirmation: true/);
  assert.match(
    runtimeSource,
    /\.\.\.\(toolName === "Browser"\s*\? this\.browserPermissionParams\(params\)/,
  );
});
