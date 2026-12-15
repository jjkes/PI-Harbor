/**
 * Account & devices: real interactions on the hub page (design §2, §4, §5).
 *
 * The page keeps three subviews and one pairing entry; nothing is folded
 * behind an Advanced disclosure any more, so this file no longer asserts a
 * collapsed layout. It drives the real page in a sandboxed renderer against an
 * in-memory account client and checks what the user can do and what the
 * renderer actually sends: an invitation states its direction, a host enters a
 * leading-zero code, a controller answers and sees its own code, a pending
 * device keeps its next step, and a reset is its own operation.
 */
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
import { accountClient } from "./src/features/account/account-client";
import { applyAccountState } from "./src/features/account/useAccountState";

window.probe = async () => {
  await i18n.use(initReactI18next).init({ lng: "en", resources: {}, keySeparator: false });
  const view = createRoot(document.getElementById("root"));
  const key = name => "settings.account." + name;
  const check = (ok, reason) => { if (!ok) throw new Error(reason); };
  const until = async (ready, reason) => {
    for (let i = 0; i < 90; i++) {
      if (ready()) return;
      await new Promise(requestAnimationFrame);
    }
    throw new Error(reason);
  };
  const visible = node => !!node && node.checkVisibility();
  const button = title => [...document.querySelectorAll("button")]
    .find(node => node.textContent.trim() === title);
  const click = node => {
    check(visible(node), "missing or hidden: " + (node && node.textContent));
    flushSync(() => node.click());
  };
  const fill = (node, value) => {
    check(!!node, "missing field");
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    flushSync(() => {
      setter.call(node, value);
      node.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const deadline = () => new Date(Date.now() + 300000).toISOString();

  const base = {
    email: "trusted@example.test",
    trust: "trusted",
    relay: { configured: true, origin: "https://relay.example" },
    self: { deviceId: "local", platform: "darwin", label: "Work Mac", fingerprint: "local-fp", isHost: true },
    devices: [{
      deviceId: "phone", platform: "android", label: "Pixel 9", fingerprint: "phone-fp",
      isSelf: false, online: true, sharing: false, vaultAccess: false, via: "pairing",
      joinedAt: "2026-01-01T00:00:00.000Z",
    }],
    pendingDevices: [],
    pairing: {},
    recovery: { state: "unset" },
    sharing: {
      status: "off", enabled: false, ceiling: "ask", localApprovalOnly: true,
      availableHosts: 0, inboundQueued: 0, inboundRunning: 0,
    },
    removals: [], undeliveredWithdrawals: [], alerts: [], secretProtection: "os",
    vaultSync: {
      enabled: false, backend: "account", conflicts: 0, rollback: false,
      fork: false, rotationPending: false, authRequired: false,
    },
  };

  let state = base;
  let requests = [];
  const calls = [];
  Object.assign(accountClient, {
    getState: async () => state,
    subscribe: () => () => {},
    accountCapabilities: async () => ({ directedPairing: true, passwordReset: true }),
    listDirectedRequests: async () => requests,
    startDirectedPairing: async input => {
      calls.push(["start", input]);
      const request = {
        id: "req-1", hostDeviceId: "local", controllerDeviceId: input.peerDeviceId,
        initiator: input.role, phase: "waiting", expiresAt: deadline(),
      };
      requests = [request];
      return { request };
    },
    respondDirectedPairing: async input => {
      calls.push(["respond", input]);
      const request = { ...requests[0], phase: input.action === "accept" ? "ready" : "declined" };
      requests = [request];
      return { request, code: input.action === "accept" ? "012345" : undefined };
    },
    authorizeDirectedPairing: async input => {
      calls.push(["authorize", input]);
      requests = [{ ...requests[0], phase: "granted" }];
    },
    resetPassword: async input => { calls.push(["reset", input]); },
    revokeController: async id => { calls.push(["revoke", id]); },
  });

  flushSync(() => view.render(<AccountSettingsPage />));
  await until(() => document.querySelector('[role=tablist]'), "hub tabs did not mount");

  // Devices is the default subview; the other panels stay mounted but hidden.
  const tabs = [...document.querySelectorAll('[role=tab]')];
  check(tabs.length === 3, "expected three subviews, got " + tabs.length);
  check(tabs[0].getAttribute("aria-selected") === "true", "devices is not the default subview");
  check(visible(document.getElementById("account-hub-panel-devices")), "devices panel hidden");
  check(!visible(document.getElementById("account-hub-panel-sharing")), "sharing panel visible by default");
  check(!visible(document.getElementById("account-hub-panel-security")), "security panel visible by default");

  // Pair device opens a picker and states the direction; opening it sends nothing.
  click(button(key("hub.pairDevice")));
  await until(() => document.querySelector('[role=dialog]'), "pair picker missing");
  check(calls.length === 0, "opening the picker already started a request");
  const dialog = document.querySelector('[role=dialog]');
  check(
    dialog.textContent.includes(key("hub.directionAllow")),
    "the picker did not spell out the direction",
  );
  click([...dialog.querySelectorAll("button")].find(node => node.textContent.trim() === key("hub.invite")));
  await until(() => calls.some(call => call[0] === "start"), "invite did not start a request");
  check(
    JSON.stringify(calls[0][1]) === JSON.stringify({ peerDeviceId: "phone", role: "host" }),
    "wrong start payload: " + JSON.stringify(calls[0][1]),
  );

  // A host that received a code enters it; the leading zero has to survive.
  requests = [{
    id: "req-2", hostDeviceId: "local", controllerDeviceId: "phone",
    initiator: "controller", phase: "ready", expiresAt: deadline(),
  }];
  click(button(key("hub.refresh")));
  await until(() => document.querySelector("input.account-hub-code"), "host code field missing");
  fill(document.querySelector("input.account-hub-code"), "012345");
  click(button(key("hub.requests.authorize")));
  await until(() => calls.some(call => call[0] === "authorize"), "authorize was not called");
  const authorized = calls.find(call => call[0] === "authorize")[1];
  check(
    authorized.id === "req-2" && authorized.code === "012345",
    "request id or leading zero lost: " + JSON.stringify(authorized),
  );

  // This machine as the controller answers an invitation and sees its own code.
  state = {
    ...base,
    self: { ...base.self, isHost: false },
    devices: [{
      ...base.devices[0], deviceId: "host", platform: "win32", label: "Home PC", isHost: true,
    }],
  };
  requests = [{
    id: "req-3", hostDeviceId: "host", controllerDeviceId: "local",
    initiator: "host", phase: "waiting", expiresAt: deadline(),
  }];
  flushSync(() => applyAccountState(state));
  click(button(key("hub.refresh")));
  await until(() => button(key("hub.requests.accept")), "accept action missing");
  click(button(key("hub.requests.accept")));
  await until(() => calls.some(call => call[0] === "respond"), "respond was not called");
  check(
    JSON.stringify(calls.find(call => call[0] === "respond")[1]) ===
      JSON.stringify({ id: "req-3", action: "accept" }),
    "wrong respond payload",
  );
  await until(() => document.querySelector('[data-testid="directed-code"]'), "controller code not shown");
  check(
    document.querySelector('[data-testid="directed-code"]').textContent.trim() === "012345",
    "the controller lost the leading zero",
  );

  // The service redeems it: one refresh into confirming drops the code at once
  // and leaves nothing to answer, and nothing to enter a second time.
  requests = [{ ...requests[0], phase: "confirming" }];
  const answeredBefore = calls.length;
  click(button(key("hub.refresh")));
  await until(
    () => !document.querySelector('[data-testid="directed-code"]'),
    "the redeemed code is still shown",
  );
  check(!button(key("hub.requests.accept")), "a redeemed request can still be accepted");
  check(!button(key("hub.requests.decline")), "a redeemed request can still be declined");
  check(!button(key("hub.requests.cancel")), "a redeemed request can still be canceled");
  check(!document.querySelector("input.account-hub-code"), "a redeemed request can still be entered");
  check(!button(key("hub.requests.authorize")), "a redeemed request can still be authorized");
  check(calls.length === answeredBefore, "a redeemed request still called the service");

  // The Host that enters a code cannot enter the same one twice either.
  state = { ...base };
  flushSync(() => applyAccountState(state));
  requests = [{
    id: "req-4", hostDeviceId: "local", controllerDeviceId: "phone",
    initiator: "controller", phase: "ready", expiresAt: deadline(),
  }];
  click(button(key("hub.refresh")));
  await until(() => document.querySelector("input.account-hub-code"), "host code field missing for req-4");
  requests = [{ ...requests[0], phase: "confirming" }];
  const enteredBefore = calls.length;
  click(button(key("hub.refresh")));
  await until(() => !document.querySelector("input.account-hub-code"), "a redeemed code can still be entered");
  check(!button(key("hub.requests.authorize")), "a redeemed code can still be authorized");
  check(calls.length === enteredBefore, "a redeemed row still called the service");

  // A device waiting to pair keeps its next step in the open, with no Advanced fold.
  state = { ...base, trust: "pendingPairing" };
  flushSync(() => applyAccountState(state));
  check(visible(button(key("controlCode.generate"))), "pending device lost its control code");
  check(
    visible(document.querySelector('input[aria-label="' + key("pairing.joinLabel") + '"]')),
    "pending device lost the pairing join field",
  );
  check(
    ![...document.querySelectorAll("summary")].some(node => node.textContent.trim() === key("advanced.title")),
    "the account Advanced disclosure is still present",
  );

  // Signed out: sign-in plus an explicit recover-account entry.
  state = { ...base, email: null, trust: "signedOut", self: null, devices: [] };
  flushSync(() => applyAccountState(state));
  await until(() => document.querySelector('input[aria-label="' + key("signIn.email") + '"]'), "sign-in form missing");
  click(button(key("hub.resetPassword.action")));
  await until(
    () => document.querySelector('[aria-labelledby="account-password-reset-title"]'),
    "reset dialog missing",
  );
  const reset = document.querySelector('[aria-labelledby="account-password-reset-title"]');
  const fields = [...reset.querySelectorAll("input")];
  check(fields.length >= 4, "reset form fields missing: " + fields.length);
  const field = (label, index) => reset.querySelector('input[aria-label="' + label + '"]') || fields[index];
  fill(field(key("signIn.email"), 0), "user@example.test");
  fill(field(key("hub.reset.code"), 1), "ABCD-1234");
  fill(field(key("hub.reset.newPassword"), 2), "new-password-1");
  fill(field(key("hub.reset.confirm"), 3), "new-password-1");
  click([...reset.querySelectorAll("button")].find(node => node.textContent.trim() === key("hub.resetPassword.action")));
  await until(() => calls.some(call => call[0] === "reset"), "reset was not called");
  check(
    JSON.stringify(calls.find(call => call[0] === "reset")[1]) ===
      JSON.stringify({ email: "user@example.test", resetCode: "ABCD-1234", newPassword: "new-password-1" }),
    "wrong reset payload: " + JSON.stringify(calls.find(call => call[0] === "reset")[1]),
  );

  view.unmount();
  return "passed";
};`;

test(
  "account hub navigates subviews, pairs from either end, and resets a password explicitly",
  {
    skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
  },
  async () => {
    const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "account-hub-"));
    try {
      await build({
        stdin: { contents: fixture, resolveDir: join(root, "apps/desktop"), loader: "tsx" },
        outfile: join(dir, "renderer.js"),
        bundle: true,
        platform: "browser",
        jsx: "automatic",
        define: { "process.env.NODE_ENV": '"production"' },
        alias: {
          "@pi-harbor/i18n": join(root, "packages/i18n/src"),
          "@pi-harbor/shared": join(root, "packages/shared/src"),
        },
      });
      await writeFile(
        join(dir, "index.html"),
        `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'self'; connect-src 'none'"><div id="root"></div><script src="renderer.js"></script>`,
      );
      await writeFile(
        join(dir, "main.cjs"),
        `
const { app, BrowserWindow } = require("electron");
app.setPath("userData", require("node:path").join(__dirname, "profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false } });
  await win.loadFile(require("node:path").join(__dirname, "index.html"));
  console.log("HUB " + await win.webContents.executeJavaScript("window.probe()"));
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });`,
      );
      const env = { ...process.env };
      delete env.ELECTRON_RUN_AS_NODE;
      const result = spawnSync(resolveElectronBinary(root).electronBinary, [join(dir, "main.cjs")], {
        env,
        encoding: "utf8",
        timeout: 30000,
      });
      assert.equal(result.status, 0, result.error?.message ?? result.stderr);
      assert.match(result.stdout, /HUB passed/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
