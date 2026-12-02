/*
 * The account's vault-crypto port (detailed design §6.7, task DM-03).
 *
 * P2 needs two calls: the device's wrapping public key and the recovery key's.
 * Both derivations run in host-core, which owns the secrets and is the only place
 * that clamps an X25519 scalar; Main passes parameters through and returns the
 * public half. Sealing, unwrapping, rotation and rollback arrive in P5.
 *
 * The recovery key travels into this port and out of it only as an argument: it is
 * never logged, never stored in Main, and never part of a returned value.
 */
import type { HostProcess } from "../host-process";

/** The slice of the host-process handle this module needs. */
export type AccountHost = {
  isAvailable: () => boolean;
  call: (method: string, params?: unknown, timeoutMs?: number) => Promise<unknown>;
};

/** What Main can ask host-core for in P2, in the shape the account flow wants. */
export interface VaultCryptoPort {
  /** `account.createWrapKey`: the device's wrapping public key, base64url. Idempotent. */
  createWrapKey(input: { accountId: string; deviceId: string }): Promise<string>;
  /** `account.recoveryWrapPub`: the recovery key's wrapping public key, base64url. */
  recoveryWrapPub(recoveryKey: string): Promise<string>;
}

export function createVaultCryptoPort(host: () => AccountHost | null): VaultCryptoPort {
  const required = (): AccountHost => {
    const current = host();
    if (current === null || !current.isAvailable()) {
      throw new Error("host-core is not available");
    }
    return current;
  };

  return {
    async createWrapKey(input) {
      return wrapPubOf(await required().call("account.createWrapKey", input));
    },
    async recoveryWrapPub(recoveryKey) {
      // The key is validated for shape by host-core; a wrong length comes back as
      // its own error rather than being guessed at here.
      return wrapPubOf(await required().call("account.recoveryWrapPub", { recoveryKey }));
    },
  };
}

/** The `wrapPub` of an answer, refusing anything that is not a non-empty string. */
function wrapPubOf(answer: unknown): string {
  const wrapPub = (answer as { wrapPub?: unknown } | null)?.wrapPub;
  if (typeof wrapPub !== "string" || wrapPub.length === 0) {
    throw new Error("host-core did not answer a wrapping public key");
  }
  return wrapPub;
}

/** Adapt a `HostProcess` getter to the port's narrower view. */
export function hostProcessAccountHost(getHost: () => HostProcess | null): () => AccountHost | null {
  return () => {
    const host = getHost();
    if (host === null) return null;
    return {
      isAvailable: () => host.isAvailable(),
      call: (method, params, timeoutMs) => host.call(method, params, timeoutMs),
    };
  };
}
