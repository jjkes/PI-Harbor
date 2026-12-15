/**
 * Directed pairing and the account hub, renderer rules (design §2, §5).
 *
 * Pure view-model rules plus the settings-search mapping that decides which
 * subview a search result opens. The pure rules need no browser; the last
 * test renders the real page in Electron and drives the invite and the Host
 * confirmation from the UI.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire, register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const viewModel = await import("../src/features/account/account-view-model.ts");
const settingsSearch = await import("../src/lib/settings-search.ts");

const HOST = "host-device";
const CONTROLLER = "controller-device";

function request(overrides = {}) {
  return {
    id: "req",
    hostDeviceId: HOST,
    controllerDeviceId: CONTROLLER,
    initiator: "host",
    phase: "waiting",
    expiresAt: "2026-12-15T10:00:00.000Z",
    ...overrides,
  };
}

function state(overrides = {}) {
  return {
    relay: { configured: true, origin: "https://example.invalid", displayName: null, reachable: true },
    email: "user@example.test",
    trust: "trusted",
    secretProtection: "os",
    self: { deviceId: HOST, platform: "darwin", label: "Work Mac", fingerprint: "fp-self", isHost: true },
    devices: [],
    pendingDevices: [],
    pairing: {},
    sharing: {
      enabled: false,
      status: "off",
      ceiling: "ask",
      localApprovalOnly: true,
      availableHosts: 0,
      inboundQueued: 0,
      inboundRunning: 0,
    },
    removals: [],
    undeliveredWithdrawals: [],
    recovery: { state: "unset" },
    vaultSync: {
      enabled: false,
      backend: null,
      conflicts: 0,
      rollback: false,
      fork: false,
      rotationPending: false,
      authRequired: false,
    },
    alerts: [],
    ...overrides,
  };
}

function device(overrides = {}) {
  return {
    deviceId: "peer",
    platform: "android",
    label: "Pixel 9",
    fingerprint: "fp-peer",
    isSelf: false,
    online: true,
    sharing: false,
    vaultAccess: false,
    via: "pairing",
    joinedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

/* ------------------------------------------------------------- requests --- */

test("only a request whose next step is ours counts as actionable", () => {
  // The host waits for the peer to answer: not actionable.
  assert.equal(viewModel.directedNeedsLocalAction(request(), HOST), false);
  // The controller has to answer the invitation.
  assert.equal(viewModel.directedNeedsLocalAction(request(), CONTROLLER), true);
  // A code ready for the host to enter.
  assert.equal(viewModel.directedNeedsLocalAction(request({ phase: "ready" }), HOST), true);
  assert.equal(viewModel.directedNeedsLocalAction(request({ phase: "ready" }), CONTROLLER), false);
  // Terminal phases never need anything, from either end.
  for (const phase of ["granted", "declined", "canceled", "expired", "failed"]) {
    assert.equal(viewModel.directedNeedsLocalAction(request({ phase }), HOST), false, phase);
    assert.equal(viewModel.directedNeedsLocalAction(request({ phase }), CONTROLLER), false, phase);
  }
  // A device that is not a party never sees the request as its own.
  assert.equal(viewModel.directedNeedsLocalAction(request(), "someone-else"), false);
});

test("the footer count is actionable requests, not devices", () => {
  const requests = [
    request({ id: "a", phase: "waiting" }),
    request({ id: "b", phase: "ready" }),
    request({ id: "c", phase: "granted" }),
  ];
  assert.equal(viewModel.countActionableDirectedRequests(requests, HOST), 1);
  assert.equal(viewModel.countActionableDirectedRequests(requests, CONTROLLER), 1);
  assert.equal(viewModel.countActionableDirectedRequests([], HOST), 0);
});

test("a live request with one peer replaces the start action for that pair", () => {
  const requests = [request({ id: "live", phase: "waiting" }), request({ id: "old", phase: "declined" })];
  assert.equal(viewModel.liveDirectedRequest(requests, HOST, CONTROLLER)?.id, "live");
  assert.equal(viewModel.liveDirectedRequest(requests, HOST, "another-peer"), null);
  assert.equal(viewModel.liveDirectedRequest([request({ phase: "expired" })], HOST, CONTROLLER), null);
});

test("only a waiting or ready request can be answered, and never after it is redeemed", () => {
  const live = Date.parse("2026-12-15T09:59:00.000Z");
  // The invited controller of a Host invitation accepts and may decline it.
  assert.deepEqual(
    viewModel.directedAvailableActions(request({ phase: "waiting" }), CONTROLLER, live),
    ["accept", "decline"],
  );
  // The Host that invited can only withdraw its own request, never decline it.
  assert.deepEqual(
    viewModel.directedAvailableActions(request({ phase: "waiting" }), HOST, live),
    ["cancel"],
  );
  // A controller that asked first holds the code; the Host it asked may refuse.
  const asked = request({ phase: "ready", initiator: "controller" });
  assert.deepEqual(viewModel.directedAvailableActions(asked, HOST, live), ["decline"]);
  assert.deepEqual(viewModel.directedAvailableActions(asked, CONTROLLER, live), ["cancel"]);
  assert.equal(viewModel.directedCanRedeem(asked, HOST, live), true);
  assert.equal(viewModel.directedCanRedeem(asked, CONTROLLER, live), false);
  assert.equal(viewModel.directedCanShowCode(asked, CONTROLLER, live), true);
  assert.equal(viewModel.directedCanShowCode(asked, HOST, live), false);
  // A redeemed request and every terminal one offer nothing to either side.
  for (const phase of ["confirming", "granted", "declined", "canceled", "expired", "failed"]) {
    for (const self of [HOST, CONTROLLER]) {
      assert.deepEqual(viewModel.directedAvailableActions(request({ phase }), self, live), [], phase);
      assert.equal(viewModel.directedCanRedeem(request({ phase }), self, live), false, phase);
      assert.equal(viewModel.directedCanShowCode(request({ phase }), self, live), false, phase);
    }
  }
  // A device that is not a party, and a deadline that already passed, offer nothing.
  assert.deepEqual(viewModel.directedAvailableActions(request(), "someone-else", live), []);
  const stale = Date.parse("2026-12-15T10:00:01.000Z");
  assert.deepEqual(viewModel.directedAvailableActions(request({ phase: "waiting" }), CONTROLLER, stale), []);
  assert.equal(viewModel.directedCanRedeem(request({ phase: "ready" }), HOST, stale), false);
  // A stale request is not counted as work either.
  assert.equal(viewModel.directedNeedsLocalAction(request({ phase: "ready" }), HOST, stale), false);
  assert.equal(viewModel.countActionableDirectedRequests([request({ phase: "ready" })], HOST, stale), 0);
  assert.equal(viewModel.countActionableDirectedRequests([request({ phase: "ready" })], HOST, live), 1);
});

test("the directed rows take their answers from the view-model and drop stale codes", () => {
  // The row asks the view-model which answers exist; it never decides from the
  // phase alone, and a code never outlives the request it belongs to.
  const at = Date.parse("2026-12-15T09:59:00.000Z");
  const invited = request({ id: "req-3", phase: "waiting" });
  assert.deepEqual(viewModel.directedAvailableActions(invited, CONTROLLER, at), ["accept", "decline"]);
  assert.equal(viewModel.directedCanShowCode(invited, CONTROLLER, at), false);
  // The service answered: this controller holds the code and may still refuse.
  const answered = { ...invited, phase: "ready" };
  assert.equal(viewModel.directedCanShowCode(answered, CONTROLLER, at), true);
  assert.deepEqual(viewModel.directedAvailableActions(answered, CONTROLLER, at), ["decline"]);
  assert.equal(viewModel.directedCanRedeem(answered, CONTROLLER, at), false);
  // The Host redeemed it: the code, every answer and the entry drop at once.
  const confirming = { ...answered, phase: "confirming" };
  assert.equal(viewModel.directedCanShowCode(confirming, CONTROLLER, at), false);
  assert.deepEqual(viewModel.directedAvailableActions(confirming, CONTROLLER, at), []);
  assert.equal(viewModel.directedCanRedeem(confirming, CONTROLLER, at), false);
  // The Host that entered the code can never enter the same one twice.
  const asked = request({ id: "req-2", initiator: "controller", phase: "ready" });
  assert.equal(viewModel.directedCanRedeem(asked, HOST, at), true);
  assert.equal(viewModel.directedCanRedeem({ ...asked, phase: "confirming" }, HOST, at), false);
  // A stale row offers nothing either: the code and the half-typed entry are
  // dropped, not merely hidden.
  const stale = Date.parse("2026-12-15T10:00:01.000Z");
  assert.equal(viewModel.directedCanShowCode(answered, CONTROLLER, stale), false);
  assert.equal(viewModel.directedCanRedeem(asked, HOST, stale), false);
  assert.deepEqual(viewModel.directedAvailableActions(answered, CONTROLLER, stale), []);
});

test("a directed code keeps its leading zeros and takes digits only", () => {
  assert.equal(viewModel.normalizeDirectedCode("012345"), "012345");
  assert.equal(viewModel.normalizeDirectedCode("01 23-45"), "012345");
  assert.equal(viewModel.normalizeDirectedCode("0123456789"), "012345");
  assert.equal(viewModel.normalizeDirectedCode("abc"), "");
  assert.equal(viewModel.isCompleteDirectedCode("012345"), true);
  assert.equal(viewModel.isCompleteDirectedCode("01234"), false);
});

/* ----------------------------------------------------------- candidates --- */

test("only a trusted host may invite, and the direction follows the peer role", () => {
  const trustedHost = state({
    devices: [
      device({ deviceId: "phone", isHost: false }),
      device({ deviceId: "other-host", platform: "win32", label: "Home PC", isHost: true }),
    ],
    pendingDevices: [],
  });
  const candidates = viewModel.directedCandidates(trustedHost, []);
  const byId = Object.fromEntries(candidates.map((entry) => [entry.deviceId, entry.localRole]));
  assert.deepEqual(byId, { phone: "host", "other-host": "controller" });
  // Self is never offered.
  assert.equal(candidates.some((entry) => entry.deviceId === HOST), false);

  // Two computers that both run a Host pair either way: one candidate per
  // direction, and each one only matches a live request in its own direction.
  const bothHosts = state({
    devices: [device({ deviceId: "other-host", platform: "win32", label: "Home PC", isHost: true })],
  });
  assert.deepEqual(
    viewModel.directedCandidates(bothHosts, []).map((entry) => entry.localRole),
    ["host", "controller"],
  );
  const invited = request({ id: "invited", hostDeviceId: HOST, controllerDeviceId: "other-host" });
  const asked = request({ id: "asked", hostDeviceId: "other-host", controllerDeviceId: HOST });
  const matched = viewModel.directedCandidates(bothHosts, [invited, asked]);
  assert.equal(matched.find((entry) => entry.localRole === "host")?.live?.id, "invited");
  assert.equal(matched.find((entry) => entry.localRole === "controller")?.live?.id, "asked");

  // A pending controller can name an eligible host but cannot invite.
  const pending = state({
    trust: "pendingPairing",
    self: { ...trustedHost.self, isHost: false },
    devices: [device({ deviceId: "other-host", platform: "win32", label: "Home PC", isHost: true })],
  });
  assert.deepEqual(
    viewModel.directedCandidates(pending, []).map((entry) => [entry.deviceId, entry.localRole]),
    [["other-host", "controller"]],
  );

  // A pending device is not on the chain yet, so a trusted Host may invite it
  // as a controller — and it is never asked to host anything.
  const pendingRows = [
    {
      deviceId: "pending-phone",
      label: "Pixel 9",
      platform: "android",
      fingerprint: "fp-pending",
      seenAt: "2026-12-01T00:00:00.000Z",
    },
  ];
  const withPending = state({ devices: [], pendingDevices: pendingRows });
  assert.deepEqual(
    viewModel.directedCandidates(withPending, []).map((entry) => [entry.deviceId, entry.localRole]),
    [["pending-phone", "host"]],
  );
  // A live request with that pending peer replaces the start action.
  const pendingInvited = request({
    id: "pending-invite",
    hostDeviceId: HOST,
    controllerDeviceId: "pending-phone",
  });
  assert.equal(
    viewModel.directedCandidates(withPending, [pendingInvited])[0]?.live?.id,
    "pending-invite",
  );

  // A machine that is not a trusted Host may not invite a pending device.
  for (const self of [
    { ...trustedHost.self, isHost: false },
    { ...trustedHost.self, isHost: undefined },
  ]) {
    assert.deepEqual(
      viewModel.directedCandidates(state({ self, pendingDevices: pendingRows }), []),
      [],
      JSON.stringify(self),
    );
  }
  assert.deepEqual(
    viewModel.directedCandidates({ ...withPending, trust: "pendingPairing" }, []),
    [],
  );

  // A joined device that is not a Host can only be invited; a row whose role
  // the mapping did not report is never treated as a Host either.
  for (const isHost of [false, undefined]) {
    const joined = state({ devices: [device({ deviceId: "phone", isHost })] });
    assert.deepEqual(
      viewModel.directedCandidates(joined, []).map((entry) => [entry.deviceId, entry.localRole]),
      [["phone", "host"]],
      String(isHost),
    );
  }

  // A pending row that is already on the chain is not offered twice.
  const both = state({
    devices: [device({ deviceId: "pending-phone", platform: "android", label: "Pixel 9" })],
    pendingDevices: pendingRows,
  });
  assert.deepEqual(
    viewModel.directedCandidates(both, []).map((entry) => [entry.deviceId, entry.localRole]),
    [["pending-phone", "host"]],
  );
});

test("the row direction follows who started the request, not only the local role", () => {
  const asked = request({ initiator: "controller", hostDeviceId: HOST, controllerDeviceId: CONTROLLER });
  const invited = request({ initiator: "host", hostDeviceId: HOST, controllerDeviceId: CONTROLLER });
  // This computer is the Host: being asked for access is not an invitation.
  assert.equal(viewModel.directedDirectionKey(asked, HOST), "settings.account.hub.requests.directionController");
  assert.equal(viewModel.directedDirectionKey(invited, HOST), "settings.account.hub.requests.directionHost");
  // This computer is the controller: what it started vs what the peer started.
  const sent = request({ initiator: "controller", hostDeviceId: "other-host", controllerDeviceId: HOST });
  const received = request({ initiator: "host", hostDeviceId: "other-host", controllerDeviceId: HOST });
  assert.equal(viewModel.directedDirectionKey(sent, HOST), "settings.account.hub.requests.directionLocalRequest");
  assert.equal(viewModel.directedDirectionKey(received, HOST), "settings.account.hub.requests.directionPeerInvite");
});

test("the sidebar menu only navigates, and recovery lands on the recovery option", () => {
  const text = readFileSync(
    new URL("../src/components/settings/account/SidebarAccountMenu.tsx", import.meta.url),
    "utf8",
  );
  // The five relative imports resolve from components/settings/account.
  assert.match(text, /import \{ IconUser \} from "\.\.\/\.\.\/icons";/);
  assert.match(text, /from "\.\.\/\.\.\/\.\.\/stores\/app-store";/);
  assert.match(text, /from "\.\.\/\.\.\/\.\.\/features\/account\/account-view-model";/);
  assert.match(text, /from "\.\.\/\.\.\/\.\.\/features\/account\/useAccountState";/);
  assert.match(text, /from "\.\.\/\.\.\/\.\.\/features\/account\/useDirectedRequests";/);
  // Recovery selects the recovery row itself; the settings page owns the focus.
  assert.equal(
    settingsSearch.accountSubviewForRowKey("settings.account.hub.resetPassword.title"),
    "security",
  );
  assert.match(text, /const RECOVERY_ANCHOR = "settings\.account\.hub\.resetPassword\.title";/);
  assert.match(text, /entry\.id === "recover"\s*\?\s*RECOVERY_ANCHOR/);
  // Sign-in, pairing, sharing and security select the destination they name.
  assert.match(text, /accountHubTabKey\(entry\.subview\)/);
  assert.match(text, /setSettingsTab\("account"\)/);
  assert.match(text, /setPage\("settings"\)/);
  // No entry starts a pairing, mints a code or toggles sharing.
  assert.equal(/startDirectedPairing|pairingCreate|setSharing\(|accountSetSharing/.test(text), false);
  // Sign-out is the only entry that acts, and it still asks first.
  assert.match(text, /if \(entry\.id === "signOut"\) \{\s*setSignOutOpen\(true\);/);
});

test("the pair entry carries the pairing anchor and recovery keeps its own", () => {
  const menu = readFileSync(
    new URL("../src/components/settings/account/SidebarAccountMenu.tsx", import.meta.url),
    "utf8",
  );
  const page = readFileSync(
    new URL("../src/components/settings/account/AccountSettingsPage.tsx", import.meta.url),
    "utf8",
  );

  // The pair entry no longer falls through to the devices tab key: it carries
  // the anchor the page consumes to open the selector.
  assert.match(menu, /const PAIR_DEVICE_ANCHOR = "settings\.account\.hub\.pairDevice";/);
  assert.match(menu, /entry\.id === "pairDevice"\s*\?\s*PAIR_DEVICE_ANCHOR/);
  assert.match(page, /const PAIR_DEVICE_ANCHOR = "settings\.account\.hub\.pairDevice";/);
  assert.match(page, /const pairRequested = anchor === PAIR_DEVICE_ANCHOR;/);
  // Landing on it opens the selector and nothing else: no request, no code.
  assert.match(page, /setSubview\("devices"\);\s*setPairOpen\(true\);/);
  assert.equal(/startDirectedPairing|authorizeDirectedPairing/.test(menu), false);

  // Recovery from a signed-out menu still lands on the recovery row itself.
  assert.match(menu, /entry\.id === "recover"\s*\?\s*RECOVERY_ANCHOR/);
  assert.match(page, /const target = t\(anchor\)\.trim\(\);/);
  assert.match(page, /\.settings-row-title/);
  // The other entries keep navigating to the destination they name.
  assert.match(menu, /accountHubTabKey\(entry\.subview\)/);
});

/* ----------------------------------------------------------- footer menu --- */

test("the menu navigates and promotes the next safe action", () => {
  const signedOut = viewModel.accountMenuModel(state({ email: null, trust: "signedOut" }), []);
  assert.deepEqual(signedOut.entries.map((entry) => entry.id), ["signIn", "recover"]);
  assert.equal(signedOut.count, 0);

  const trusted = viewModel.accountMenuModel(state({ devices: [device()] }), []);
  assert.deepEqual(trusted.entries.map((entry) => entry.id), [
    "devices",
    "pairDevice",
    "sharing",
    "security",
    "signOut",
  ]);
  assert.equal(trusted.initial, "U");
  assert.equal(trusted.deviceCount, 2);

  const pending = viewModel.accountMenuModel(state({ trust: "pendingPairing" }), []);
  assert.equal(pending.entries.some((entry) => entry.id === "pairDevice"), false);
  assert.equal(pending.entries.some((entry) => entry.id === "finishSetup"), true);

  const review = viewModel.accountMenuModel(
    state({ trust: "recoveryReview" }),
    [request({ phase: "ready" })],
  );
  assert.deepEqual(review.entries.map((entry) => entry.id), ["review", "security", "signOut"]);

  const stopped = viewModel.accountMenuModel(state({ trust: "disabled" }), []);
  assert.deepEqual(stopped.entries.map((entry) => entry.id), ["security", "signOut"]);

  const unavailable = viewModel.accountMenuModel(
    state({ relay: { configured: false, origin: "", displayName: null, reachable: false } }),
    [],
  );
  assert.deepEqual(unavailable.entries.map((entry) => entry.id), ["unavailable"]);
});

/* --------------------------------------------------------- password reset --- */

test("a reset needs an email, a reset code and a confirmed password", () => {
  const ok = viewModel.validatePasswordReset({
    email: "user@example.test",
    resetCode: "ABCD-1234",
    newPassword: "new-password-1",
    confirm: "new-password-1",
  });
  assert.equal(ok.valid, true);
  assert.deepEqual(ok.errors, {});

  const bad = viewModel.validatePasswordReset({
    email: "not-an-email",
    resetCode: "  ",
    newPassword: "short",
    confirm: "other",
  });
  assert.equal(bad.valid, false);
  assert.equal(bad.errors.email, "settings.account.signIn.errorEmailFormat");
  assert.equal(bad.errors.resetCode, "settings.account.hub.reset.errorCode");
  assert.equal(bad.errors.newPassword, "settings.account.advanced.errorNext");

  const mismatch = viewModel.validatePasswordReset({
    email: "user@example.test",
    resetCode: "ABCD-1234",
    newPassword: "new-password-1",
    confirm: "new-password-2",
  });
  assert.equal(mismatch.errors.confirm, "settings.account.hub.reset.errorConfirm");
});

/* ------------------------------------------------------------- search --- */

test("a search result selects the subview that owns the row", () => {
  assert.equal(settingsSearch.accountSubviewForRowKey("settings.account.devices.title"), "devices");
  assert.equal(settingsSearch.accountSubviewForRowKey("settings.account.hub.requests.title"), "devices");
  assert.equal(settingsSearch.accountSubviewForRowKey("settings.account.sharing.title"), "sharing");
  assert.equal(settingsSearch.accountSubviewForRowKey("settings.account.vaultSync.title"), "security");
  assert.equal(settingsSearch.accountSubviewForRowKey("settings.account.hub.resetPassword.title"), "security");
  assert.equal(settingsSearch.accountSubviewForRowKey("settings.account.advanced.passwordTitle"), "security");
  assert.equal(settingsSearch.accountSubviewForRowKey("settings.account.title"), null);
  assert.equal(settingsSearch.accountSubviewForRowKey(null), null);
});

test("the account destination indexes the hub rows", () => {
  const entry = settingsSearch.SETTINGS_NAV.find((item) => item.id === "account");
  for (const key of [
    "settings.account.hub.tabs.devices",
    "settings.account.hub.tabs.sharing",
    "settings.account.hub.tabs.security",
    "settings.account.hub.pairDevice",
    "settings.account.hub.requests.title",
    "settings.account.hub.manualCode.title",
    "settings.account.hub.resetPassword.title",
    "settings.account.hub.revoke.title",
  ]) {
    assert.equal(entry.keywordKeys.includes(key), true, key);
  }
  // Every indexed hub row maps to a subview, so opening it can focus a target.
  for (const key of entry.keywordKeys) {
    if (!key.startsWith("settings.account.hub.")) continue;
    assert.notEqual(settingsSearch.accountSubviewForRowKey(key), null, key);
  }
});

/* ------------------------------------------------- interaction path --- */

test("a trusted Host invites a pending Android from the UI and confirms its code", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async () => {
  const root = repositoryRoot();
  const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");
  const fixture = String.raw`
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { AccountSettingsPage } from "./src/components/settings/account/AccountSettingsPage";
import { accountClient } from "./src/features/account/account-client";
import { api } from "./src/lib/api";

window.probe = async () => {
  await i18n.use(initReactI18next).init({ lng: "en", resources: {}, keySeparator: false });
  const container = document.getElementById("root");
  const view = createRoot(container);
  // The pair selector is a dialog portalled to <body>, so every query reads the
  // document the page lives in, not only the root it was rendered into.
  const has = text => document.body.textContent.includes(text);
  const button = name => [...document.querySelectorAll("button")].find(node => node.textContent.trim() === name);
  const input = () => document.querySelector('input[aria-label="settings.account.hub.requests.codeLabel"]');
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
    check(node, "host code input missing");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(node, value);
    flushSync(() => node.dispatchEvent(new Event("input", { bubbles: true })));
  };
  let state = {
    email: "first@example.test", trust: "trusted", secretProtection: "os",
    relay: { configured: true, origin: "https://example.invalid", displayName: null, reachable: true },
    self: { deviceId: "host-device", label: "Work Mac", platform: "darwin", fingerprint: "fp-self", isHost: true },
    devices: [],
    pendingDevices: [
      { deviceId: "pending-android", label: "Pixel 9", platform: "android", fingerprint: "fp-pending", seenAt: "2026-12-01T00:00:00.000Z" },
    ],
    pairing: {}, recovery: { state: "unset" },
    sharing: { status: "off", enabled: false, ceiling: "ask", localApprovalOnly: true, availableHosts: 0, inboundQueued: 0, inboundRunning: 0 },
    removals: [], undeliveredWithdrawals: [], alerts: [], vaultSync: {},
  };
  let notify;
  const now = Date.parse("2026-12-15T10:00:00Z");
  Date.now = () => now;
  const inbox = [];
  const started = [];
  const authorized = [];
  Object.assign(api, {
    onAccountChanged(listener) { notify = listener; return () => { notify = null; }; },
    accountGetState: async () => state,
    accountListDirectedRequests: async () => inbox,
  });
  Object.assign(accountClient, {
    accountCapabilities: async () => ({ directedPairing: true, passwordReset: false }),
    listDirectedRequests: async () => inbox,
    getState: async () => state,
    startDirectedPairing: async request => {
      started.push(request);
      const created = {
        id: "req-1",
        hostDeviceId: "host-device",
        controllerDeviceId: request.peerDeviceId,
        initiator: "host",
        phase: "waiting",
        expiresAt: new Date(now + 600000).toISOString(),
      };
      inbox.push(created);
      return { request: created };
    },
    respondDirectedPairing: async () => { throw new Error("unexpected respond"); },
    authorizeDirectedPairing: async request => {
      authorized.push(request);
      inbox[0] = { ...inbox[0], phase: "granted" };
    },
  });
  flushSync(() => view.render(<AccountSettingsPage />));
  await until(() => notify && button("settings.account.hub.pairDevice"), "account did not mount");
  check(started.length === 0 && authorized.length === 0, "the page acted before the user did");

  // The pair entry opens the selector itself, and opens nothing else.
  click("settings.account.hub.pairDevice");
  await until(() => has("Pixel 9") && button("settings.account.hub.invite"), "pending device not offered");
  check(started.length === 0, "opening the selector started a request");
  check(authorized.length === 0, "opening the selector signed a code");

  click("settings.account.hub.invite");
  await until(() => started.length === 1, "invite did not start a request");
  check(
    JSON.stringify(started[0]) === JSON.stringify({ peerDeviceId: "pending-android", role: "host" }),
    "wrong invite shape: " + JSON.stringify(started[0]),
  );

  // The inbox names the pending device, and the Host confirms the code the
  // controller read out: leading zeros survive to the service.
  click("settings.account.hub.refresh");
  await until(() => has("Pixel 9"), "inbox did not resolve the pending name");
  inbox[0] = { ...inbox[0], phase: "ready" };
  click("settings.account.hub.refresh");
  await until(() => input(), "host code entry missing");
  enter("012345");
  check(authorized.length === 0, "typing signed a code without confirmation");
  click("settings.account.hub.requests.authorize");
  await until(() => authorized.length === 1, "host confirmation did not authorize");
  check(
    JSON.stringify(authorized[0]) === JSON.stringify({ id: "req-1", code: "012345" }),
    "wrong authorize shape: " + JSON.stringify(authorized[0]),
  );
  view.unmount();
  return "passed";
};`;
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "account-directed-"));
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
  console.log("DIRECTED " + await win.webContents.executeJavaScript("window.probe()"));
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });`);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const result = spawnSync(resolveElectronBinary(root).electronBinary, [join(dir, "main.cjs")], {
      env, encoding: "utf8", timeout: 20000,
    });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    assert.match(result.stdout, /DIRECTED passed/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
