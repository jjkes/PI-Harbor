/*
 * Sealed document slots on the phone (android app design §3.4).
 *
 * The account document and the app's own settings are stored as JSON blobs that
 * `KeystoreModule` seals with an AES-256-GCM key that never leaves the Keystore.
 * JavaScript only ever sees plaintext before the call and ciphertext at rest, so
 * copying the app's data directory — the exact case `allowBackup="false"` also
 * blocks — yields nothing readable.
 *
 * The slot names are chosen by the caller; one alias per slot means corrupting
 * one document cannot make another unreadable. This file is the port and an
 * in-memory implementation only: the React Native binding lives in
 * `./documents-native`, so the Node-side tests never load the runtime (same split
 * as `./keystore` and `./keystore-native`).
 */

/** The port: three operations, all keyed by a caller-chosen slot name. */
export interface DocumentSlotPort {
  put(name: string, json: string): Promise<void>;
  /** `null` when the slot is empty or the sealed bytes can no longer be opened. */
  get(name: string): Promise<string | null>;
  delete(name: string): Promise<void>;
}

/** An in-memory port for tests and for a Metro-only session. */
export function memoryDocuments(initial: Readonly<Record<string, string>> = {}): DocumentSlotPort {
  const slots = new Map<string, string>(Object.entries(initial));
  return {
    put: async (name, json) => {
      slots.set(name, json);
    },
    get: async (name) => slots.get(name) ?? null,
    delete: async (name) => {
      slots.delete(name);
    },
  };
}
