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
const fixture = String.raw`
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { AccountSettingsPage } from "./src/components/settings/account/AccountSettingsPage";
import { api } from "./src/lib/api";

window.probe = async () => {
  await i18n.use(initReactI18next).init({ lng: "en", resources: {}, keySeparator: false });
  const container = document.getElementById("root");
  const view = createRoot(container);
  const key = name => "settings.account.controlCode." + name;
  const has = text => container.textContent.includes(text);
  const button = name => [...container.querySelectorAll("button")].find(node => node.textContent.trim() === key(name));
  const input = () => container.querySelector('input[aria-label="settings.account.controlCode.input"]');
  const check = (ok, reason) => { if (!ok) throw new Error(reason); };
  const until = async (ready, reason) => {
    for (let i = 0; i < 90; i++) {
      if (ready()) return;
      await new Promise(requestAnimationFrame);
    }
    throw new Error(reason);
  };
  const click = name => {
    const node = button(name);
    check(node && !node.disabled, "missing or disabled: " + name);
    flushSync(() => node.click());
  };
  const enter = value => {
    const node = input();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(node, value);
    flushSync(() => node.dispatchEvent(new Event("input", { bubbles: true })));
  };
  let state = {
    email: "first@example.test", trust: "pendingPairing", relay: { configured: true },
    devices: [], pendingDevices: [], pairing: {}, recovery: { state: "unset" },
    sharing: { status: "off", enabled: false, ceiling: "ask", availableHosts: 0 },
    removals: [], undeliveredWithdrawals: [], alerts: [], vaultSync: {}, secretProtection: "os",
  };
  let notify;
  let now = Date.parse("2026-10-01T12:00:00Z");
  Date.now = () => now;
  const issued = { code: "001234", expiresAt: new Date(now + 60000).toISOString() };
  let failCreate = true;
  const requests = [];
  Object.assign(api, {
    onAccountChanged(listener) { notify = listener; return () => { notify = null; }; },
    accountGetState: async () => state,
    accountCreateControlCode: async () => {
      if (failCreate) throw new Error("private diagnostic");
      return issued;
    },
    accountAuthorizeControlCode: async request => {
      requests.push(request);
      if (requests.length === 1) throw new Error("private diagnostic");
      return { ...state, authorizedControllerIds: ["authorized-only"] };
    },
  });
  const update = patch => {
    state = { ...state, ...patch };
    flushSync(() => notify(state));
  };
  const mount = async () => {
    flushSync(() => view.render(<AccountSettingsPage />));
    await until(() => notify && button("generate"), "account did not mount");
  };
  await mount();
  check(!input() && has("settings.account.pairing.joinLabel"), "pending device may only show a control code");
  click("generate");
  await until(() => has(key("failed")), "create failure missing");
  check(!has("private diagnostic"), "raw error exposed");
  failCreate = false;
  click("generate");
  await until(() => has(issued.code) && has(key("waiting")), "controller code missing");
  flushSync(() => view.render(null));
  await mount();
  check(!has(issued.code), "controller code persisted across remount");
  click("generate");
  await until(() => has(issued.code), "regeneration failed");
  now += 60000;
  window.dispatchEvent(new Event("focus"));
  await until(() => has(key("expired")) && !has(issued.code), "expired code still shown");
  update({ trust: "trusted" });
  check(input() && button("generate") && has(key("none")), "trusted desktop missing one direction");
  for (const invalid of ["12345", "12a456", "1234567"]) {
    enter(invalid);
    check(button("confirm").disabled, "invalid code accepted");
  }
  enter(issued.code);
  check(requests.length === 0, "typing granted access without confirmation");
  click("confirm");
  await until(() => has(key("failed")), "authorization failure missing");
  check(!has("private diagnostic"), "raw authorization error exposed");
  click("confirm");
  await until(() => has("authorized-only") && !input().value, "authorization snapshot not applied");
  check(requests.length === 2 && requests.every(request => JSON.stringify(request) === JSON.stringify({code: issued.code})), "wrong request shape");
  let release;
  api.accountAuthorizeControlCode = () => new Promise(resolve => { release = resolve; });
  enter("012345");
  click("confirm");
  check(input().disabled, "duplicate submit allowed");
  const old = { ...state, authorizedControllerIds: ["stale-grant"] };
  update({ email: "second@example.test" });
  release(old);
  await new Promise(requestAnimationFrame);
  check(has(state.email), "late reply replaced the account email");
  check(!has("stale-grant"), "previous account grant leaked");
  check(!input().value, "previous account input leaked");
  update({ trust: "recoveryReview" });
  check(!input() && !button("generate"), "review device gained access");
  view.unmount();
  return "passed";
};`;

test("account settings: controller shows six digits, only a trusted desktop can confirm a grant", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async () => {
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "account-control-"));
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
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false } });
  await win.loadFile(path.join(__dirname, "index.html"));
  console.log("CONTROL " + await win.webContents.executeJavaScript("window.probe()"));
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });`);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const result = spawnSync(resolveElectronBinary(root).electronBinary, [join(dir, "main.cjs")], {
      env, encoding: "utf8", timeout: 20000,
    });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    assert.match(result.stdout, /CONTROL passed/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
