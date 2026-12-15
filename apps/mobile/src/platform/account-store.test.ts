import { emptyAccountDocument } from "@pi-harbor/relay-client/account";
import { describe, expect, it } from "vitest";

import { ACCOUNT_DOCUMENT_SLOT, clearAccountDocument, sealedAccountStore } from "./account-store";
import { memoryDocuments } from "./documents";

/*
 * T-MC-17's storage half (android app design §3.4): the account document is one
 * sealed slot, an unreadable slot is a signed-out device rather than a crash,
 * and the schema stays owned by the account client.
 */

const RELAY = "https://relay.example.com";
const NOW = "2026-12-01T00:00:00.000Z";

function fixture() {
  return emptyAccountDocument(RELAY, NOW);
}

describe("the sealed account store", () => {
  it("reports a device with no slot as having no document", async () => {
    const store = sealedAccountStore(memoryDocuments());
    await expect(store.read()).resolves.toBeNull();
  });

  it("round-trips the document through the slot", async () => {
    const documents = memoryDocuments();
    const store = sealedAccountStore(documents);
    const document = { ...fixture(), email: "owner@example.com" };

    await store.write(document);

    // The slot holds JSON, which is what the native side seals; nothing else is
    // appended, so a reader never sees a second encoding.
    expect(JSON.parse((await documents.get(ACCOUNT_DOCUMENT_SLOT)) ?? "")).toEqual(document);
    await expect(store.read()).resolves.toEqual(document);
  });

  it("treats a slot that is not JSON as signed out, and says why", async () => {
    const logged: string[] = [];
    const store = sealedAccountStore(memoryDocuments({ [ACCOUNT_DOCUMENT_SLOT]: "\u0000not json" }), {
      log: (message) => logged.push(message),
    });

    await expect(store.read()).resolves.toBeNull();
    expect(logged).toHaveLength(1);
    // The diagnostic names the situation, never the content of the slot.
    expect(logged[0]).toContain("signed out");
    expect(logged[0]).not.toContain("not json");
  });

  it("treats a slot holding a non-object as signed out", async () => {
    const logged: string[] = [];
    const store = sealedAccountStore(memoryDocuments({ [ACCOUNT_DOCUMENT_SLOT]: "[]" }), {
      log: (message) => logged.push(message),
    });

    await expect(store.read()).resolves.toBeNull();
    expect(logged).toHaveLength(1);
  });

  it("leaves the account.v1 check to the account client", async () => {
    // A document that parses but is not account.v1 is returned as-is: the client
    // owns the schema and rejects it with a RELAY_INTERNAL error.
    const store = sealedAccountStore(memoryDocuments({ [ACCOUNT_DOCUMENT_SLOT]: '{"v":99}' }));
    await expect(store.read()).resolves.toEqual({ v: 99 });
  });

  it("wipes the identity when the owner clears the document", async () => {
    const documents = memoryDocuments();
    const store = sealedAccountStore(documents);
    await store.write(fixture());

    await clearAccountDocument(documents);

    await expect(store.read()).resolves.toBeNull();
  });
});
