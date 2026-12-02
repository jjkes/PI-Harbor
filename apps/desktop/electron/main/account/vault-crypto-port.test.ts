/*
 * Contract tests for the vault-crypto port (detailed design §6.7, task DM-03).
 *
 * A fake host stands in for host-core: this runs under `node --test`, so what is
 * asserted is the port's own contract — which RPC it calls, what it does with the
 * answer, and that it refuses to invent a public key.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type AccountHost, createVaultCryptoPort } from "./vault-crypto-port.ts";

const WRAP_PUB = "7r1s0m3wrappa9b0c1d2e3f4g5h6i7j8k9l0m";

function harness(answer: unknown = { wrapPub: WRAP_PUB }, available = true) {
  const calls: { method: string; params: unknown }[] = [];
  const host: AccountHost = {
    isAvailable: () => available,
    async call(method, params) {
      calls.push({ method, params });
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
  return { calls, port: createVaultCryptoPort(() => host) };
}

describe("createVaultCryptoPort", () => {
  it("asks host-core for the device wrapping key", async () => {
    const { calls, port } = harness();
    assert.equal(await port.createWrapKey({ accountId: "AAAA", deviceId: "device-1" }), WRAP_PUB);
    assert.deepEqual(calls, [
      { method: "account.createWrapKey", params: { accountId: "AAAA", deviceId: "device-1" } },
    ]);
  });

  it("passes the recovery key through untouched", async () => {
    const { calls, port } = harness();
    assert.equal(await port.recoveryWrapPub("0P1Q-2R3S"), WRAP_PUB);
    assert.deepEqual(calls, [
      { method: "account.recoveryWrapPub", params: { recoveryKey: "0P1Q-2R3S" } },
    ]);
  });

  it("refuses to answer before host-core exists", async () => {
    const port = createVaultCryptoPort(() => null);
    await assert.rejects(port.createWrapKey({ accountId: "AAAA", deviceId: "device-1" }), /not available/);
    await assert.rejects(port.recoveryWrapPub("0P1Q-2R3S"), /not available/);
  });

  it("refuses an answer that carries no wrapping key", async () => {
    for (const answer of [{}, { wrapPub: "" }, { wrapPub: 7 }, null]) {
      const { port } = harness(answer);
      await assert.rejects(port.recoveryWrapPub("0P1Q-2R3S"), /did not answer a wrapping public key/);
    }
  });

  it("lets a host-core failure surface unchanged", async () => {
    const failure = new Error("a recovery key is 32 bytes, not 31");
    const { port } = harness(failure);
    await assert.rejects(port.recoveryWrapPub("0P1Q-2R3S"), (error: unknown) => error === failure);
  });
});
