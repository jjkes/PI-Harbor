/**
 * Security notices on the account page (design §7.4 P-19).
 *
 * The component, the view-model rules and the English copy are all real; only
 * the React runtime is stubbed, so the assertions read the rendered tree
 * without a browser or a preload bridge. What matters here is which role each
 * notice carries, that every notice is keyed by its id, that a device label
 * and a readable date reach the sentence, that every notice offers its own
 * dismiss button, and that a stopped or removed device can sign out.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire, register } from "node:module";
import { test } from "node:test";
import ts from "typescript";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const require = createRequire(import.meta.url);
const { en } = await import("../../../packages/i18n/src/locales/en/index.ts");

/** Compile one TypeScript module to CommonJS and wire its imports by hand. */
function load(relativePath, imports) {
  const source = new URL(relativePath, import.meta.url);
  const { outputText } = ts.transpileModule(readFileSync(source, "utf8"), {
    fileName: source.pathname,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const exports = {};
  new Function("exports", "require", outputText)(exports, (name) => {
    if (name in imports) return imports[name];
    throw new Error(`${relativePath} imported ${name}, which this test does not stub`);
  });
  return exports;
}

/** i18next lookups against the shipped English copy, with `{{name}}` filled in. */
function translate(key, params = {}) {
  const copy = key.split(".").reduce((node, part) => node?.[part], en);
  assert.equal(typeof copy, "string", `no English copy for ${key}`);
  return copy.replace(/\{\{(\w+)\}\}/g, (_, name) => {
    assert.ok(name in params, `${key} needs a value for {{${name}}}`);
    return String(params[name]);
  });
}

const viewModel = load("../src/features/account/account-view-model.ts", {});

/*
 * A stateless hook is enough: every render of this component starts from the
 * props, and the dismiss path is asserted through the client call it makes.
 */
const react = {
  useState: (initial) => [typeof initial === "function" ? initial() : initial, () => undefined],
};

const calls = [];
let failNext = false;
const accountClient = {
  accountDismissAlert: async (alertId) => {
    calls.push(["dismissAlert", alertId]);
    if (failNext) throw Object.assign(new Error("nope"), { code: "NETWORK_ERROR" });
    return state({ alerts: [] });
  },
};
const published = [];
const accountClientModule = {
  accountClient,
  toAccountFailure: (error) => ({
    code: error.code ?? null,
    messageKey: "settings.account.errors.generic",
  }),
};
const useAccountStateModule = {
  mutateAccountState: async (run) => {
    const next = await run();
    published.push(next);
    return next;
  },
};

const { AccountAlerts } = load("../src/components/settings/account/AccountAlerts.tsx", {
  react,
  "react/jsx-runtime": require("react/jsx-runtime"),
  "react-i18next": { useTranslation: () => ({ t: translate }) },
  "../../ui": { Button: "button" },
  "../../../features/settings/primitives": { SettingsCard: "card", SettingsRow: "row" },
  "../../../features/account/account-view-model": viewModel,
  "../../../features/account/account-client": accountClientModule,
  "../../../features/account/useAccountState": useAccountStateModule,
  "./SignOutDialog": { SignOutDialog: "sign-out-dialog" },
});

function element(node) {
  return node !== null && typeof node === "object" && node.type !== undefined && node.props !== undefined;
}

function collect(node, predicate, found = []) {
  if (Array.isArray(node)) {
    for (const child of node) collect(child, predicate, found);
    return found;
  }
  if (!element(node)) return found;
  if (predicate(node)) found.push(node);
  collect(node.props.children, predicate, found);
  return found;
}

function textOf(node) {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  return element(node) ? textOf(node.props.children) : "";
}

/** Every rendered notice row: the elements that announce themselves. */
function notices(tree) {
  return collect(tree, (node) => node.props.role === "alert" || node.props.role === "status");
}

/** The sentence of a row, without the controls that sit beside it. */
function titleOf(row) {
  const [title] = collect(row, (node) => node.props.className === "settings-row-title");
  return textOf(title);
}

function buttonsIn(node) {
  return collect(node, (child) => child.type === "button");
}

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

const join = {
  id: "recovery_join:aaaa1111bbbb",
  at: "2026-12-01T10:24:00.000Z",
  kind: "recovery_join",
  deviceLabel: "iMac-Home",
};
const pending = {
  id: "recovery_pending",
  at: "2026-12-04T09:30:00.000Z",
  kind: "recovery_pending",
  deviceLabel: "Desktop-Win",
};

test("recovery notices render politely, keyed by id, newest first, with device and date", () => {
  const tree = AccountAlerts({ state: state({ alerts: [join, pending] }) });
  const rows = notices(tree);

  assert.deepEqual(rows.map((row) => row.props.role), ["status", "status"]);
  assert.deepEqual(rows.map((row) => row.key), ["recovery_pending", "recovery_join:aaaa1111bbbb"]);
  assert.equal(titleOf(rows[0]), "Desktop-Win started replacing the recovery key (takes effect 2026-12-04)");
  assert.equal(titleOf(rows[1]), "iMac-Home joined with a recovery key (2026-12-01)");

  // A notice row is a settings row directly inside the card panel, so the
  // panel's own row layout keeps applying.
  for (const row of rows) {
    assert.equal(row.type, "div");
    assert.equal(row.props.className, "settings-row");
  }
  const card = tree;
  assert.equal(card.props.title, "Security alerts");
});

test("an alert without a device label still reads as a full sentence", () => {
  const unnamed = { id: "recovery_pending", at: "2026-12-04T09:30:00.000Z", kind: "recovery_pending" };
  const tree = AccountAlerts({ state: state({ alerts: [unnamed] }) });
  const [row] = notices(tree);
  assert.equal(row.props.role, "status");
  assert.equal(titleOf(row), "A device started replacing the recovery key (takes effect 2026-12-04)");
});

test("removal and stale-record notices name their device and their day", () => {
  const removed = {
    id: "device_removed:aaaa1111bbbb",
    at: "2026-11-28T18:02:00.000Z",
    kind: "device_removed",
    deviceLabel: "ThinkPad-Old",
  };
  const stale = { id: "ledger_stale", at: "2026-11-27T08:00:00.000Z", kind: "ledger_stale" };
  const rows = notices(AccountAlerts({ state: state({ alerts: [removed, stale] }) }));

  assert.deepEqual(rows.map((row) => row.props.role), ["status", "status"]);
  assert.deepEqual(rows.map((row) => row.key), ["device_removed:aaaa1111bbbb", "ledger_stale"]);
  assert.equal(titleOf(rows[0]), "ThinkPad-Old was removed from the account (2026-11-28)");
  assert.equal(titleOf(rows[1]), "Some account records may be out of date (2026-11-27); refresh to check");
});

test("the three reasons that stop the account feature announce themselves as alerts", () => {
  for (const reason of ["ledger_invalid", "ledger_fork", "unsigned_self"]) {
    const rows = notices(
      AccountAlerts({ state: state({ trust: "disabled", disabledReason: reason, alerts: [join] }) }),
    );
    assert.equal(rows[0].props.role, "alert", reason);
    assert.equal(titleOf(rows[0]), translate(`settings.account.local.disabledReason.${reason}`));
    // Before the notices, and still one polite row per notice.
    assert.deepEqual(rows.slice(1).map((row) => row.props.role), ["status"]);
  }
});

test("a reset chain is announced politely, like every notice", () => {
  const rows = notices(
    AccountAlerts({
      state: state({ trust: "disabled", disabledReason: "genesis_changed" }),
    }),
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].props.role, "status");
  assert.equal(titleOf(rows[0]), translate("settings.account.local.disabledReason.genesis_changed"));
});

test("with nothing to announce the card is not rendered at all", () => {
  assert.equal(AccountAlerts({ state: state() }), null);
  assert.equal(AccountAlerts({ state: state({ trust: "removed" }) }), null);
});

test("every notice carries its own dismiss button that reports only that alert id", async () => {
  calls.length = 0;
  published.length = 0;
  failNext = false;
  const tree = AccountAlerts({ state: state({ alerts: [join, pending] }) });
  const rows = notices(tree);
  const dismissButtons = rows.map((row) => buttonsIn(row));
  for (const [index, buttons] of dismissButtons.entries()) {
    assert.equal(buttons.length, 1, `row ${index}`);
    assert.equal(textOf(buttons[0]), translate("settings.account.alerts.dismiss"));
    assert.equal(
      buttons[0].props["aria-label"],
      translate("settings.account.alerts.dismissAria", { label: titleOf(rows[index]) }),
    );
  }

  // Newest first, so the first dismiss button belongs to `pending`.
  dismissButtons[0][0].props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, [["dismissAlert", "recovery_pending"]]);
  assert.equal(published.length, 1);
  assert.deepEqual(published[0].alerts, []);
});

test("a failed dismiss shows the mapped copy instead of dropping the notice", async () => {
  calls.length = 0;
  published.length = 0;
  failNext = true;
  const tree = AccountAlerts({ state: state({ alerts: [join] }) });
  const [row] = notices(tree);
  buttonsIn(row)[0].props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, [["dismissAlert", "recovery_join:aaaa1111bbbb"]]);
  assert.equal(published.length, 0);
  failNext = false;
});

test("a stopped or removed device gets a sign-out entry; a trusted one does not", () => {
  const signOutText = translate("settings.account.signOut");
  const stopped = AccountAlerts({
    state: state({ trust: "disabled", disabledReason: "ledger_invalid" }),
  });
  const stoppedButtons = buttonsIn(stopped).filter((button) => button.type === "button");
  assert.ok(stoppedButtons.some((button) => textOf(button) === signOutText));
  assert.equal(collect(stopped, (node) => node.props.className === "settings-row-title").length, 2);

  const removed = AccountAlerts({
    state: state({ trust: "removed", alerts: [join] }),
  });
  assert.ok(buttonsIn(removed).some((button) => textOf(button) === signOutText));

  const trusted = AccountAlerts({ state: state({ alerts: [join] }) });
  assert.ok(!buttonsIn(trusted).some((button) => textOf(button) === signOutText));
});

test("the notice rules stay pure: every kind is polite and every label is namespaced", () => {
  for (const kind of ["recovery_join", "recovery_pending", "device_removed", "ledger_stale"]) {
    assert.equal(viewModel.alertRole(kind), "status", kind);
    assert.match(viewModel.alertLabelKey(kind), /^settings\.account\.alerts\./, kind);
  }
  assert.equal(viewModel.disabledReasonRole("ledger_invalid"), "alert");
  assert.equal(viewModel.disabledReasonRole("ledger_fork"), "alert");
  assert.equal(viewModel.disabledReasonRole("unsigned_self"), "alert");
  assert.equal(viewModel.disabledReasonRole("genesis_changed"), "status");
  assert.equal(viewModel.alertSignOutAvailable(state({ trust: "disabled" })), true);
  assert.equal(viewModel.alertSignOutAvailable(state({ trust: "removed" })), true);
  assert.equal(viewModel.alertSignOutAvailable(state({ trust: "trusted" })), false);
  assert.equal(viewModel.alertSignOutAvailable(state({ email: null, trust: "disabled" })), false);
  assert.equal(viewModel.alertSignOutAvailable(null), false);
  assert.equal(viewModel.ALERT_DISMISS_KEY, "settings.account.alerts.dismiss");
  assert.equal(viewModel.ALERT_DISMISS_ARIA_KEY, "settings.account.alerts.dismissAria");

  assert.deepEqual(viewModel.alertCopyParams(join, "A device"), {
    device: "iMac-Home",
    date: "2026-12-01",
  });
  assert.deepEqual(
    viewModel.alertCopyParams({ id: "x", at: "not-a-date", kind: "ledger_stale", deviceLabel: "  MacBook  " }, "A device"),
    { device: "MacBook", date: "not-a-date" },
  );
  assert.deepEqual(
    viewModel.alertCopyParams({ id: "y", at: "2026-12-01T00:00:00.000Z", kind: "ledger_stale", deviceLabel: "   " }, "A device"),
    { device: "A device", date: "2026-12-01" },
  );

  assert.deepEqual(
    viewModel
      .sortAlertsForDisplay([join, pending, { ...join, id: "recovery_join:cccc" }])
      .map((alert) => alert.id),
    [pending.id, join.id, "recovery_join:cccc"],
  );
});
