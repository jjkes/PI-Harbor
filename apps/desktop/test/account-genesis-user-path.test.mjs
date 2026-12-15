import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";
import { toAccountState } from "../electron/main/account/mapping.ts";

// The service keeps the device identity and the last email after clearing the session.
const signedOut = toAccountState({
  snapshot: {
    state: "signedOut", email: "second@example.test", deviceId: "k3m9x2pq7tvd", deviceLabel: "Desktop",
    platform: "darwin", secretProtection: "os", trust: null, disabledReason: null,
  },
  relay: { relayOrigin: "https://relay.example.test", displayName: null },
  reachable: null, secretProtection: "os",
});
const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");
const fixture = String.raw`
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { AccountSettingsPage } from "./src/components/settings/account/AccountSettingsPage";
import { accountClient } from "./src/features/account/account-client";

window.probe = async () => {
  await i18n.use(initReactI18next).init({ lng: "en", resources: {}, keySeparator: false });
  const container = document.getElementById("root");
  const view = createRoot(container);
  const setup = "local.completeGenesis";
  const generate = "recovery.createAction";
  const saved = "recovery.keySaved";
  const replace = "recovery.replaceAction";
  const button = key => [...container.querySelectorAll("button")].find(
    node => node.textContent.trim() === "settings.account." + key);
  const key = () => container.querySelector('[data-testid="recovery-key"]');
  const check = (ok, reason) => { if (!ok) throw new Error(reason); };
  const until = async (ready, reason) => {
    for (let i = 0; i < 90; i++) {
      if (ready()) return;
      await new Promise(requestAnimationFrame);
    }
    throw new Error(reason);
  };
  const click = label => {
    const node = button(label);
    check(node && !node.disabled, "missing or disabled: " + label);
    flushSync(() => node.click());
  };
  let state = {
    email: "first@example.test", trust: "genesisPending", relay: { configured: true },
    devices: [], pendingDevices: [], pairing: {}, recovery: { state: "unset" },
    sharing: { status: "off", enabled: false, ceiling: "ask", availableHosts: 0 },
    removals: [], undeliveredWithdrawals: [], alerts: [], vaultSync: {}, secretProtection: "os",
  };
  let notify;
  let replaceCalls = 0;
  const requests = [];
  Object.assign(accountClient, {
    subscribe(listener) { notify = listener; return () => { notify = null; }; },
    getState: async () => state,
    signOut: async () => { state = ${JSON.stringify(signedOut)}; return state; },
    recoveryCreate: async () => ({ recoveryKey: "fixture-only" }),
    recoveryReplace: async () => { replaceCalls++; return { recoveryKey: "replacement", effectiveAt: null }; },
    completeGenesis: async input => { requests.push(input); throw new Error("fixture failure"); },
  });
  const mount = async () => {
    flushSync(() => view.render(<AccountSettingsPage />));
    await until(() => button(generate) && notify, "account did not mount");
  };
  const submit = async expected => {
    const before = requests.length;
    click(setup);
    await until(() => requests.length > before && button(setup) && !button(setup).disabled, "setup did not settle");
    check(requests.length === before + 1 && JSON.stringify(requests.at(-1)) === JSON.stringify({ includeRecovery: expected }),
      "wrong setup request; expected includeRecovery=" + expected);
  };
  const create = async () => {
    click(generate);
    await until(() => key()?.textContent === "fixture-only", "missing one-time key");
  };
  await mount();
  await create();
  click(saved);
  check(!key(), "acknowledged key still shown");
  await submit(true);
  await submit(false);
  await create();
  check(button(setup).disabled, "unconfirmed key allowed setup");
  check(!container.textContent.includes("settings.account.recovery.effectiveNow"), "draft reported as active");
  click("cancel");
  check(!key(), "cancel retained key");
  await submit(false);
  await create();
  click(saved);
  state = { ...state, email: "second@example.test" };
  flushSync(() => notify(state));
  await submit(false);
  await create();
  click(saved);
  flushSync(() => view.render(null));
  await mount();
  await submit(false);
  state = { ...state, trust: "trusted" };
  flushSync(() => notify(state));
  check(!button(generate) && !button(setup), "trusted device still offers genesis actions");
  click(replace);
  await until(() => key()?.textContent === "replacement", "replacement did not render");
  check(replaceCalls === 1, "trusted device did not use replace");
  click("signOut");
  const confirm = [...document.querySelectorAll('[aria-labelledby="account-sign-out-title"] button')]
    .find(node => node.textContent.trim() === "settings.account.signOut");
  check(confirm && !confirm.disabled, "missing sign-out confirmation");
  flushSync(() => confirm.click());
  await until(() => !document.getElementById("account-sign-out-title"), "sign-out did not settle");
  check(button("signIn.submit") && !button("signOut"), "remembered email hid sign-in after sign-out");
  check(!container.textContent.includes("second@example.test") && !key(), "old account still visible");
  flushSync(() => notify(state));
  click("signIn.setupCodeToggle");
  check(container.querySelector('input[aria-label="settings.account.signIn.setupCode"]'), "missing setup code field");
  view.unmount();
  return "passed";
};`;

test("genesis uses an explicitly saved key and sign-out reopens setup despite a remembered email", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async () => {
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "account-genesis-"));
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
  console.log("GENESIS " + await win.webContents.executeJavaScript("window.probe()"));
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });`);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const result = spawnSync(resolveElectronBinary(root).electronBinary, [join(dir, "main.cjs")], {
      env, encoding: "utf8", timeout: 20000,
    });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    assert.match(result.stdout, /GENESIS passed/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
