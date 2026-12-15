/*
 * The account's vault-crypto port (detailed design §6.7, §6.8, task DM-03).
 *
 * Every method maps to one private host-core RPC under `configSync.account.`
 * (§6.8); a caller cannot choose the method name. All derivations, sealing,
 * unwrapping, rotation and rollback state live in host-core, which owns the
 * secrets and is the only place that clamps an X25519 scalar or touches a
 * vault key. Main passes parameters through and returns the public half.
 *
 * A recovery key travels into this port and out of it only as an argument: it
 * is never logged, never stored in Main, and never part of a returned value.
 * Answers are shape-checked before anyone acts on them, and a refusal never
 * echoes a parameter, a token or a key.
 */
import type { HostProcess } from "../host-process";

/** The slice of the host-process handle this module needs. */
export type AccountHost = {
  isAvailable: () => boolean;
  call: (method: string, params?: unknown, timeoutMs?: number) => Promise<unknown>;
};

/** One recipient of a wrapped vault key (§6.7): a device id or `recovery-<fp>`. */
export interface VaultWrapRecipient {
  recipient: string;
  /** The recipient's X25519 wrapping public key, base64url. */
  wrapPub: string;
}

/** One sealed vault key as host-core answers it (§6.7). Public ciphertext only. */
export interface VaultKeyWrap {
  recipient: string;
  enc: string;
  ct: string;
  ctHash: string;
}

/** The recovery wrapping public key plus the recipient id it is addressed by. */
export interface RecoveryWrapTarget {
  wrapPub: string;
  /** `recovery-` plus the first twelve Crockford characters of SHA-256(wrapPub). */
  recipient: string;
}

export type VaultConfigureMode = "create" | "join";
export type VaultClearScope = "signOut" | "removed" | "superseded";
export type VaultRotationOutcome = "committed" | "aborted" | "none";

/** What Main can ask host-core for, in the shape the account flow wants. */
export interface VaultCryptoPort {
  /** `configSync.account.createWrapKey`: the device's wrapping public key, base64url. Idempotent. */
  createWrapKey(input: { accountId: string; deviceId: string }): Promise<string>;
  /** `configSync.account.recoveryWrapPub`: the recovery key's wrapping public key and recipient. */
  recoveryWrapPub(recoveryKey: string): Promise<RecoveryWrapTarget>;
  /** `configSync.account.createVaultKey`: a fresh vault id; the key stays in host-core. */
  createVaultKey(input: { accountId: string }): Promise<{ vaultId: string }>;
  /** `configSync.account.wrapVaultKey`: one HPKE seal per recipient. */
  wrapVaultKey(input: {
    accountId: string;
    vaultId: string;
    generation: number;
    recipients: VaultWrapRecipient[];
  }): Promise<{ wraps: VaultKeyWrap[] }>;
  /** `configSync.account.unwrapVaultKey`: opens one wrap and stores the key in host-core. */
  unwrapVaultKey(input: {
    accountId: string;
    vaultId: string;
    generation: number;
    recipient: string;
    enc: string;
    ct: string;
    recoveryKey?: string;
  }): Promise<void>;
  /** `configSync.account.setCredentials`: replaces the in-memory relay credential (§6.6). */
  setCredentials(input: {
    relayOrigin: string;
    accountId: string;
    deviceId: string;
    accessToken: string;
    /** Unix seconds; only used by host-core to remind Main to refresh. */
    expiresAt: number;
  }): Promise<{ epoch: number }>;
  /** `configSync.account.configure`: switches the active backend to an account vault (§6.5). */
  configure(input: {
    relayOrigin: string;
    accountId: string;
    deviceId: string;
    vaultId: string;
    generation: number;
    mode: VaultConfigureMode;
  }): Promise<void>;
  /** `configSync.account.clear`: drops the account namespace, credential and vault keys. */
  clear(input: { scope: VaultClearScope; vaultId?: string }): Promise<void>;
  /** `configSync.account.resolveRollback`: §6.9, remote or local wins. */
  resolveRollback(input: { choice: "remote" | "local" }): Promise<void>;
  /** `configSync.account.observePeerHead`: §6.9 fork observation from a peer handshake. */
  observePeerHead(input: { peerDeviceId: string; vaultId: string; revisionId: string }): Promise<void>;
  /** `configSync.account.markRotationPending`: §6.10, closes the upload gate. */
  markRotationPending(input: { vaultId: string }): Promise<void>;
  /** `configSync.account.stageRotation`: §6.10, stages the next vault key. */
  stageRotation(input: {
    accountId: string;
    oldVaultId: string;
    newGeneration: number;
  }): Promise<{ stagedVaultId: string }>;
  /** `configSync.account.reconcileRotation`: §6.10, settles a staged rotation. */
  reconcileRotation(input: {
    chainVaultId: string;
    chainGeneration: number;
  }): Promise<{ outcome: VaultRotationOutcome }>;
}

const RPC_PREFIX = "configSync.account.";

export function createVaultCryptoPort(host: () => AccountHost | null): VaultCryptoPort {
  const required = (): AccountHost => {
    const current = host();
    if (current === null || !current.isAvailable()) {
      throw new Error("host-core is not available");
    }
    return current;
  };
  const rpc = (method: string, params: unknown): Promise<unknown> =>
    required().call(`${RPC_PREFIX}${method}`, params);

  return {
    async createWrapKey(input) {
      return wrapPubOf(await rpc("createWrapKey", input));
    },
    async recoveryWrapPub(recoveryKey) {
      // The key is validated for shape by host-core; a wrong length comes back as
      // its own error rather than being guessed at here.
      const answer = await rpc("recoveryWrapPub", { recoveryKey });
      return {
        wrapPub: textOf(answer, "wrapPub", "a wrapping public key"),
        recipient: textOf(answer, "recipient", "a recovery recipient"),
      };
    },
    async createVaultKey(input) {
      const answer = await rpc("createVaultKey", input);
      return { vaultId: textOf(answer, "vaultId", "a vault id") };
    },
    async wrapVaultKey(input) {
      const answer = await rpc("wrapVaultKey", input);
      const wraps = (answer as { wraps?: unknown } | null)?.wraps;
      if (!Array.isArray(wraps) || wraps.length === 0) {
        throw new Error("host-core did not answer wrapped vault keys");
      }
      return { wraps: wraps.map((entry) => wrapOf(entry)) };
    },
    async unwrapVaultKey(input) {
      await rpc("unwrapVaultKey", input);
    },
    async setCredentials(input) {
      const answer = await rpc("setCredentials", input);
      const epoch = (answer as { epoch?: unknown } | null)?.epoch;
      if (typeof epoch !== "number" || !Number.isInteger(epoch) || epoch < 0) {
        throw new Error("host-core did not answer a credential epoch");
      }
      return { epoch };
    },
    async configure(input) {
      await rpc("configure", input);
    },
    async clear(input) {
      await rpc("clear", input);
    },
    async resolveRollback(input) {
      await rpc("resolveRollback", input);
    },
    async observePeerHead(input) {
      await rpc("observePeerHead", input);
    },
    async markRotationPending(input) {
      await rpc("markRotationPending", input);
    },
    async stageRotation(input) {
      const answer = await rpc("stageRotation", input);
      return { stagedVaultId: textOf(answer, "stagedVaultId", "a staged vault id") };
    },
    async reconcileRotation(input) {
      const answer = await rpc("reconcileRotation", input);
      const outcome = (answer as { outcome?: unknown } | null)?.outcome;
      if (outcome !== "committed" && outcome !== "aborted" && outcome !== "none") {
        throw new Error("host-core did not answer a rotation outcome");
      }
      return { outcome };
    },
  };
}

/** The `wrapPub` of an answer, refusing anything that is not a non-empty string. */
function wrapPubOf(answer: unknown): string {
  return textOf(answer, "wrapPub", "a wrapping public key");
}

/** One named non-empty string field of an answer; the error names the field, never the value. */
function textOf(answer: unknown, field: string, what: string): string {
  const value = (answer as Record<string, unknown> | null)?.[field];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`host-core did not answer ${what}`);
  }
  return value;
}

/** One sealed entry, copied field by field so no extra answer field leaks out. */
function wrapOf(entry: unknown): VaultKeyWrap {
  const record = entry as Record<string, unknown> | null;
  const recipient = record?.recipient;
  const enc = record?.enc;
  const ct = record?.ct;
  const ctHash = record?.ctHash;
  if (
    typeof recipient !== "string" ||
    recipient.length === 0 ||
    typeof enc !== "string" ||
    enc.length === 0 ||
    typeof ct !== "string" ||
    ct.length === 0 ||
    typeof ctHash !== "string" ||
    ctHash.length === 0
  ) {
    throw new Error("host-core did not answer a complete wrapped vault key");
  }
  return { recipient, enc, ct, ctHash };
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
