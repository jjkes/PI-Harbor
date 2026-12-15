import assert from "node:assert/strict";
import { register, registerHooks } from "node:module";
import test from "node:test";

// Keep the production lifecycle, controller and vault port. Stop before account
// storage or network access and inspect the recovery port given to the service.
const fixtures = new Map([
  ["electron", `export const app = { getPath: () => "fixture" };
    export const safeStorage = { isEncryptionAvailable: () => true };`],
  ["./relay-config.generated", `export const RELAY_CONFIG = {
    relayOrigin: "https://relay.example.test", displayName: null };`],
  ["./host-identity", `export let recoveryWrap;
    export function createDesktopAccountService(options) {
      recoveryWrap = options.recoveryWrap;
      return {
        getSnapshot: () => ({ state: "signedOut" }),
        onChange: () => () => {}, async start() {}, async dispose() {},
      };
    }`],
]);
registerHooks({
  resolve(specifier, context, next) {
    const source = fixtures.get(specifier);
    if (!source) return next(specifier, context);
    return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
  },
});
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { createDesktopAccount } = await import("../electron/main/account/lifecycle.ts");
const service = await import("./host-identity");

test("desktop recovery wrapping follows the current private host across restarts", async (t) => {
  let host = null;
  // The current lifecycle refreshes the vault-sync state on start. With no
  // host-core in this fixture that is exactly one expected warning; every
  // other log still fails, so an unexpected lifecycle path cannot pass.
  const logged = [];
  const logger = {
    app(scope, level, message, meta) {
      if (scope === "lifecycle" && meta?.event === "account.vaultSyncStateUnavailable") {
        logged.push({ level, message });
        return;
      }
      assert.fail(`unexpected ${scope} log: ${level} ${message}`);
    },
  };
  const account = createDesktopAccount({
    logger, sendToRenderer: assert.fail, getHost: () => host,
  });
  t.after(() => account.dispose());
  await account.start();
  assert.deepEqual(logged.map((entry) => entry.level), ["warn"]);
  assert.ok(service.recoveryWrap, "missing recovery wrap port on the desktop account service");
  const key = new Uint8Array(32).fill(7);
  const wrap = () => service.recoveryWrap.wrapPubOf(key);
  await assert.rejects(wrap(), /host-core is not available/);
  for (const [wrapPub, recipient] of [
    ["first", "recovery-0F1Q2R3S4T5V"],
    ["restarted", "recovery-6W7X8Y9Z0A1B"],
  ]) {
    host = {
      isAvailable: () => true,
      async call(method, params) {
        // The vault port reaches host-core under its `configSync.account.` prefix.
        assert.equal(method, "configSync.account.recoveryWrapPub");
        assert.deepEqual(params, { recoveryKey: Buffer.from(key).toString("base64url") });
        // host-core answers the wrapping key together with the recipient it is
        // addressed by; the port refuses an answer without a recovery recipient.
        return { wrapPub, recipient };
      },
    };
    assert.equal(await wrap(), wrapPub);
  }
});
