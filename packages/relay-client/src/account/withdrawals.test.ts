import { describe, expect, it, vi } from "vitest";
import { BASE_TIME, identityFromDevice, TEST_ACCOUNT, TEST_ORIGIN, testDevice } from "../../test/account-harness.js";
import { encodeBase64Url } from "../protocol/encoding.js";
import { nodeCrypto } from "../protocol/node-crypto.js";
import { toStoredIdentity } from "./identity.js";
import { AccountDocuments, type AccountStorePort, emptyAccountDocument, memoryAccountStore } from "./store.js";
import { Withdrawals } from "./withdrawals.js";

const now = () => Date.parse(BASE_TIME);
const first = testDevice(2, "First").descriptor.deviceId;
const second = testDevice(3, "Second").descriptor.deviceId;
const subject = `relay:${TEST_ACCOUNT}:${first}`;
const scope = {
  accountId: TEST_ACCOUNT,
  genesisHash: encodeBase64Url(new Uint8Array(32)),
  identity: toStoredIdentity(identityFromDevice(testDevice(1, "Self"))),
};

function storeWithIdentity() {
  return memoryAccountStore({ ...emptyAccountDocument(TEST_ORIGIN, BASE_TIME), ...scope });
}

async function open(store: AccountStorePort = storeWithIdentity()) {
  const documents = new AccountDocuments(store, { relayOrigin: TEST_ORIGIN, now });
  await documents.load();
  return { documents, withdrawals: new Withdrawals(documents, nodeCrypto, now) };
}

describe("withdrawals", () => {
  it("retries the original bye across restart and ignores late acks after a new withdrawal", async () => {
    const store = storeWithIdentity();
    const { withdrawals } = await open(store);
    expect(withdrawals.list()).toEqual([]);
    await Promise.all([
      withdrawals.enqueue([first, first, second], "sharing_disabled"),
      withdrawals.enqueue([first], "signed_out"),
    ]);
    const [a, b] = withdrawals.list();
    expect(withdrawals.list()).toHaveLength(2);
    expect(a).toEqual({
      targetDeviceId: first, reason: "sharing_disabled", attempts: 0, createdAt: BASE_TIME,
      withdrawalId: expect.stringMatching(/^[A-Za-z0-9_-]{21}[AQgw]$/),
    });
    expect(b.withdrawalId).not.toBe(a.withdrawalId);
    expect(await withdrawals.attempt(second, a.withdrawalId)).toBe(false);
    expect(await withdrawals.attempt(first, a.withdrawalId)).toBe(true);
    const restarted = (await open(store)).withdrawals;
    expect(restarted.list()).toEqual([{ ...a, attempts: 1 }, b]);
    await restarted.ack(second, a.withdrawalId);
    await restarted.ack(first, a.withdrawalId);
    await restarted.enqueue([first], "signed_out");
    await restarted.ack(first, a.withdrawalId);
    expect(await restarted.attempt(first, a.withdrawalId)).toBe(false);
    expect((await open(store)).withdrawals.list()).toEqual([
      b, { ...a, reason: "signed_out", withdrawalId: expect.not.stringMatching(a.withdrawalId) },
    ]);
  });

  it("serializes duplicate deliveries and acknowledges only after cancellation and durable receipt", async () => {
    const store = storeWithIdentity();
    const { withdrawals } = await open(store);
    const started = Promise.withResolvers<void>();
    const cancelled = Promise.withResolvers<void>();
    const writing = Promise.withResolvers<void>();
    const persisted = Promise.withResolvers<void>();
    const write = store.write;
    store.write = async (document) => {
      writing.resolve();
      await persisted.promise;
      await write(document);
    };
    const cancel = vi.fn(async () => {
      started.resolve();
      await cancelled.promise;
    });
    const ack = vi.fn();
    const deliveries = [1, 2].map(() => withdrawals.receive(subject, "a", cancel).then(ack));
    await started.promise;
    expect(cancel).toHaveBeenCalledExactlyOnceWith(subject);
    expect(ack).not.toHaveBeenCalled();
    cancelled.resolve();
    await writing.promise;
    expect(ack).not.toHaveBeenCalled();
    persisted.resolve();
    await Promise.all(deliveries);
    expect(ack).toHaveBeenCalledTimes(2);
    const restarted = (await open(store)).withdrawals;
    await restarted.receive(subject, "a", cancel);
    await expect(restarted.receive(subject, "a", undefined)).rejects.toThrow();
    expect(cancel).toHaveBeenCalledTimes(1);
    await restarted.receive(`relay:${TEST_ACCOUNT}:${second}`, "a", cancel);
    expect(cancel).toHaveBeenCalledTimes(2);
  });

  it("does not remember a failed cancellation or receipt write and allows retries", async () => {
    const store = storeWithIdentity();
    const { withdrawals } = await open(store);
    const cancel = vi.fn(async () => {}).mockRejectedValueOnce(new Error("cancel failed"));
    await expect(withdrawals.receive(subject, "id", undefined)).rejects.toThrow();
    await expect(withdrawals.receive(subject, "id", cancel)).rejects.toThrow("cancel failed");
    vi.spyOn(store, "write").mockRejectedValueOnce(new Error("write failed"));
    await expect(withdrawals.receive(subject, "id", cancel)).rejects.toThrow("write failed");
    await withdrawals.receive(subject, "id", cancel);
    expect(cancel).toHaveBeenCalledTimes(3);
  });

  it("accepts only valid subjects and 1 to 128 URL-safe characters before cancelling", async () => {
    const { withdrawals } = await open();
    const cancel = vi.fn(async () => {});
    for (const id of ["", "a=", "a/", "a\n", "a".repeat(129)]) {
      await expect(withdrawals.receive(subject, id, cancel)).rejects.toThrow();
    }
    for (const invalid of ["local", `relay:other:${first}`, `${subject}:extra`, `relay:${TEST_ACCOUNT}:?`]) {
      await expect(withdrawals.receive(invalid, "id", cancel)).rejects.toThrow();
    }
    expect(cancel).not.toHaveBeenCalled();
    await withdrawals.receive(subject, "-_0aZ".repeat(25) + "abc", cancel);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("keeps the last 64 receipts across restarts", async () => {
    const store = storeWithIdentity();
    const { withdrawals } = await open(store);
    const cancel = vi.fn(async () => {});
    for (let id = 0; id < 65; id++) await withdrawals.receive(subject, String(id), cancel);
    const restarted = (await open(store)).withdrawals;
    await restarted.receive(subject, "1", cancel);
    await restarted.receive(subject, "64", cancel);
    expect(cancel).toHaveBeenCalledTimes(65);
    await restarted.receive(subject, "0", cancel);
    expect(cancel).toHaveBeenCalledTimes(66);
  });

  it.each([
    { accountId: encodeBase64Url(new Uint8Array(16).fill(1)) },
    { genesisHash: encodeBase64Url(new Uint8Array(32).fill(2)) },
    { identity: toStoredIdentity(identityFromDevice(testDevice(4, "Other"))) },
  ])("isolates outbox and receipts on a scope switch (%#)", async (change) => {
    const { documents, withdrawals } = await open();
    const cancel = vi.fn(async () => {});
    await withdrawals.enqueue([first], "signed_out");
    const [original] = withdrawals.list();
    await withdrawals.receive(subject, "id", cancel);
    await documents.update((document) => ({ ...document, ...change }));
    expect(withdrawals.list()).toEqual([]);
    expect(await withdrawals.attempt(first, original.withdrawalId)).toBe(false);
    await withdrawals.ack(first, original.withdrawalId);
    await withdrawals.enqueue([first], "sharing_disabled");
    await withdrawals.receive(`relay:${documents.current()?.accountId}:${first}`, "id", cancel);
    await documents.update((document) => ({ ...document, ...scope }));
    expect(withdrawals.list()).toEqual([original]);
    await withdrawals.receive(subject, "id", cancel);
    expect(cancel).toHaveBeenCalledTimes(2);
  });

  it("rejects in-flight and queued receipts if the pinned chain changes during cancellation", async () => {
    const { documents, withdrawals } = await open();
    const cancel = vi.fn(async () => {
      await documents.update((document) => ({ ...document, genesisHash: encodeBase64Url(new Uint8Array(32).fill(2)) }));
    });
    const results = await Promise.allSettled([
      withdrawals.receive(subject, "id", cancel), withdrawals.receive(subject, "id", cancel),
    ]);
    expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"]);
    expect(cancel).toHaveBeenCalledTimes(1);
    await withdrawals.receive(subject, "id", cancel);
    expect(cancel).toHaveBeenCalledTimes(2);
  });
});
