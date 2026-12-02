/*
 * Electron Main's owner of the account client (detailed design §5.4, §5.9).
 *
 * The controller is the only place that knows where the account document
 * lives, how the token blob is protected and what the build fixed about the
 * relay. It owns one `DefaultAccountService`, maps its snapshot to the
 * renderer-facing `AccountState`, and coalesces change notifications so a
 * `signIn` that touches the state several times pushes once.
 *
 * It makes no HTTP call, holds no business rule that belongs in the service,
 * and never returns a token, a private key, a pairing code or a recovery key:
 * `getState()` is the only state it hands out.
 */
import { join } from "node:path";
import { safeStorage } from "electron";
import type {
  AccountChangePasswordRequest,
  AccountCompleteGenesisRequest,
  AccountPairingAcceptRequest,
  AccountPairingCancelRequest,
  AccountPairingCreated,
  AccountPairingJoinRequest,
  AccountRecoveryConfirmReviewRequest,
  AccountRecoveryReplaceRequest,
  AccountRecoveryReplaced,
  AccountSignInRequest,
  AccountState,
} from "@pi-harbor/shared";
import type { ConnectionPath } from "@pi-harbor/shared/relay";
import { DefaultAccountService, type SecretProtector } from "@pi-harbor/relay-client/account";
import type { VaultCryptoPort } from "./vault-crypto-port";
import {
  createNodeSigningPort,
  createWebSocketFactory,
  fileAccountStore,
  fileSecretProtector,
  nodeCrypto,
} from "@pi-harbor/relay-client/node";
import WebSocket from "ws";
import { type RelayFacts, toAccountState } from "./mapping";

/** Detailed design §5.4: snapshot events are pushed at most every 50 ms. */
const EMIT_COALESCE_MS = 50;

/** The account document file inside the account directory. */
const ACCOUNT_DOCUMENT_FILE = "state.v1.json";
/** The key file used only when the OS keystore is unavailable. */
const FALLBACK_KEY_FILE = "secrets.key";

/**
 * How each trusted device is reached right now (detailed design §2.8), by
 * device id. Only devices the host can actually reach appear here: a device
 * that is offline has no route, so it has no entry either.
 */
export type DeviceConnectionPaths = ReadonlyMap<string, ConnectionPath>;

/**
 * The reachability port the link layer will implement. Main keeps it behind a
 * port rather than reading a socket itself, so this controller stays pure
 * orchestration and the renderer is never told a route that was not observed.
 */
export interface AccountDevicePathsPort {
  /** The routes known at this instant; empty when nothing is reachable. */
  current(): DeviceConnectionPaths;
}

/** Shared empty answer, so a state push allocates nothing it cannot fill. */
const NO_PATHS: DeviceConnectionPaths = new Map();

/**
 * What Main passes until the link layer (§2.8) exists: no route is known, so
 * every device row reports reachability without a path instead of guessing one.
 */
export const EMPTY_DEVICE_PATHS: AccountDevicePathsPort = { current: () => NO_PATHS };

export type AccountController = {
  /** Load the document, refresh tokens and pull the chain. Idempotent. */
  start(): Promise<void>;
  /** The desensitised state, safe to call before `start()` resolves. */
  getState(): AccountState;
  signIn(input: AccountSignInRequest): Promise<AccountState>;
  completeGenesis(input: AccountCompleteGenesisRequest): Promise<AccountState>;
  signOut(): Promise<AccountState>;
  changePassword(input: AccountChangePasswordRequest): Promise<AccountState>;
  setDeviceLabel(label: string): Promise<AccountState>;
  /**
   * P-03: mints the recovery key and answers the code once (§3.9). The key stays in
   * Main's memory until `completeGenesis` commits it, and the code is in this reply
   * only — never in `AccountState`.
   */
  recoveryCreate(): { recoveryKey: string };
  /** P-11: join with R, then stop at the review gate (§3.9). */
  recoveryUse(recoveryKey: string): Promise<AccountState>;
  /** P-11: finish the review; the key is asked for again (§3.9). */
  recoveryConfirmReview(input: AccountRecoveryConfirmReviewRequest): Promise<AccountState>;
  /** P-10: mint a new key; the answer says when it takes effect (§3.9). */
  recoveryReplace(input: AccountRecoveryReplaceRequest): Promise<AccountRecoveryReplaced>;
  /**
   * P-05: opens a mailbox and answers the code once (§3.8). The code is in this
   * reply only — it is never logged, persisted, or included in a state push.
   */
  pairingCreate(): Promise<AccountPairingCreated>;
  pairingJoin(input: AccountPairingJoinRequest): Promise<AccountState>;
  pairingAccept(input: AccountPairingAcceptRequest): Promise<AccountState>;
  pairingCancel(input: AccountPairingCancelRequest): Promise<AccountState>;
  removeDevice(deviceId: string): Promise<AccountState>;
  clearPendingDevice(deviceId: string): Promise<AccountState>;
  /** Drops listeners, timers and in-memory keys. Not reusable afterwards. */
  dispose(): Promise<void>;
};

export interface AccountControllerOptions {
  /** The `userData` tree; account files live in its `account/` directory. */
  dataDir: string;
  /** The build-time relay facts; `relayOrigin` is null in an unconfigured build. */
  relay: RelayFacts;
  /** `process.platform`, forwarded to the device identity. */
  platform: string;
  /** Called with the full state after every coalesced change. */
  onChange: (state: AccountState) => void;
  /** Injected clock, for tests. */
  now?: () => number;
  /**
   * Where Main learns each device's current route. Absent means no route is
   * known, which is the state before the link layer reports one.
   */
  paths?: AccountDevicePathsPort;
  /**
   * Where the recovery wrapping public key comes from (§3.9). Absent means a
   * recovery genesis cannot be committed, and Main says so instead of writing an
   * entry whose recovery key nobody could use.
   */
  vaultCrypto?: VaultCryptoPort;
}

export function createAccountController(options: AccountControllerOptions): AccountController {
  const relayOrigin = options.relay.relayOrigin;
  const protection: "os" | "fallback" = safeStorage.isEncryptionAvailable() ? "os" : "fallback";
  const accountDir = join(options.dataDir, "account");

  let service: DefaultAccountService | null = null;
  let servicePromise: Promise<DefaultAccountService> | null = null;
  let unsubscribe: (() => void) | null = null;
  let startPromise: Promise<void> | null = null;
  let started = false;
  let emitTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  function assertUsable(): void {
    if (disposed) throw new Error("the account controller is disposed");
  }
  function relayNotConfigured(): Error {
    return accountError("RELAY_NOT_CONFIGURED", "this build carries no relay origin");
  }

  /**
   * The protector is the OS keystore when Electron reports one, so
   * `secretProtection` tells the truth the UI warns about (§7.2). The kind is
   * decided once, in `protection`, so the reported value and the protector in
   * use can never disagree.
   */
  async function createProtector(): Promise<SecretProtector> {
    if (protection === "os") return osKeystoreProtector();
    return fileSecretProtector(join(accountDir, FALLBACK_KEY_FILE));
  }

  async function createService(): Promise<DefaultAccountService> {
    assertUsable();
    if (relayOrigin === null) throw relayNotConfigured();
    const protector = await createProtector();
    // Reading or creating the fallback key file is I/O: `dispose()` may have run
    // while it was in flight, and a service created afterwards would never be
    // disposed, leaving its keys in memory and its listener registered.
    assertUsable();
    const created = new DefaultAccountService({
      relayOrigin,
      store: fileAccountStore(join(accountDir, ACCOUNT_DOCUMENT_FILE)),
      protector,
      crypto: nodeCrypto,
      signing: createNodeSigningPort(),
      platform: options.platform,
      // The device is a Host only once host-core hands out a host id (§5.5);
      // without one it cannot manage other devices, which the ledger enforces.
      hostId: null,
      // The device long connection (`GET /v1/link`): without a socket factory
      // the service stays relay-less and every device renders offline.
      sockets: createWebSocketFactory((url, protocols) => new WebSocket(url, protocols)),
      ...(options.now === undefined ? {} : { now: options.now }),
      // The recovery wrapping key is derived in host-core; Main only asks for the
      // public half (§3.9). Without the port the services refuses a recovery genesis.
      ...(options.vaultCrypto === undefined
        ? {}
        : {
            recoveryWrap: {
              wrapPubOf: (recoveryKey: Uint8Array) =>
                (options.vaultCrypto as VaultCryptoPort).recoveryWrapPub(
                  Buffer.from(recoveryKey).toString("base64url"),
                ),
            },
          }),
    });
    unsubscribe = created.onChange(() => scheduleEmit());
    service = created;
    return created;
  }

  function requireService(): DefaultAccountService {
    if (service === null) {
      throw relayOrigin === null
        ? relayNotConfigured()
        : accountError("INTERNAL", "the account service is not created");
    }
    return service;
  }

  /**
   * The paths the service currently holds. Before the first sign-in there is no
   * service, and an empty map is the honest answer: nothing has been routed.
   */
  function servicePaths(): AccountDevicePathsPort {
    if (service === null) return EMPTY_DEVICE_PATHS;
    const held = service;
    return {
      current: () => held.connectionPaths.snapshot(),
    };
  }

  /** The service, created on first use; the promise prevents a double create. */
  function ensureService(): Promise<DefaultAccountService> {
    if (service !== null) return Promise.resolve(service);
    servicePromise ??= createService().catch((error: unknown) => {
      // A failure while creating the protector is transient (a locked keychain,
      // a read-only data directory); keeping the rejected promise would wedge
      // every later call for the rest of the run.
      servicePromise = null;
      throw error;
    });
    return servicePromise;
  }

  /**
   * Started once. An unconfigured build is not started at all, so launch stays
   * quiet; every operation still rejects with `RELAY_NOT_CONFIGURED`, which is
   * the code §7.7 gives the UI for "this installer has no relay". A start
   * failure is reported to the caller and can be retried later, so a relay that
   * is down at launch does not wedge the app.
   */
  async function start(): Promise<void> {
    assertUsable();
    if (started) return;
    if (relayOrigin === null) return;
    startPromise ??= (async () => {
      const created = await ensureService();
      await created.start();
      started = true;
    })();
    try {
      await startPromise;
    } finally {
      startPromise = null;
    }
  }

  /** Operations run only against a hydrated service. */
  async function readyService(): Promise<DefaultAccountService> {
    assertUsable();
    if (relayOrigin === null) throw relayNotConfigured();
    await start();
    return requireService();
  }

  function scheduleEmit(): void {
    if (disposed || emitTimer !== null) return;
    emitTimer = setTimeout(() => {
      emitTimer = null;
      if (!disposed) options.onChange(getState());
    }, EMIT_COALESCE_MS);
  }

  function getState(): AccountState {
    return toAccountState({
      snapshot: service?.getSnapshot() ?? null,
      relay: options.relay,
      reachable: null,
      secretProtection: protection,
      devicePaths: (options.paths ?? servicePaths()).current(),
      pairing: service?.pairing.snapshot() ?? null,
    });
  }

  async function mutate(operation: (current: DefaultAccountService) => Promise<void>): Promise<AccountState> {
    assertUsable();
    await operation(await readyService());
    return getState();
  }

  function signIn(input: AccountSignInRequest): Promise<AccountState> {
    return mutate((current) => current.signIn(input));
  }

  function completeGenesis(input: AccountCompleteGenesisRequest): Promise<AccountState> {
    return mutate((current) => current.completeGenesis({ includeRecovery: input.includeRecovery }));
  }

  function signOut(): Promise<AccountState> {
    // The service stays alive: §3.13 keeps it reusable, and a later sign-in
    // must find the same identity and the same local chain.
    return mutate((current) => current.signOut());
  }

  function changePassword(input: AccountChangePasswordRequest): Promise<AccountState> {
    return mutate((current) => current.changePassword({ current: input.current, next: input.next }));
  }

  function setDeviceLabel(label: string): Promise<AccountState> {
    return mutate((current) => current.setDeviceLabel(label));
  }

  /**
   * Synchronous on purpose: the service only mints a random key and keeps it, so
   * there is nothing to await and no window in which two callers could race for
   * the same mailbox-free state.
   */
  function recoveryCreate(): { recoveryKey: string } {
    assertUsable();
    return requireService().recovery.create();
  }

  function recoveryUse(recoveryKey: string): Promise<AccountState> {
    return mutate((current) => current.recovery.use(recoveryKey));
  }

  function recoveryConfirmReview(input: AccountRecoveryConfirmReviewRequest): Promise<AccountState> {
    return mutate((current) => current.recovery.confirmReview(input));
  }

  /**
   * Not a `mutate`: the answer carries the new key, which must never reach a
   * state push. The change notification still fires, because the chain moved.
   */
  async function recoveryReplace(
    input: AccountRecoveryReplaceRequest,
  ): Promise<AccountRecoveryReplaced> {
    assertUsable();
    const current = await readyService();
    const replaced = await current.recovery.replace(
      input.currentRecoveryKey === undefined ? {} : { currentRecoveryKey: input.currentRecoveryKey },
    );
    scheduleEmit();
    return replaced;
  }

  /**
   * The code is minted in the service and handed straight back: it must not be
   * written anywhere, so the state push that follows carries no mailbox code.
   */
  async function pairingCreate(): Promise<AccountPairingCreated> {
    assertUsable();
    const current = await readyService();
    return current.pairing.create();
  }

  function pairingJoin(input: AccountPairingJoinRequest): Promise<AccountState> {
    return mutate((current) => current.pairing.join(input.code));
  }

  function pairingAccept(input: AccountPairingAcceptRequest): Promise<AccountState> {
    return mutate((current) =>
      current.pairing.accept({ pairingId: input.pairingId, grantVault: input.grantVault }),
    );
  }

  function pairingCancel(input: AccountPairingCancelRequest): Promise<AccountState> {
    return mutate((current) =>
      current.pairing.cancel({ pairingId: input.pairingId, reason: input.reason }),
    );
  }

  function removeDevice(deviceId: string): Promise<AccountState> {
    return mutate((current) => current.removeDevice(deviceId));
  }

  function clearPendingDevice(deviceId: string): Promise<AccountState> {
    return mutate((current) => current.clearPendingDevice(deviceId));
  }

  async function dispose(): Promise<void> {
    if (disposed) return;
    disposed = true;
    if (emitTimer !== null) {
      clearTimeout(emitTimer);
      emitTimer = null;
    }
    unsubscribe?.();
    unsubscribe = null;
    const current = service;
    service = null;
    servicePromise = null;
    if (current !== null) await current.dispose();
  }

  return {
    start,
    getState,
    signIn,
    completeGenesis,
    signOut,
    changePassword,
    setDeviceLabel,
    recoveryCreate,
    recoveryUse,
    recoveryConfirmReview,
    recoveryReplace,
    pairingCreate,
    pairingJoin,
    pairingAccept,
    pairingCancel,
    removeDevice,
    clearPendingDevice,
    dispose,
  };
}

/**
 * `safeStorage` seals a string, while the protector port speaks bytes. The
 * plaintext is the token JSON, so the round trip is lossless; the blob name is
 * not passed to the OS keystore, which is why it is unused here.
 */
function osKeystoreProtector(): SecretProtector {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  return {
    protection: "os",
    async protect(_name, plaintext) {
      return new Uint8Array(safeStorage.encryptString(decoder.decode(plaintext)));
    },
    async unprotect(_name, sealed) {
      try {
        return encoder.encode(safeStorage.decryptString(Buffer.from(sealed)));
      } catch {
        // The keychain entry is gone or belongs to another user: the blob cannot
        // be opened, so the caller signs the user out instead of crashing.
        return null;
      }
    },
  };
}

/** An IPC-safe failure: the code reaches the renderer untouched. */
function accountError(code: string, message: string): Error {
  return Object.assign(new Error(message), { errorCode: code });
}
