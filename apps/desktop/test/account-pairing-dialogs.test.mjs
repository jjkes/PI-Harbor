import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { Children, isValidElement } from "react";
import ts from "typescript";

const require = createRequire(import.meta.url);
const source = new URL("../src/components/settings/account/PairingDialogs.tsx", import.meta.url);
const { outputText } = ts.transpileModule(readFileSync(source, "utf8"), {
  fileName: source.pathname,
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
});

// Drive the section and its keyed dialog without a browser or a preload bridge.
function pairingScreen() {
  const requests = [];
  const section = [];
  let dialog = [];
  let dialogKey;
  let state;
  let index;
  const imports = {
    react: {
      useEffect() {},
      useCallback: (fn) => fn,
      useState(initial) {
        const slots = state;
        const slot = index++;
        if (!(slot in slots)) slots[slot] = typeof initial === "function" ? initial() : initial;
        return [slots[slot], (next) => {
          slots[slot] = typeof next === "function" ? next(slots[slot]) : next;
        }];
      },
    },
    "react/jsx-runtime": require("react/jsx-runtime"),
    "react-i18next": { useTranslation: () => ({ t: (key) => key }) },
    "../../ui": { Button: "button", Checkbox: "checkbox" },
    "../../../features/settings/primitives": { SettingsCard: "card", SettingsRow: "row" },
    "../../../features/account/account-view-model": { isAccountActionEnabled: () => false },
    "../../../features/account/account-client": {
      accountClient: { pairingAccept: async (request) => requests.push(request) },
    },
    "../../../features/account/useAccountState": { applyAccountState() {} },
    "./AccountDialog": { AccountDialog: "dialog" },
  };
  const exports = {};
  new Function("exports", "require", outputText)(exports, (name) => imports[name]);

  function render(incoming) {
    state = section;
    index = 0;
    const page = exports.PairingSection({ state: { trust: "trusted", self: {}, pairing: { incoming } } });
    const children = Children.toArray(page.props.children);
    const review = children.find((child) => child.type === "row").props.children;
    const modal = children.find((child) => typeof child.type === "function");
    if (!modal) return { review: review.props.onClick };
    if (dialogKey !== modal.key) dialog = [];
    dialogKey = modal.key;
    state = dialog;
    index = 0;
    const { children: body, footer } = modal.type(modal.props).props;
    const controls = Children.toArray(body).filter(isValidElement);
    const accept = Children.toArray(footer.props.children).find(
      (button) => button.props.children === "settings.account.pairing.accept",
    );
    return {
      checkbox: controls.find((control) => control.type === "checkbox")?.props,
      unavailable: controls.some((control) => control.props.children === "settings.account.pairing.grantVaultUnavailable"),
      accept: accept.props.onClick,
    };
  }
  return { render, requests };
}

const peer = { pairingId: "first", platform: "darwin", label: "Peer", fingerprint: "abcd" };

test("missing capability hides the grant control and accepts without vault access", () => {
  const { render, requests } = pairingScreen();
  render(peer).review();
  const dialog = render(peer);
  assert.equal(dialog.checkbox, undefined);
  assert.equal(dialog.unavailable, true);
  dialog.accept();
  assert.deepEqual(requests, [{ pairingId: "first", grantVault: false }]);
});

test("a new pairing resets the choice and loss of capability overrides a checked grant", () => {
  const { render, requests } = pairingScreen();
  const first = { ...peer, canGrantVault: true };
  render(first).review();
  render(first).checkbox.onChange();
  assert.equal(render(first).checkbox.checked, false);
  const second = { ...first, pairingId: "second" };
  assert.equal(render(second).checkbox.checked, true);
  const revoked = render({ ...second, canGrantVault: false });
  assert.equal(revoked.checkbox, undefined);
  revoked.accept();
  assert.deepEqual(requests, [{ pairingId: "second", grantVault: false }]);
});
