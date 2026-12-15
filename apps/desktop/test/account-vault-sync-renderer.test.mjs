/**
 * Vault sync on the account page (design §7.4 P-12) and the sync backend
 * choice on the Cloud sync page (P-13) — renderer side.
 *
 * Two layers, no browser: the pure view-model rules (T-UI-02) and the source
 * contract of the surfaces that mount them (T-UI-04, T-UI-08). The IPC names
 * are asserted here too, because the channel constants live in `packages/shared`
 * and the renderer has to stay aligned with them.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { test } from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const viewModel = await import("../src/features/account/account-view-model.ts");
const { catalogs, flattenCatalog } = await import("../../../packages/i18n/src/index.ts");

const root = new URL("../../../", import.meta.url);
const source = (path) => readFileSync(new URL(path, root), "utf8");
const lines = (path) => source(path).split("\n").length;

const VAULT_SYNC_OFF = {
  enabled: false,
  backend: null,
  conflicts: 0,
  rollback: false,
  fork: false,
  rotationPending: false,
  authRequired: false,
};

function state(overrides = {}) {
  return {
    relay: { configured: true, origin: "https://example.invalid", displayName: null, reachable: true },
    email: "user@example.test",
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
    vaultSync: { ...VAULT_SYNC_OFF },
    alerts: [],
    ...overrides,
  };
}

function vaultState(vaultSync, overrides = {}) {
  return state({ vaultSync: { ...VAULT_SYNC_OFF, ...vaultSync }, ...overrides });
}

const flat = Object.fromEntries(
  Object.entries(catalogs).map(([id, catalog]) => [id, flattenCatalog(catalog)]),
);

function assertCatalogKey(key) {
  for (const [id, catalog] of Object.entries(flat)) {
    assert.equal(typeof catalog[key], "string", `${id}: missing ${key}`);
    assert.notEqual(catalog[key].trim(), "", `${id}: blank ${key}`);
  }
}

/* ------------------------------------------------------------ view model --- */

test("the switch is disabled on S3 and says where to change storage instead", () => {
  assert.deepEqual(viewModel.vaultSyncSwitchGate(vaultState({ backend: "s3" })), {
    enabled: false,
    reasonKey: "settings.account.vaultSync.s3Disabled",
  });
  // The S3 explanation wins over the trust explanation: storage is the reason.
  assert.deepEqual(
    viewModel.vaultSyncSwitchGate(vaultState({ backend: "s3" }, { trust: "pendingPairing" })),
    { enabled: false, reasonKey: "settings.account.vaultSync.s3Disabled" },
  );
  assert.deepEqual(viewModel.vaultSyncSwitchGate(vaultState({ backend: "account" })), {
    enabled: true,
    reasonKey: null,
  });
  assert.deepEqual(viewModel.vaultSyncSwitchGate(vaultState({})), {
    enabled: true,
    reasonKey: null,
  });
});

test("an untrusted or unavailable device cannot switch vault sync", () => {
  for (const trust of ["signedOut", "genesisPending", "pendingPairing", "recoveryReview", "disabled", "removed"]) {
    const gate = viewModel.vaultSyncSwitchGate(vaultState({ backend: "account" }, { trust }));
    assert.equal(gate.enabled, false, trust);
    assert.equal(gate.reasonKey, "settings.account.vaultSync.untrusted", trust);
  }
  assert.equal(viewModel.vaultSyncSwitchGate(null).reasonKey, "settings.account.vaultSync.unavailable");
  assert.equal(
    viewModel.vaultSyncSwitchGate(
      vaultState({ backend: "account" }, { relay: { configured: false, origin: null, displayName: null, reachable: null } }),
    ).reasonKey,
    "settings.account.vaultSync.unavailable",
  );
});

test("a rollback choice needs a trusted device on the account backend", () => {
  assert.equal(viewModel.vaultRollbackChoiceEnabled(vaultState({ rollback: true, backend: "account" })), true);
  assert.equal(viewModel.vaultRollbackChoiceEnabled(vaultState({ rollback: true, backend: null })), true);
  assert.equal(viewModel.vaultRollbackChoiceEnabled(vaultState({ rollback: true, backend: "s3" })), false);
  assert.equal(viewModel.vaultRollbackChoiceEnabled(vaultState({ rollback: false, backend: "account" })), false);
  assert.equal(
    viewModel.vaultRollbackChoiceEnabled(vaultState({ rollback: true, backend: "account" }, { trust: "pendingPairing" })),
    false,
  );
  assert.equal(viewModel.vaultRollbackChoiceEnabled(null), false);
});

test("vault sync notices: decisions announce themselves, progress stays polite, conflicts carry a count", () => {
  const notices = viewModel.vaultSyncNotices({
    ...VAULT_SYNC_OFF,
    rollback: true,
    fork: true,
    rotationPending: true,
    authRequired: true,
    conflicts: 2,
  });
  assert.deepEqual(notices.map((notice) => notice.id), ["rollback", "fork", "rotation", "auth", "conflicts"]);
  assert.deepEqual(notices.map((notice) => notice.role), ["alert", "alert", "status", "status", "status"]);
  for (const notice of notices) {
    assert.match(notice.key, /^settings\.account\.vaultSync\./);
    assertCatalogKey(notice.key);
  }
});

test("a clean vault sync state has nothing to announce", () => {
  assert.deepEqual(viewModel.vaultSyncNotices(VAULT_SYNC_OFF), []);
  assert.deepEqual(viewModel.vaultSyncNotices({ ...VAULT_SYNC_OFF, enabled: true, backend: "account" }), []);
  assert.deepEqual(
    viewModel.vaultSyncNotices({ ...VAULT_SYNC_OFF, conflicts: 0 }).some((notice) => notice.id === "conflicts"),
    false,
  );
});

test("status and backend labels map to catalog keys, with the tone each state deserves", () => {
  assert.equal(viewModel.vaultSyncStatusKey(true), "settings.account.vaultSync.statusOn");
  assert.equal(viewModel.vaultSyncStatusKey(false), "settings.account.vaultSync.statusOff");
  assert.equal(viewModel.vaultSyncBackendKey("account"), "settings.account.vaultSync.backendAccount");
  assert.equal(viewModel.vaultSyncBackendKey("s3"), "settings.account.vaultSync.backendS3");
  assert.equal(viewModel.vaultSyncBackendKey(null), "settings.account.vaultSync.backendNone");
  for (const key of [
    viewModel.vaultSyncStatusKey(true),
    viewModel.vaultSyncStatusKey(false),
    viewModel.vaultSyncBackendKey("account"),
    viewModel.vaultSyncBackendKey("s3"),
    viewModel.vaultSyncBackendKey(null),
  ]) {
    assertCatalogKey(key);
  }

  assert.equal(viewModel.vaultSyncBackendTone("account"), "success");
  assert.equal(viewModel.vaultSyncBackendTone("s3"), "neutral");
  assert.equal(viewModel.vaultSyncBackendTone(null), "neutral");

  assert.equal(viewModel.vaultSyncStatusTone({ ...VAULT_SYNC_OFF, enabled: true, backend: "account" }), "success");
  assert.equal(viewModel.vaultSyncStatusTone(VAULT_SYNC_OFF), "neutral");
  for (const flag of ["rollback", "fork", "rotationPending", "authRequired"]) {
    assert.equal(
      viewModel.vaultSyncStatusTone({ ...VAULT_SYNC_OFF, enabled: true, backend: "account", [flag]: true }),
      "warning",
      flag,
    );
  }
});

test("the shared action table covers the vault sync and alert actions", () => {
  assert.equal(viewModel.isAccountActionEnabled(vaultState({ backend: "account" }), "setVaultSync"), true);
  assert.equal(viewModel.isAccountActionEnabled(vaultState({ backend: "s3" }), "setVaultSync"), false);
  assert.equal(
    viewModel.isAccountActionEnabled(vaultState({ backend: "account" }, { trust: "pendingPairing" }), "setVaultSync"),
    false,
  );
  assert.equal(
    viewModel.isAccountActionEnabled(vaultState({ rollback: true, backend: "account" }), "resolveVaultRollback"),
    true,
  );
  assert.equal(viewModel.isAccountActionEnabled(vaultState({ rollback: false }), "resolveVaultRollback"), false);
  assert.equal(viewModel.isAccountActionEnabled(state(), "dismissAlert"), true);
  assert.equal(viewModel.isAccountActionEnabled(state({ email: null }), "dismissAlert"), false);
});

test("the Cloud sync backend choice reads the discriminator, and the account half needs trust", () => {
  assert.equal(viewModel.configSyncBackendOf({ backend: "account", configured: true }), "account");
  assert.equal(viewModel.configSyncBackendOf({ backend: "s3", configured: true }), "s3");
  assert.equal(viewModel.configSyncBackendOf({ backend: null, configured: true }), "s3");
  assert.equal(viewModel.configSyncBackendOf({ backend: null, configured: false }), null);
  // Hosts from before HC-11 omit the field; the account detail decides.
  assert.equal(viewModel.configSyncBackendOf({ configured: true, account: { vaultId: "v", generation: 1 } }), "account");
  assert.equal(viewModel.configSyncBackendOf({ configured: true }), "s3");
  assert.equal(viewModel.configSyncBackendOf(null), null);

  assert.deepEqual(viewModel.configSyncBackendOption(state({ email: null }), "s3"), { enabled: true, reasonKey: null });
  assert.deepEqual(viewModel.configSyncBackendOption(state(), "account"), { enabled: true, reasonKey: null });
  assert.deepEqual(viewModel.configSyncBackendOption(state({ email: null }), "account"), {
    enabled: false,
    reasonKey: "settings.configSync.backendSelect.signInRequired",
  });
  assert.deepEqual(viewModel.configSyncBackendOption(state({ trust: "pendingPairing" }), "account"), {
    enabled: false,
    reasonKey: "settings.configSync.backendSelect.trustRequired",
  });
  assert.deepEqual(viewModel.configSyncBackendOption(null, "account"), {
    enabled: false,
    reasonKey: "settings.configSync.backendSelect.unavailable",
  });
  for (const key of [
    viewModel.CONFIG_SYNC_BACKEND_LABEL_KEYS.s3,
    viewModel.CONFIG_SYNC_BACKEND_LABEL_KEYS.account,
    "settings.configSync.backendSelect.title",
    "settings.configSync.backendSelect.description",
    "settings.configSync.backendSelect.confirmTitle",
    "settings.configSync.backendSelect.confirmS3",
    "settings.configSync.backendSelect.confirmAccount",
    "settings.configSync.backendSelect.confirmAction",
    "settings.configSync.backendSelect.signInRequired",
    "settings.configSync.backendSelect.trustRequired",
    "settings.configSync.backendSelect.unavailable",
    "settings.configSync.backendSelect.error",
  ]) {
    assertCatalogKey(key);
  }
});

/* ---------------------------------------------------------- source rules --- */

test("every literal key the vault sync surfaces pass to t() exists in all nine catalogs", () => {
  const files = [
    "apps/desktop/src/components/settings/account/VaultSyncSection.tsx",
    "apps/desktop/src/components/settings/ConfigSyncBackendSelect.tsx",
    "apps/desktop/src/components/settings/account/AccountAlerts.tsx",
    "apps/desktop/src/components/settings/account/SignOutDialog.tsx",
  ];
  let seen = 0;
  for (const file of files) {
    for (const match of source(file).matchAll(/\bt\(\s*"([a-zA-Z0-9_]+\.[a-zA-Z0-9_.]+)"/g)) {
      seen += 1;
      assertCatalogKey(match[1]);
    }
  }
  assert.ok(seen > 20, `only found ${seen} literal keys — is the scan still correct?`);
});

test("the client and api expose the three vault-sync channels in the flat account style", () => {
  const api = source("apps/desktop/src/lib/api.ts");
  const client = source("apps/desktop/src/features/account/account-client.ts");
  const hook = source("apps/desktop/src/features/account/useAccountState.ts");

  assert.match(api, /accountSetVaultSync:\s*\(input:\s*\{\s*enabled:\s*boolean\s*\}\)/);
  assert.match(api, /accountResolveVaultRollback:\s*\(input:\s*\{\s*choice:\s*VaultRollbackChoice\s*\}\)/);
  assert.match(api, /accountDismissAlert:\s*\(input:\s*\{\s*alertId:\s*string\s*\}\)/);
  // Both shared-table spellings resolve, and the documented channel value is
  // the fallback (§7.2: pi-harbor/account/<action>).
  assert.match(api, /table\[`account\$\{camel\}`\] \?\? table\[action\] \?\? `pi-harbor\/account\/\$\{action\}`/);

  assert.match(client, /accountSetVaultSync:\s*\(enabled:\s*boolean\)/);
  assert.match(client, /accountResolveVaultRollback:\s*\(choice:\s*VaultRollbackChoice\)/);
  assert.match(client, /accountDismissAlert:\s*\(alertId:\s*string\)/);
  assert.match(client, /api\.accountSetVaultSync\(\{\s*enabled\s*\}\)/);
  assert.match(client, /api\.accountResolveVaultRollback\(\{\s*choice\s*\}\)/);
  assert.match(client, /api\.accountDismissAlert\(\{\s*alertId\s*\}\)/);
  assert.match(hook, /export async function mutateAccountState/);
});

test("VaultSyncSection renders the P-12 controls and links S3 to the Cloud sync page", () => {
  const file = "apps/desktop/src/components/settings/account/VaultSyncSection.tsx";
  const text = source(file);
  // The switch is the shared primitive; the section keeps only the wiring.
  assert.match(text, /import \{ Badge, Button, SettingsToggle \} from "\.\.\/\.\.\/ui"/);
  assert.match(text, /checked=\{vaultSync\.enabled\}/);
  assert.match(text, /label=\{t\("settings\.account\.vaultSync\.label"\)\}/);
  assert.match(text, /disabled=\{!gate\.enabled\}/);
  assert.match(text, /accountSetVaultSync\(!vaultSync\.enabled\)/);
  assert.match(text, /accountResolveVaultRollback\(choice\)/);
  assert.match(text, /resolveRollback\("remote"\)/);
  assert.match(text, /resolveRollback\("local"\)/);
  assert.match(text, /setSettingsTab\("sync"\)/);
  assert.match(text, /vaultSync\.backend === "s3"/);
  assert.ok(lines(file) <= 200, `${file} is ${lines(file)} lines, over the 200-line budget`);
});

test("ConfigSyncBackendSelect confirms a switch and stays disabled without a trusted account", () => {
  const file = "apps/desktop/src/components/settings/ConfigSyncBackendSelect.tsx";
  const text = source(file);
  assert.match(text, /configSyncBackendOf\(state\)/);
  assert.match(text, /configSyncBackendOption\(account, "account"\)/);
  assert.match(text, /useAccountState\(\)/);
  assert.match(text, /AccountDialog/);
  assert.match(text, /accountSetVaultSync\(choice === "account"\)/);
  assert.match(text, /role="radiogroup"/);
  assert.match(text, /disabled=\{disabled \|\| busy \|\| !gate\.enabled\}/);
  assert.ok(lines(file) <= 160, `${file} is ${lines(file)} lines, over the 160-line budget`);
});

test("both settings pages mount their new sections", () => {
  const syncPage = source("apps/desktop/src/components/settings/ConfigSyncPage.tsx");
  assert.match(syncPage, /import \{ ConfigSyncBackendSelect \} from "\.\/ConfigSyncBackendSelect"/);
  assert.match(syncPage, /<ConfigSyncBackendSelect state=\{state\} disabled=\{controlsBusy\} \/>/);

  const accountPage = source("apps/desktop/src/components/settings/account/AccountSettingsPage.tsx");
  assert.match(accountPage, /import \{ VaultSyncSection \} from "\.\/VaultSyncSection"/);
  // The vault entry is on the visible Security subview now, not behind a
  // disclosure: the panel is always mounted, a trusted device shows the row,
  // and the sidebar menu's security entry reaches the same subview.
  assert.match(accountPage, /id="account-hub-panel-security"/);
  assert.match(accountPage, /hidden=\{subview !== "security"\}/);
  assert.match(accountPage, /\{trusted \? \(\s*<SettingsCard title=\{t\("settings\.account\.vaultSync\.title"\)\}>/);
  assert.equal(/sections\.advanced|SettingsDisclosure/.test(accountPage), false);
  assert.match(accountPage, /<VaultSyncSection state=\{state\} \/>/);
  assert.match(accountPage, /<SignOutDialog onClose=\{\(\) => setSignOutOpen\(false\)\} \/>/);

  const alerts = source("apps/desktop/src/components/settings/account/AccountAlerts.tsx");
  assert.match(alerts, /accountDismissAlert\(alertId\)/);
  assert.match(alerts, /<SignOutDialog /);
  assert.match(alerts, /role=\{disabledReasonRole\(reason\)\}/);
  assert.match(alerts, /role=\{alertRole\(alert\.kind\)\}/);
});

test("the renderer keeps user-visible strings out of hard-coded JSX text", () => {
  for (const file of [
    "apps/desktop/src/components/settings/account/VaultSyncSection.tsx",
    "apps/desktop/src/components/settings/ConfigSyncBackendSelect.tsx",
  ]) {
    // A line that opens a tag with `>` and later closes one with `<` would be
    // raw text between tags; every sentence in these files must come from `t()`.
    const rawText = source(file)
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("<") && />([^<>{}\n]*[A-Za-z][^<>{}\n]*)</.test(line));
    assert.deepEqual(rawText, [], `${file} renders raw text: ${rawText.join(" | ")}`);
  }
});
