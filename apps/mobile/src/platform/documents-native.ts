import { NativeModules } from "react-native";

import type { DocumentSlotPort } from "./documents";

/*
 * The React Native binding for sealed document slots (android app design §3.4).
 *
 * `putDocument`/`getDocument`/`deleteDocument` are `KeystoreModule` methods: the
 * native side seals the JSON with an AES-256-GCM key that never leaves the
 * Keystore, so the phone's data directory only ever holds ciphertext. Keeping the
 * binding here rather than in `./documents` is what lets the Node-side tests
 * import the port without loading the React Native runtime.
 */

type NativeDocumentModule = {
  putDocument(name: string, json: string): Promise<null>;
  getDocument(name: string): Promise<string | null>;
  deleteDocument(name: string): Promise<null>;
};

const MODULE_NAME = "KeystoreModule";

function nativeModule(): NativeDocumentModule | null {
  const candidate = (NativeModules as Record<string, unknown>)[MODULE_NAME];
  if (typeof candidate !== "object" || candidate === null) return null;
  return candidate as NativeDocumentModule;
}

/**
 * The bridge the app uses. Without the native module (a Metro-only session, a
 * non-Android platform) no document can be saved and none is found, which is the
 * state of a fresh install: the app signs in again instead of pretending it still
 * holds an identity.
 */
export const nativeDocuments: DocumentSlotPort = {
  async put(name, json) {
    const module = nativeModule();
    if (module === null) throw new Error("the Android Keystore module is not available");
    await module.putDocument(name, json);
  },

  async get(name) {
    const module = nativeModule();
    if (module === null) return null;
    try {
      return await module.getDocument(name);
    } catch {
      // An unreadable slot is a signed-out app, not a crash on launch.
      return null;
    }
  },

  async delete(name) {
    const module = nativeModule();
    if (module === null) return;
    await module.deleteDocument(name);
  },
};
