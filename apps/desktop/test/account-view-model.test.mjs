/**
 * Account view model and account copy.
 *
 * The view model decides which controls are offered and how devices are
 * ordered, so it is asserted directly rather than through a rendered page. The
 * second half states the translation requirement where the account feature
 * lives: every key the surface uses exists in all nine locales.
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const {
  accountSections,
  ceilingLabelKey,
  devicePathBadge,
  devicePathHintKey,
  devicePathKey,
  devicePathTone,
  deviceQualifierKeys,
  isAccountActionEnabled,
  isCeilingRelaxed,
  sortDevicesForDisplay,
  trustHintKey,
  trustLabelKey,
  trustTone,
} = await import("../src/features/account/account-view-model.ts");

const LOCALES = ["de", "en", "es", "fr", "ko", "pt-BR", "tr", "zh-CN", "zh-TW"];

function device(overrides) {
  return {
    deviceId: "0123456789abcdefghjkmnpqrs",
    fingerprint: "0123-4567-89ab",
    label: "MacBook",
    platform: "macos",
    joinedAt: "2026-12-01T10:00:00.000Z",
    via: "genesis",
    isSelf: false,
    online: false,
    sharing: false,
    vaultAccess: true,
    ...overrides,
  };
}

function state(overrides) {
  return {
    relay: { configured: true, origin: "https://relay.example", displayName: null, reachable: true },
    email: "user@example.com",
    trust: "trusted",
    secretProtection: "os",
    devices: [],
    pendingDevices: [],
    pairing: {},
    sharing: {
      enabled: false,
      status: "off",
      ceiling: "ask",
      localApprovalOnly: false,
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

test("each trust state has its own label, tone and hint", () => {
  const tones = new Map([
    ["signedOut", "neutral"],
    ["genesisPending", "warning"],
    ["pendingPairing", "warning"],
    ["trusted", "success"],
    ["recoveryReview", "warning"],
    ["disabled", "error"],
    ["removed", "error"],
  ]);
  const labels = new Set();
  for (const [trust, tone] of tones) {
    const label = trustLabelKey(trust);
    assert.match(label, /^settings\.account\.local\.trust\./, `${trust} label is namespaced`);
    assert.ok(!labels.has(label), `${trust} has its own label`);
    labels.add(label);
    assert.equal(trustTone(trust), tone, `${trust} tone`);
  }
  assert.equal(
    trustHintKey("signedOut"),
    null,
    "a signed-out account has nothing to explain",
  );
  assert.match(trustHintKey("removed"), /^settings\.account\.local\./);
});

test("a device waiting on trust keeps its next step visible; only a trusted device folds setup under Advanced", () => {
  const visible = (overrides) => accountSections(state(overrides));

  assert.deepEqual(visible({ email: null, trust: "signedOut" }), {
    account: true,
    local: false,
    devices: false,
    sharing: false,
    pairing: false,
    recovery: false,
    controlCode: false,
    advanced: false,
  });
  assert.deepEqual(accountSections(null), {
    account: true,
    local: false,
    devices: false,
    sharing: false,
    pairing: false,
    recovery: false,
    controlCode: false,
    advanced: false,
  });

  const trusted = visible({ trust: "trusted" });
  assert.deepEqual(trusted, {
    account: true,
    local: true,
    devices: true,
    sharing: true,
    pairing: false,
    recovery: false,
    controlCode: false,
    advanced: true,
  });

  // A pending device is waiting on pairing, recovery and its control code;
  // none of that belongs behind a disclosure it would have to open first.
  const pairing = visible({ trust: "pendingPairing" });
  assert.equal(pairing.pairing, true);
  assert.equal(pairing.recovery, true);
  assert.equal(pairing.controlCode, true);
  assert.equal(pairing.advanced, false);
  assert.equal(pairing.devices, false);
  assert.equal(pairing.sharing, true);

  const genesis = visible({ trust: "genesisPending" });
  assert.equal(genesis.recovery, true);
  assert.equal(genesis.pairing, false);
  assert.equal(genesis.controlCode, false);
  assert.equal(genesis.devices, false);
  assert.equal(genesis.advanced, false);

  const review = visible({ trust: "recoveryReview" });
  assert.equal(review.recovery, true);
  assert.equal(review.pairing, false);
  assert.equal(review.controlCode, false);
  assert.equal(review.advanced, false);

  for (const trust of ["disabled", "removed"]) {
    assert.deepEqual(
      visible({ trust }),
      {
        account: true,
        local: true,
        devices: false,
        sharing: true,
        pairing: false,
        recovery: false,
        controlCode: false,
        advanced: false,
      },
      trust,
    );
  }
});

test("devices list self first, then online, then offline", () => {
  const offline = device({ deviceId: "offline", joinedAt: "2026-12-01T09:00:00.000Z" });
  const online = device({ deviceId: "online", online: true, joinedAt: "2026-12-01T11:00:00.000Z" });
  const self = device({ deviceId: "self", isSelf: true, online: true });
  const other = device({ deviceId: "other", online: true, joinedAt: "2026-12-01T12:00:00.000Z" });

  assert.deepEqual(
    sortDevicesForDisplay([offline, online, self, other]).map((entry) => entry.deviceId),
    ["self", "online", "other", "offline"],
  );
});

test("a phone row is marked remote-only and carries no vault grant", () => {
  const phone = device({ platform: "android", vaultAccess: false });
  assert.ok(deviceQualifierKeys(phone).includes("settings.account.devices.remoteOnly"));
  const selfPhone = device({ platform: "android", isSelf: true });
  assert.deepEqual(deviceQualifierKeys(selfPhone), [
    "settings.account.devices.thisDevice",
    "settings.account.devices.remoteOnly",
  ]);
});

test("a route is named in the user's words, and an unknown route says nothing", () => {
  assert.equal(devicePathKey(undefined), null);
  assert.equal(devicePathHintKey(undefined), null);
  assert.equal(devicePathTone(undefined), "neutral");

  assert.equal(devicePathKey("p2p"), "settings.account.devices.pathP2p");
  assert.equal(devicePathKey("relay"), "settings.account.devices.pathRelay");
  assert.equal(devicePathHintKey("p2p"), "settings.account.devices.pathP2pHint");
  assert.equal(devicePathHintKey("relay"), "settings.account.devices.pathRelayHint");

  // Both routes are normal operation: neither is an error and neither warns.
  for (const path of ["p2p", "relay"]) {
    assert.ok(!["error", "warning"].includes(devicePathTone(path)), `${path} tone`);
  }
});

test("a reachable device says how it is reached; an offline one is still listed", () => {
  const direct = device({ deviceId: "direct", online: true, path: "p2p" });
  assert.deepEqual(devicePathBadge(direct), {
    labelKey: "settings.account.devices.pathP2p",
    hintKey: "settings.account.devices.pathP2pHint",
    tone: "success",
  });
  assert.equal(
    devicePathBadge(device({ deviceId: "forwarded", online: true, path: "relay" }))?.labelKey,
    "settings.account.devices.pathRelay",
  );

  // Reachable, but no route observed yet: no badge, and no invented route.
  assert.equal(devicePathBadge(device({ deviceId: "fresh", online: true })), null);

  // Offline devices stay in the list, and a route that outlived the connection
  // is not shown as if it were current.
  const offline = device({ deviceId: "offline", online: false, path: "relay" });
  assert.equal(devicePathBadge(offline), null);
  assert.deepEqual(
    sortDevicesForDisplay([offline, direct]).map((entry) => entry.deviceId),
    ["direct", "offline"],
  );
});

test("actions follow the trust state, and nothing works without a configured relay", () => {
  const trusted = state({ devices: [device({ isSelf: true }), device({ deviceId: "b" })] });
  assert.equal(isAccountActionEnabled(trusted, "signOut"), true);
  assert.equal(isAccountActionEnabled(trusted, "setSharing"), true);
  assert.equal(isAccountActionEnabled(trusted, "removeDevice"), true);
  assert.equal(isAccountActionEnabled(trusted, "joinPairing"), false);
  assert.equal(isAccountActionEnabled(trusted, "setSharingPolicy"), false, "sharing is off");

  const sharingOn = state({
    sharing: { ...trusted.sharing, enabled: true },
  });
  assert.equal(isAccountActionEnabled(sharingOn, "setSharingPolicy"), true);

  const genesis = state({ trust: "genesisPending", devices: [] });
  assert.equal(isAccountActionEnabled(genesis, "completeGenesis"), true);
  assert.equal(isAccountActionEnabled(genesis, "setSharing"), false);

  const pairing = state({ trust: "pendingPairing", devices: [] });
  assert.equal(isAccountActionEnabled(pairing, "joinPairing"), true);
  assert.equal(isAccountActionEnabled(pairing, "createPairing"), false);

  const unconfigured = state({
    relay: { configured: false, origin: null, displayName: null, reachable: null },
  });
  for (const action of ["signIn", "signOut", "setSharing", "removeDevice"]) {
    assert.equal(isAccountActionEnabled(unconfigured, action), false, action);
  }
  assert.equal(isAccountActionEnabled(null, "signIn"), false);
});

test("only the strictest ceiling is not a relaxation", () => {
  assert.equal(isCeilingRelaxed("ask"), false);
  assert.equal(isCeilingRelaxed("accept-edits"), true);
  assert.equal(isCeilingRelaxed("auto"), true);
  for (const ceiling of ["ask", "accept-edits", "auto"]) {
    assert.match(ceilingLabelKey(ceiling), /^settings\.account\.sharing\.ceiling/);
  }
});

test("every account key exists in all nine locales", async () => {
  const catalogs = new Map();
  for (const locale of LOCALES) {
    const module = await import(`../../../packages/i18n/src/locales/${locale}/index.ts`);
    const catalog = Object.values(module).find(
      (value) => value && typeof value === "object" && value.settings !== undefined,
    );
    assert.ok(catalog, `${locale} exports a catalog`);
    catalogs.set(locale, catalog);
  }

  const flatten = (value, into, prefix = "") => {
    for (const [key, child] of Object.entries(value)) {
      const path = prefix === "" ? key : `${prefix}.${key}`;
      if (child !== null && typeof child === "object") flatten(child, into, path);
      else into.set(path, child);
    }
    return into;
  };

  const english = flatten(catalogs.get("en"), new Map());
  const accountKeys = [...english.keys()].filter(
    (key) => key.startsWith("settings.account.") || key === "settings.nav.account",
  );
  assert.ok(accountKeys.length > 40, `found ${accountKeys.length} account keys`);

  for (const locale of LOCALES) {
    const keys = flatten(catalogs.get(locale), new Map());
    const missing = accountKeys.filter((key) => !keys.has(key));
    assert.deepEqual(missing, [], `${locale} is missing account copy`);
  }
});

test("no account copy mentions the relay, the protocol or the spec", async () => {
  const english = (await import("../../../packages/i18n/src/locales/en/index.ts")).en;
  const flat = [];
  const walk = (value) => {
    if (typeof value === "string") flat.push(value);
    else if (value && typeof value === "object") Object.values(value).forEach(walk);
  };
  walk(english.settings.account);
  walk(english.settings.nav);
  const forbidden = /relay|protocol|\bspec\b|\bAPI\b/i;
  for (const copy of flat) {
    assert.ok(!forbidden.test(copy), `user copy must not expose internals: ${copy}`);
  }
});

const PATH_KEYS = [
  "settings.account.devices.pathP2p",
  "settings.account.devices.pathRelay",
  "settings.account.devices.pathP2pHint",
  "settings.account.devices.pathRelayHint",
  "settings.account.devices.pathAria",
];

function copyAt(catalog, key) {
  let node = catalog;
  for (const part of key.split(".")) {
    if (node === null || typeof node !== "object") return undefined;
    node = node[part];
  }
  return node;
}

test("the connection path copy exists in all nine locales", async () => {
  for (const locale of LOCALES) {
    const module = await import(`../../../packages/i18n/src/locales/${locale}/index.ts`);
    const catalog = Object.values(module).find(
      (value) => value && typeof value === "object" && value.settings !== undefined,
    );
    assert.ok(catalog, `${locale} exports a catalog`);
    for (const key of PATH_KEYS) {
      const copy = copyAt(catalog, key);
      assert.equal(typeof copy, "string", `${locale} is missing ${key}`);
      assert.ok(copy.length > 0, `${locale} has empty copy for ${key}`);
      // The approved wording never names the transport, the protocol or a server.
      assert.ok(
        !/relay|protocol|\bspec\b|\bAPI\b|中继/i.test(copy),
        `${locale} ${key} must stay in the user's words: ${copy}`,
      );
    }
    assert.match(
      copyAt(catalog, "settings.account.devices.pathAria"),
      /\{\{label\}\}[\s\S]*\{\{path\}\}/,
      `${locale} names both the device and the route`,
    );
  }
});
