import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

// A sandboxed, offline renderer with the real account page and an in-memory IPC boundary.
const fixture = String.raw`
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { AccountSettingsPage } from "./src/components/settings/account/AccountSettingsPage";
import { api } from "./src/lib/api";

window.probe = async () => {
  await i18n.use(initReactI18next).init({ lng: "en", resources: {}, keySeparator: false });
  const view = createRoot(document.getElementById("root"));
  const key = name => "settings.account.sharing." + name;
  const ceiling = () => document.querySelector('button[aria-label="' + key("ceiling") + '"]');
  const local = () => [...document.querySelectorAll('input[type=checkbox]')].find(node =>
    node.labels[0]?.textContent === key("localApprovalOnly"));
  const dialog = () => document.querySelector('[role=dialog]');
  const check = (ok, reason) => { if (!ok) throw new Error(reason); };
  const until = async (ready, reason) => {
    for (let i = 0; i < 90; i++) {
      if (ready()) return;
      await new Promise(requestAnimationFrame);
    }
    throw new Error(reason);
  };
  const click = node => {
    check(node && !node.disabled, "missing or disabled control");
    flushSync(() => node.click());
  };
  const press = label => click([...dialog().querySelectorAll("button")].find(node => node.textContent === label));
  const choose = name => {
    click(ceiling());
    click([...document.querySelectorAll('[role=option]')].find(node => node.textContent === key(name)));
  };
  let state = {
    email: "test@example.test", trust: "trusted", relay: { configured: true },
    self: { deviceId: "local", platform: "darwin", label: "Desktop", fingerprint: "local" },
    devices: [], pendingDevices: [], pairing: {}, recovery: { state: "unset" },
    sharing: { status: "online", enabled: true, ceiling: "ask", localApprovalOnly: true },
    removals: [], undeliveredWithdrawals: [], alerts: [], vaultSync: {}, secretProtection: "os",
  };
  let notify;
  const requests = [];
  Object.assign(api, {
    onAccountChanged(listener) { notify = listener; return () => { notify = null; }; },
    accountGetState: async () => state,
    accountSetSharingPolicy: async patch => {
      requests.push(patch);
      state = { ...state, sharing: { ...state.sharing, ...patch } };
      return state;
    },
  });
  const push = patch => {
    state = { ...state, ...patch };
    flushSync(() => notify(state));
  };
  flushSync(() => view.render(<AccountSettingsPage />));
  await until(() => notify && ceiling(), "missing sharing settings");
  check(ceiling().textContent === key("ceilingAsk") && local().checked, "unsafe defaults");
  choose("ceilingAcceptEdits");
  check(dialog() && !requests.length, "ceiling relaxed without consent");
  press("settings.account.cancel");
  check(!requests.length && ceiling().textContent === key("ceilingAsk"), "cancel persisted");
  choose("ceilingAcceptEdits");
  press(key("policyConfirmAction"));
  await until(() => !dialog() && ceiling().textContent === key("ceilingAcceptEdits"), "snapshot not applied");
  choose("ceilingAuto");
  check(dialog() && requests.length === 1, "second increase skipped consent");
  press(key("policyConfirmAction"));
  await until(() => !dialog() && ceiling().textContent === key("ceilingAuto"), "auto not applied");
  choose("ceilingAsk");
  await until(() => ceiling().textContent === key("ceilingAsk"), "tightening blocked");
  click(local());
  check(dialog() && local().checked && requests.length === 3, "local requirement dropped without consent");
  press(key("policyConfirmAction"));
  await until(() => !dialog() && !local().checked, "approval policy not applied");
  click(local());
  await until(() => local().checked, "could not restore local requirement");
  check(JSON.stringify(requests) === JSON.stringify([
    { ceiling: "accept-edits" }, { ceiling: "auto" }, { ceiling: "ask" },
    { localApprovalOnly: false }, { localApprovalOnly: true },
  ]), "incorrect IPC patch");
  choose("ceilingAuto");
  push({ trust: "recoveryReview" });
  check(!dialog() && ceiling().disabled && local().disabled, "lost trust retained consent");
  push({ trust: "trusted", self: { ...state.self, platform: "android" } });
  check(ceiling().disabled && local().disabled, "mobile policy editing enabled");
  push({ self: { ...state.self, platform: "linux" }, sharing: { ...state.sharing, enabled: false } });
  check(ceiling().disabled && local().disabled, "sharing off yet policy editable");
  push({ sharing: { ...state.sharing, enabled: true } });
  api.accountSetSharingPolicy = async () => { throw { code: "PRIVATE_DIAGNOSTIC" }; };
  click(local());
  press(key("policyConfirmAction"));
  await until(() => document.querySelector('[role=alert]'), "failure missing");
  check(local().checked && !document.body.textContent.includes("PRIVATE_DIAGNOSTIC"), "unsafe failure");
  if (dialog()) press("settings.account.cancel");
  let release;
  api.accountSetSharingPolicy = () => new Promise(resolve => { release = resolve; });
  choose("ceilingAuto");
  press(key("policyConfirmAction"));
  check(ceiling().disabled && local().disabled, "duplicate write allowed");
  const stale = { ...state, sharing: { ...state.sharing, ceiling: "auto" } };
  push({ email: "new@example.test" });
  release(stale);
  await new Promise(requestAnimationFrame);
  check(!dialog() && document.body.textContent.includes(state.email) && local().checked &&
    ceiling().textContent === key("ceilingAsk"), "stale response overwrote account");
  view.unmount();
  return "passed";
};`;

test("sharing policy requires fresh local consent for each relaxation and applies only the IPC result", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async () => {
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "sharing-policy-"));
  try {
    await build({
      stdin: { contents: fixture, resolveDir: join(root, "apps/desktop"), loader: "tsx" },
      outfile: join(dir, "renderer.js"), bundle: true, platform: "browser", jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"' },
      alias: {
        "@pi-harbor/i18n": join(root, "packages/i18n/src"),
        "@pi-harbor/shared": join(root, "packages/shared/src"),
      },
    });
    await writeFile(join(dir, "index.html"), `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'self'; connect-src 'none'"><div id="root"></div><script src="renderer.js"></script>`);
    await writeFile(join(dir, "main.cjs"), `
const { app, BrowserWindow } = require("electron");
app.setPath("userData", require("node:path").join(__dirname, "profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false } });
  await win.loadFile(require("node:path").join(__dirname, "index.html"));
  console.log("POLICY " + await win.webContents.executeJavaScript("window.probe()"));
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });`);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const result = spawnSync(resolveElectronBinary(root).electronBinary, [join(dir, "main.cjs")], {
      env, encoding: "utf8", timeout: 20000,
    });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    assert.match(result.stdout, /POLICY passed/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
