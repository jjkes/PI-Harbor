/*
 * Contract tests for the vault-crypto port (detailed design §6.7, §6.8, task
 * DM-03).
 *
 * A fake host stands in for host-core: this runs under `node --test`, so what is
 * asserted is the port's own contract — which `configSync.account.*` RPC it
 * calls, what it does with the answer, and that it refuses to invent a public
 * key, a vault id or an epoch.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type AccountHost, createVaultCryptoPort } from "./vault-crypto-port.ts";

const WRAP_PUB = "7r1s0m3wrappa9b0c1d2e3f4g5h6i7j8k9l0m";
const RECOVERY_RECIPIENT = "recovery-k3m9x2pq7tvd";
const VAULT_ID = "8c1f0f4e2b9a4d7c8e6f5a3b2c1d0e9f";

/** A fake host-core answering per short RPC name (`configSync.account.<method>`). */
function rig(answers: Record<string, unknown> = {}, available = true) {
  const calls: { method: string; params: unknown }[] = [];
  const host: AccountHost = {
    isAvailable: () => available,
    async call(method, params) {
      calls.push({ method, params });
      const short = method.replace(/^configSync\.account\./, "");
      if (!(short in answers)) return undefined;
      const answer = answers[short];
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
  return { calls, port: createVaultCryptoPort(() => host) };
}

describe("createVaultCryptoPort", () => {
  it("asks host-core for the device wrapping key through the private prefix", async () => {
    const { calls, port } = rig({ createWrapKey: { wrapPub: WRAP_PUB } });
    assert.equal(await port.createWrapKey({ accountId: "AAAA", deviceId: "device-1" }), WRAP_PUB);
    assert.deepEqual(calls, [
      { method: "configSync.account.createWrapKey", params: { accountId: "AAAA", deviceId: "device-1" } },
    ]);
  });

  it("answers the recovery wrapping key and its recipient without echoing the key", async () => {
    const { calls, port } = rig({
      recoveryWrapPub: { wrapPub: WRAP_PUB, recipient: RECOVERY_RECIPIENT },
    });
    assert.deepEqual(await port.recoveryWrapPub("0P1Q-2R3S"), {
      wrapPub: WRAP_PUB,
      recipient: RECOVERY_RECIPIENT,
    });
    assert.deepEqual(calls, [
      { method: "configSync.account.recoveryWrapPub", params: { recoveryKey: "0P1Q-2R3S" } },
    ]);
  });

  it("creates, wraps, unwraps and configures through the account RPCs", async () => {
    const wraps = [{ recipient: "device-1", enc: "ZW5j", ct: "Y3Q", ctHash: "aGFzaA" }];
    const { calls, port } = rig({
      createVaultKey: { vaultId: VAULT_ID },
      wrapVaultKey: { wraps, ignored: "not copied" },
      unwrapVaultKey: {},
      configure: {},
    });
    assert.deepEqual(await port.createVaultKey({ accountId: "AAAA" }), { vaultId: VAULT_ID });
    const wrapped = await port.wrapVaultKey({
      accountId: "AAAA",
      vaultId: VAULT_ID,
      generation: 1,
      recipients: [{ recipient: "device-1", wrapPub: WRAP_PUB }],
    });
    assert.deepEqual(wrapped, { wraps });
    await port.unwrapVaultKey({
      accountId: "AAAA",
      vaultId: VAULT_ID,
      generation: 1,
      recipient: "device-1",
      enc: "ZW5j",
      ct: "Y3Q",
    });
    await port.configure({
      relayOrigin: "https://relay.example.com",
      accountId: "AAAA",
      deviceId: "device-1",
      vaultId: VAULT_ID,
      generation: 1,
      mode: "create",
    });
    assert.deepEqual(calls.map((call) => call.method), [
      "configSync.account.createVaultKey",
      "configSync.account.wrapVaultKey",
      "configSync.account.unwrapVaultKey",
      "configSync.account.configure",
    ]);
    assert.deepEqual(calls[3]?.params, {
      relayOrigin: "https://relay.example.com",
      accountId: "AAAA",
      deviceId: "device-1",
      vaultId: VAULT_ID,
      generation: 1,
      mode: "create",
    });
  });

  it("pushes relay credentials and answers the credential epoch", async () => {
    const { calls, port } = rig({ setCredentials: { epoch: 4 } });
    const pushed = await port.setCredentials({
      relayOrigin: "https://relay.example.com",
      accountId: "AAAA",
      deviceId: "device-1",
      accessToken: "secret-token-value",
      expiresAt: 1_800_000_000,
    });
    assert.deepEqual(pushed, { epoch: 4 });
    assert.deepEqual(calls, [
      {
        method: "configSync.account.setCredentials",
        params: {
          relayOrigin: "https://relay.example.com",
          accountId: "AAAA",
          deviceId: "device-1",
          accessToken: "secret-token-value",
          expiresAt: 1_800_000_000,
        },
      },
    ]);
  });

  it("drives clear, rollback, fork and rotation through their own RPCs", async () => {
    const { calls, port } = rig({
      clear: {},
      resolveRollback: {},
      observePeerHead: {},
      markRotationPending: {},
      stageRotation: { stagedVaultId: "staged-vault" },
      reconcileRotation: { outcome: "committed" },
    });
    await port.clear({ scope: "signOut" });
    await port.clear({ scope: "superseded", vaultId: VAULT_ID });
    await port.resolveRollback({ choice: "remote" });
    await port.observePeerHead({ peerDeviceId: "device-2", vaultId: VAULT_ID, revisionId: "rev-9" });
    await port.markRotationPending({ vaultId: VAULT_ID });
    assert.deepEqual(await port.stageRotation({ accountId: "AAAA", oldVaultId: VAULT_ID, newGeneration: 2 }), {
      stagedVaultId: "staged-vault",
    });
    assert.deepEqual(await port.reconcileRotation({ chainVaultId: VAULT_ID, chainGeneration: 2 }), {
      outcome: "committed",
    });
    assert.deepEqual(calls.map((call) => [call.method, call.params]), [
      ["configSync.account.clear", { scope: "signOut" }],
      ["configSync.account.clear", { scope: "superseded", vaultId: VAULT_ID }],
      ["configSync.account.resolveRollback", { choice: "remote" }],
      [
        "configSync.account.observePeerHead",
        { peerDeviceId: "device-2", vaultId: VAULT_ID, revisionId: "rev-9" },
      ],
      ["configSync.account.markRotationPending", { vaultId: VAULT_ID }],
      ["configSync.account.stageRotation", { accountId: "AAAA", oldVaultId: VAULT_ID, newGeneration: 2 }],
      ["configSync.account.reconcileRotation", { chainVaultId: VAULT_ID, chainGeneration: 2 }],
    ]);
  });

  it("refuses to answer before host-core exists", async () => {
    const port = createVaultCryptoPort(() => null);
    await assert.rejects(port.createWrapKey({ accountId: "AAAA", deviceId: "device-1" }), /not available/);
    await assert.rejects(port.recoveryWrapPub("0P1Q-2R3S"), /not available/);
    await assert.rejects(port.clear({ scope: "signOut" }), /not available/);
  });

  it("refuses an answer that carries no wrapping key or no recovery recipient", async () => {
    for (const answer of [{}, { wrapPub: "" }, { wrapPub: 7 }, null]) {
      const { port } = rig({ recoveryWrapPub: answer });
      await assert.rejects(port.recoveryWrapPub("0P1Q-2R3S"), /did not answer/);
    }
    // host-core from before HC-11 answered `wrapPub` alone; the recipient is required now.
    const { port } = rig({ recoveryWrapPub: { wrapPub: WRAP_PUB } });
    await assert.rejects(port.recoveryWrapPub("0P1Q-2R3S"), /did not answer a recovery recipient/);
  });

  it("refuses malformed vault, wrap, credential, staged and rotation answers", async () => {
    const { port: emptyVault } = rig({ createVaultKey: {} });
    await assert.rejects(emptyVault.createVaultKey({ accountId: "AAAA" }), /vault id/);
    for (const wraps of [[], [{ recipient: "d", enc: "e", ct: "c" }], "nope", null]) {
      const { port } = rig({ wrapVaultKey: { wraps } });
      await assert.rejects(
        port.wrapVaultKey({
          accountId: "AAAA",
          vaultId: VAULT_ID,
          generation: 1,
          recipients: [{ recipient: "d", wrapPub: WRAP_PUB }],
        }),
        /host-core did not answer/,
      );
    }
    for (const answer of [{}, { epoch: -1 }, { epoch: "1" }, null]) {
      const { port } = rig({ setCredentials: answer });
      await assert.rejects(
        port.setCredentials({
          relayOrigin: "https://relay.example.com",
          accountId: "AAAA",
          deviceId: "device-1",
          accessToken: "token",
          expiresAt: 1,
        }),
        /credential epoch/,
      );
    }
    const { port: noStage } = rig({ stageRotation: {} });
    await assert.rejects(
      noStage.stageRotation({ accountId: "AAAA", oldVaultId: VAULT_ID, newGeneration: 2 }),
      /staged vault id/,
    );
    for (const outcome of ["staged", "", 3, null]) {
      const { port } = rig({ reconcileRotation: { outcome } });
      await assert.rejects(
        port.reconcileRotation({ chainVaultId: VAULT_ID, chainGeneration: 2 }),
        /rotation outcome/,
      );
    }
  });

  it("lets a host-core failure surface unchanged and never repeats its parameter", async () => {
    const failure = new Error("a recovery key is 32 bytes, not 31");
    const { port } = rig({ recoveryWrapPub: failure });
    await assert.rejects(port.recoveryWrapPub("0P1Q-2R3S"), (error: unknown) => error === failure);

    const tokenFailure = new Error("CONFIG_SYNC_INVALID: the relay access token is not a valid token");
    const { port: failing } = rig({ setCredentials: tokenFailure });
    await assert.rejects(
      failing.setCredentials({
        relayOrigin: "https://relay.example.com",
        accountId: "AAAA",
        deviceId: "device-1",
        accessToken: "TOKEN-THAT-MUST-NOT-ECHO",
        expiresAt: 1,
      }),
      (error: unknown) => {
        assert.equal(error, tokenFailure);
        assert.ok(error instanceof Error && !error.message.includes("TOKEN-THAT-MUST-NOT-ECHO"));
        return true;
      },
    );
  });
});
