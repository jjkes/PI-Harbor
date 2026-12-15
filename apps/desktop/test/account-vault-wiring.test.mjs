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
  const account = createDesktopAccount({
    logger: { app: assert.fail }, sendToRenderer: assert.fail, getHost: () => host,
  });
  t.after(() => account.dispose());
  await account.start();
  assert.ok(service.recoveryWrap, "missing recovery wrap port on the desktop account service");
  const key = new Uint8Array(32).fill(7);
  const wrap = () => service.recoveryWrap.wrapPubOf(key);
  await assert.rejects(wrap(), /host-core is not available/);
  for (const wrapPub of ["first", "restarted"]) {
    host = {
      isAvailable: () => true,
      async call(method, params) {
        assert.equal(method, "account.recoveryWrapPub");
        assert.deepEqual(params, { recoveryKey: Buffer.from(key).toString("base64url") });
        return { wrapPub };
      },
    };
    assert.equal(await wrap(), wrapPub);
  }
});
