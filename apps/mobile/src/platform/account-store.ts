import type { AccountDocument, AccountStorePort } from "@pi-harbor/relay-client/account";
import { encodeBase64Url } from "@pi-harbor/relay-client/protocol";

import { nobleCrypto } from "./crypto-noble";
import type { DocumentSlotPort } from "./documents";

/** Keep the original build's sealed slots intact if a later build changes origin. */
export function relayDocumentSlots(documents: DocumentSlotPort, origin: string): DocumentSlotPort {
  const scope = encodeBase64Url(nobleCrypto.sha256(new TextEncoder().encode(origin)));
  const slot = (name: string) => `${name}:${scope}`;
  return {
    get: name => documents.get(slot(name)),
    put: (name, json) => documents.put(slot(name), json),
    delete: name => documents.delete(slot(name)),
  };
}

/*
 * The account document on the phone (android app design §3.4, detailed design
 * §3.5). The relay client asks for a `read`/`write` pair; the sealed slot does
 * the rest, so this file is deliberately small: it names the slot and keeps the
 * JSON boundary in one place.
 *
 * It validates nothing. The account client already checks the stored document
 * against `account.v1` and its relay origin on load, and a second schema here
 * would become a second source of truth that drifts from the first. What this
 * adapter does own is the "unreadable slot means signed out" rule: a document
 * that is not JSON at all cannot be checked by anyone, so it is reported as
 * absent and the owner wipes the slot.
 */

/** The slot name the account client's document lives in. */
export const ACCOUNT_DOCUMENT_SLOT = "account";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type AccountStoreOptions = {
  /** Diagnostics for a slot that had to be discarded; never called with content. */
  readonly log?: (message: string) => void;
};

/**
 * An `AccountStorePort` over sealed document slots.
 *
 * A parse failure returns `null` rather than throwing: the app then starts
 * signed out, which is the recovery the design asks for (a new device, an
 * invalidated key, a restored backup). The schema check stays in the account
 * client, so a document that parses but is not `account.v1` still surfaces
 * there as an error the owner can act on.
 */
export function sealedAccountStore(documents: DocumentSlotPort, options: AccountStoreOptions = {}): AccountStorePort {
  const log = options.log ?? ((): void => undefined);

  return {
    async read() {
      const raw = await documents.get(ACCOUNT_DOCUMENT_SLOT);
      if (raw === null) return null;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        log("the stored account document is not JSON; treating this device as signed out");
        return null;
      }
      if (!isRecord(parsed)) {
        log("the stored account document is not an object; treating this device as signed out");
        return null;
      }
      return parsed as unknown as AccountDocument;
    },

    async write(document) {
      await documents.put(ACCOUNT_DOCUMENT_SLOT, JSON.stringify(document));
    },
  };
}

/** Wipes the identity on this device: sign-out, or a document the client rejected. */
export async function clearAccountDocument(documents: DocumentSlotPort): Promise<void> {
  await documents.delete(ACCOUNT_DOCUMENT_SLOT);
}
