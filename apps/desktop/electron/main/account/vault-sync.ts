/*
 * Account vault sync orchestration for Main (detailed design §5.4, §6.8, §6.9,
 * §6.11; tasks DM-03/P5 and UI-08 Main side).
 *
 * The account service (§3.13) knows nothing about config sync, so the three
 * channels it has no method for are orchestrated here:
 *
 * - `setVaultSync` switches the active sync backend. An existing account
 *   namespace only has to be unpaused (or switched back from S3 with stored
 *   vault information); a first enable creates the vault key, wraps it for
 *   every vault recipient and asks host-core to configure `create`.
 * - `resolveVaultRollback` forwards the user's choice (§6.9) to host-core.
 * - `dismissAlert` is stored in the controller's dismissed-alerts file; this
 *   module only reads the sync state that the mapping projects.
 *
 * The relay access token is pushed to host-core's in-memory credential slot
 * (§6.6) on every `onAccessToken` event, and re-pushed after a host-core
 * restart. The token is kept in memory only so it can be re-pushed; it is never
 * logged, stored or part of a returned view.
 */
import type { ConfigSyncState } from "@pi-harbor/shared";
import type {
  VaultCryptoPort,
  VaultKeyWrap,
  VaultWrapRecipient,
} from "./vault-crypto-port";

/** The vault generation a freshly created vault starts at (§6.10). */
export const INITIAL_VAULT_GENERATION = 1;

/** One trusted device as the creation plan reads it (detailed design §3.3). */
export interface VaultSyncAccountDevice {
  readonly descriptor: { readonly deviceId: string; readonly wrapPub?: string | null };
  readonly vaultAccess: boolean;
}

/** The slice of `AccountSnapshot` this module reads. */
export interface VaultSyncAccountSnapshot {
  readonly state: string;
  readonly accountId: string | null;
  readonly deviceId: string | null;
  readonly trust: { readonly devices: ReadonlyMap<string, VaultSyncAccountDevice> } | null;
}

export interface VaultCreationPlan {
  readonly accountId: string;
  readonly deviceId: string;
  readonly recipients: VaultWrapRecipient[];
}

/**
 * Pure recipient plan for a first enable (overview design §10, detailed design
 * §6.7): this device, every other trusted device with vault access and a
 * wrapping key, and the active recovery key when Main holds one. Devices are
 * ordered by id so the wrap order and the resulting object are deterministic.
 */
export function planVaultCreation(input: {
  snapshot: VaultSyncAccountSnapshot | null;
  selfWrapPub: string;
  recovery?: VaultWrapRecipient | undefined;
}): VaultCreationPlan {
  const { snapshot } = input;
  if (
    snapshot === null ||
    snapshot.state !== "trusted" ||
    snapshot.accountId === null ||
    snapshot.deviceId === null
  ) {
    throw vaultError("CONFLICT", "vault sync needs a trusted account on this device");
  }
  if (input.selfWrapPub.length === 0) {
    throw vaultError("INTERNAL", "this device has no wrapping public key");
  }
  const recipients: VaultWrapRecipient[] = [
    { recipient: snapshot.deviceId, wrapPub: input.selfWrapPub },
  ];
  const devices = snapshot.trust?.devices;
  if (devices !== undefined) {
    const peers: VaultWrapRecipient[] = [];
    for (const device of devices.values()) {
      const deviceId = device.descriptor.deviceId;
      const wrapPub = device.descriptor.wrapPub ?? null;
      if (deviceId === snapshot.deviceId || device.vaultAccess !== true) continue;
      if (typeof wrapPub !== "string" || wrapPub.length === 0) continue;
      peers.push({ recipient: deviceId, wrapPub });
    }
    peers.sort((left, right) => left.recipient.localeCompare(right.recipient));
    recipients.push(...peers);
  }
  const recovery = input.recovery;
  if (recovery !== undefined && recovery.recipient.length > 0 && recovery.wrapPub.length > 0) {
    recipients.push({ recipient: recovery.recipient, wrapPub: recovery.wrapPub });
  }
  return { accountId: snapshot.accountId, deviceId: snapshot.deviceId, recipients };
}

export type VaultSyncLogEntry = {
  level: "info" | "warn" | "error";
  message: string;
  event: string;
  data?: Record<string, unknown>;
};

export interface VaultSync {
  /** P-12/P-13: enable or pause the active account vault backend. */
  setEnabled(enabled: boolean, snapshot: VaultSyncAccountSnapshot | null): Promise<void>;
  /** §6.9: forwards the user's rollback choice to host-core. */
  resolveRollback(choice: "remote" | "local"): Promise<void>;
  /** §6.6: pushes a fresh access token to host-core's credential slot. */
  credentialsChanged(
    event: { token: string; expiresAt: string },
    identity: { accountId: string; deviceId: string },
  ): Promise<void>;
  /** T-DM-12: re-pushes the last token after host-core restarted. */
  repushCredentials(): Promise<void>;
  /** §5.9 sign-out: `configSync.account.clear { scope: "signOut" }`. */
  signedOut(): Promise<void>;
  /** §5.9 removed: `configSync.account.clear { scope: "removed" }`. */
  deviceRemoved(): Promise<void>;
  /** Re-reads `configSync.getState`; never throws. */
  refresh(): Promise<void>;
  /** The last sync state read, or `null` when it is unknown (mapping falls back to off). */
  view(): ConfigSyncState | null;
  dispose(): void;
}

export interface VaultSyncOptions {
  readonly relayOrigin: string | null;
  readonly vaultCrypto: VaultCryptoPort;
  readonly callHost: (method: string, params?: unknown) => Promise<unknown>;
  readonly log?: (entry: VaultSyncLogEntry) => void;
}

/** In-memory credential pushed to host-core; never logged or persisted. */
type CachedCredential = {
  readonly relayOrigin: string;
  readonly accountId: string;
  readonly deviceId: string;
  readonly accessToken: string;
  readonly expiresAt: number;
};

export function createVaultSync(options: VaultSyncOptions): VaultSync {
  const log = (entry: VaultSyncLogEntry): void => options.log?.(entry);
  let lastState: ConfigSyncState | null = null;
  let credential: CachedCredential | null = null;
  let disposed = false;

  function requireRelayOrigin(): string {
    if (options.relayOrigin === null) {
      throw vaultError("RELAY_NOT_CONFIGURED", "this build carries no relay origin");
    }
    return options.relayOrigin;
  }

  async function readState(): Promise<ConfigSyncState | null> {
    const answer = await options.callHost("configSync.getState");
    if (typeof answer !== "object" || answer === null) {
      log({
        level: "warn",
        message: "host-core did not answer the config sync state",
        event: "account.vaultSyncStateInvalid",
      });
      return null;
    }
    return answer as ConfigSyncState;
  }

  async function refresh(): Promise<void> {
    if (disposed) return;
    try {
      lastState = await readState();
    } catch (error) {
      lastState = null;
      log({
        level: "warn",
        message: "config sync state is unavailable",
        event: "account.vaultSyncStateUnavailable",
        data: { message: describe(error) },
      });
    }
  }

  async function push(current: CachedCredential): Promise<void> {
    try {
      const { epoch } = await options.vaultCrypto.setCredentials({
        relayOrigin: current.relayOrigin,
        accountId: current.accountId,
        deviceId: current.deviceId,
        accessToken: current.accessToken,
        expiresAt: current.expiresAt,
      });
      log({
        level: "info",
        message: "relay access token pushed to host-core",
        event: "account.vaultCredentialsPushed",
        data: { epoch },
      });
    } catch (error) {
      // The host-core message never repeats the token; only its message is logged.
      log({
        level: "warn",
        message: "pushing the relay access token to host-core failed",
        event: "account.vaultCredentialsFailed",
        data: { message: describe(error) },
      });
    }
  }

  async function clear(scope: "signOut" | "removed"): Promise<void> {
    credential = null;
    try {
      await options.vaultCrypto.clear({ scope });
    } catch (error) {
      log({
        level: "error",
        message: "clearing the account vault state failed",
        event: "account.vaultClearFailed",
        data: { scope, message: describe(error) },
      });
    }
    await refresh();
  }

  async function enable(snapshot: VaultSyncAccountSnapshot | null): Promise<void> {
    const relayOrigin = requireRelayOrigin();
    const state = await readState();
    if (state === null) {
      throw vaultError("INTERNAL", "host-core did not answer the config sync state");
    }
    const account = state.account;
    const vaultId = typeof account?.vaultId === "string" ? account.vaultId : "";
    if (vaultId.length > 0) {
      // The account namespace already exists: switch the backend back from S3
      // with the stored vault, or simply unpause it (§6.5, §6.8, §6.11).
      const identity = requireIdentity(snapshot);
      const generation = account?.generation;
      if (typeof generation !== "number" || !Number.isInteger(generation) || generation < 1) {
        throw vaultError("INTERNAL", "host-core did not report the vault generation");
      }
      if (state.backend === "s3") {
        await options.vaultCrypto.configure({
          relayOrigin,
          accountId: identity.accountId,
          deviceId: identity.deviceId,
          vaultId,
          generation,
          mode: "join",
        });
      } else if (state.paused === true) {
        await options.callHost("configSync.pause", { paused: false });
      }
      await refresh();
      return;
    }
    await createFirstVault(relayOrigin, snapshot);
  }

  /**
   * First enable (overview design §10, detailed design §6.7): create the vault
   * key, wrap it for every recipient, then switch host-core to the account
   * backend in `create` mode. Signing and uploading the wrap objects plus the
   * first `vault.set` belongs to relay-client's vault flow (§6.10), which is
   * not built yet: the gaps are logged and reported rather than answered as
   * success.
   */
  async function createFirstVault(
    relayOrigin: string,
    snapshot: VaultSyncAccountSnapshot | null,
  ): Promise<void> {
    const identity = requireIdentity(snapshot);
    const { vaultId } = await options.vaultCrypto.createVaultKey({ accountId: identity.accountId });
    const selfWrapPub = await options.vaultCrypto.createWrapKey({
      accountId: identity.accountId,
      deviceId: identity.deviceId,
    });
    const plan = planVaultCreation({ snapshot, selfWrapPub });
    const { wraps } = await options.vaultCrypto.wrapVaultKey({
      accountId: plan.accountId,
      vaultId,
      generation: INITIAL_VAULT_GENERATION,
      recipients: plan.recipients,
    });
    const pending = wraps.map((wrap: VaultKeyWrap) => wrap.recipient);
    log({
      level: "warn",
      message: "vault wraps are not signed or uploaded yet; the first vault.set is pending",
      event: "account.vaultSyncWrapPending",
      data: { wraps: pending.length },
    });
    await options.vaultCrypto.configure({
      relayOrigin,
      accountId: plan.accountId,
      deviceId: plan.deviceId,
      vaultId,
      generation: INITIAL_VAULT_GENERATION,
      mode: "create",
    });
    await refresh();
    throw vaultError(
      "CONFIG_SYNC_UNSUPPORTED",
      "the signed vault wraps and the first vault.set are not uploaded yet, so vault sync is not active",
    );
  }

  return {
    async setEnabled(enabled, snapshot) {
      if (disposed) throw vaultError("INTERNAL", "the vault sync coordinator is disposed");
      if (!enabled) {
        await options.callHost("configSync.pause", { paused: true });
        await refresh();
        return;
      }
      await enable(snapshot);
    },
    async resolveRollback(choice) {
      if (disposed) throw vaultError("INTERNAL", "the vault sync coordinator is disposed");
      await options.vaultCrypto.resolveRollback({ choice });
      await refresh();
    },
    async credentialsChanged(event, identity) {
      if (disposed || options.relayOrigin === null) return;
      const expiresAt = expiresAtSeconds(event.expiresAt);
      if (expiresAt === null) {
        log({
          level: "warn",
          message: "the relay access token has no usable expiry; host-core was not given it",
          event: "account.vaultCredentialsInvalid",
        });
        return;
      }
      const current: CachedCredential = {
        relayOrigin: options.relayOrigin,
        accountId: identity.accountId,
        deviceId: identity.deviceId,
        accessToken: event.token,
        expiresAt,
      };
      credential = current;
      await push(current);
    },
    async repushCredentials() {
      if (disposed || credential === null) return;
      await push(credential);
    },
    async signedOut() {
      await clear("signOut");
    },
    async deviceRemoved() {
      await clear("removed");
    },
    refresh,
    view: () => lastState,
    dispose() {
      disposed = true;
      credential = null;
      lastState = null;
    },
  };
}

function requireIdentity(snapshot: VaultSyncAccountSnapshot | null): {
  accountId: string;
  deviceId: string;
} {
  if (snapshot === null || snapshot.accountId === null || snapshot.deviceId === null) {
    throw vaultError("CONFLICT", "vault sync needs a signed-in account on this device");
  }
  return { accountId: snapshot.accountId, deviceId: snapshot.deviceId };
}

/** ISO timestamp to unix seconds, the unit host-core's credential slot keeps (§6.6). */
function expiresAtSeconds(expiresAt: string): number | null {
  const parsed = Date.parse(expiresAt);
  if (!Number.isFinite(parsed)) return null;
  return Math.floor(parsed / 1_000);
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** An IPC-safe failure whose message never repeats a parameter. */
function vaultError(code: string, message: string): Error {
  return Object.assign(new Error(message), { errorCode: code });
}
