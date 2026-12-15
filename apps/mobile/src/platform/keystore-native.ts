import { NativeModules } from "react-native";

import { fromBase64, toBase64 } from "./base64";
import type { KeystoreBridge } from "./keystore";

/*
 * The JavaScript side of the Android Keystore bridge (android app design §3.4,
 * `KeystoreModule.kt`). Bytes cross the bridge as base64 because the React Native
 * bridge has no Uint8Array; key material never crosses at all — the native side
 * only ever returns AES-GCM ciphertext.
 *
 * When the module is absent (a Metro-only session, a test, or a platform that is
 * not Android) `available()` is false, which makes the account layer refuse to
 * sign in instead of pretending to protect the identity (T-MC-17).
 */

type NativeKeystoreModule = {
  isAvailable(): Promise<boolean>;
  seal(name: string, plaintextBase64: string): Promise<string>;
  open(name: string, sealedBase64: string): Promise<string | null>;
};

const MODULE_NAME = "KeystoreModule";

function nativeModule(): NativeKeystoreModule | null {
  const candidate = (NativeModules as Record<string, unknown>)[MODULE_NAME];
  if (typeof candidate !== "object" || candidate === null) return null;
  return candidate as NativeKeystoreModule;
}

export const nativeKeystore: KeystoreBridge = {
  async available() {
    const module = nativeModule();
    if (module === null) return false;
    try {
      return await module.isAvailable();
    } catch {
      return false;
    }
  },

  async seal(name, plaintext) {
    const module = nativeModule();
    if (module === null) throw new Error("the Android Keystore module is not available");
    const sealed = await module.seal(name, toBase64(plaintext));
    const bytes = fromBase64(sealed);
    if (bytes === null) throw new Error("the Android Keystore returned malformed base64");
    return bytes;
  },

  async open(name, sealed) {
    const module = nativeModule();
    if (module === null) return null;
    try {
      const plaintext = await module.open(name, toBase64(sealed));
      return plaintext === null ? null : fromBase64(plaintext);
    } catch {
      // An invalidated key cannot open old bytes: that is a re-login, not a crash.
      return null;
    }
  },
};
