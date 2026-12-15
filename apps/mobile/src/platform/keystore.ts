import type { SecretProtector } from "@pi-harbor/relay-client/account";

/*
 * The Android Keystore boundary (android app design §3.4).
 *
 * The device signing key, the Noise key and the refresh token are sealed with an
 * AES-256-GCM key that lives inside the Android Keystore (StrongBox when the
 * device has it). The key material never reaches JavaScript, so this module only
 * describes the Kotlin bridge (`KeystoreModule`) and adapts it to the account
 * client's protector port.
 *
 * Unlike Desktop, the app never degrades to a weaker protector: a phone is easy
 * to lose, so a device without a usable Keystore refuses to sign in (§3.4,
 * T-MC-17).
 */
export interface KeystoreBridge {
  /** True when a Keystore-backed AES-256-GCM key can be created or loaded. */
  available(): Promise<boolean>;
  /** Seals `plaintext` under the key named `name`; the AAD binds the purpose. */
  seal(name: string, plaintext: Uint8Array): Promise<Uint8Array>;
  /** Returns `null` when `sealed` cannot be opened under `name`. */
  open(name: string, sealed: Uint8Array): Promise<Uint8Array | null>;
}

/**
 * The protector the account client uses. `protection` is always `"os"`: this
 * adapter is only built after `available()` returned true, and a Keystore that
 * disappears mid-session surfaces as a failed unprotect (`null`), which the
 * account client turns into a re-login.
 */
export function keystoreSecretProtector(bridge: KeystoreBridge): SecretProtector {
  return {
    protection: "os",
    protect(name, plaintext) {
      return bridge.seal(name, plaintext);
    },
    async unprotect(name, sealed) {
      try {
        return await bridge.open(name, sealed);
      } catch {
        // A rotated or removed key is indistinguishable from a wrong AAD here.
        return null;
      }
    },
  };
}
