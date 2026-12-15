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
 * and keeps one-time codes and recovery keys out of every state push.
 */
import { join } from "node:path";
import { safeStorage } from "electron";
import type {
  AccountAuthorizeControlCodeRequest,
  AccountCapabilities,
  AccountDirectedAuthorizeRequest,
  AccountDirectedRequest,
  AccountDirectedRespondRequest,
  AccountDirectedResult,
  AccountDirectedStartRequest,
  AccountResetPasswordRequest,
  AccountChangePasswordRequest,
  AccountCompleteGenesisRequest,
  AccountControlCodeCreated,
  AccountPairingAcceptRequest,
  AccountPairingCancelRequest,
  AccountPairingCreated,
  AccountPairingJoinRequest,
  AccountRecoveryConfirmReviewRequest,
  AccountRecoveryReplaceRequest,
  AccountRecoveryReplaced,
  AccountSetSharingPolicyRequest,
  AccountSharingView,
  AccountSignInRequest,
  AccountState,
} from "@pi-harbor/shared";
import type { ConnectionPath } from "@pi-harbor/shared/relay";
import type { AccountSnapshot, DefaultAccountService, SecretProtector } from "@pi-harbor/relay-client/account";
import type { createDesktopRacpHost } from "./desktop-racp-host";
import { createDesktopAccountService } from "./host-identity";
import type { VaultCryptoPort } from "./vault-crypto-port";
import {
  createNodeSigningPort,
  createWebSocketFactory,
  fileAccountStore,
  fileSecretProtector,
  nodeCrypto,
} from "@pi-harbor/relay-client/node";
import WebSocket from "ws";
import {
  type RelayFacts,
  type ServiceAccountState,
  toAccountCapabilities,
  toAccountState,
  toDirectedRequests,
  toDirectedResult,
} from "./mapping";
import { createSharingPolicy } from "./sharing-policy.ts";
import { createDismissedAlertsStore, type DismissedAlertsStore } from "./dismissed-alerts.ts";
import type { VaultSync } from "./vault-sync";

/** Detailed design §5.4: snapshot events are pushed at most every 50 ms. */
const EMIT_COALESCE_MS = 50;
const CONTROL_REFRESH_MS = 2_000;
const CONTROL_REFRESH_LIMIT_MS = 5 * 60_000;

/** The account document file inside the account directory. */
const ACCOUNT_DOCUMENT_FILE = "state.v1.json";
/** The key file used only when the OS keystore is unavailable. */
const FALLBACK_KEY_FILE = "secrets.key";
/** Read notice ids (`dismissAlert`); kept apart from relay-client's `state.json` (§5.4). */
const DISMISSED_ALERTS_FILE = "dismissed-alerts.v1.json";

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
  setSharing(enabled: boolean): Promise<AccountState>;
  setSharingPolicy(input: AccountSetSharingPolicyRequest): Promise<AccountState>;
  createControlCode(): Promise<AccountControlCodeCreated>;
  authorizeControlCode(input: AccountAuthorizeControlCodeRequest): Promise<AccountState>;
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
  /** P-12/P-13: turns the account vault sync backend on or off (§6.11). */
  setVaultSync(enabled: boolean): Promise<AccountState>;
  /** §6.9: forwards the user's remote/local choice for a suspected rollback. */
  resolveVaultRollback(choice: "remote" | "local"): Promise<AccountState>;
  /** P-08/P-19: marks one notice as read on this device. */
  dismissAlert(alertId: string): Promise<AccountState>;
  /** Drops listeners, timers and in-memory keys. Not reusable afterwards. */
  dispose(): Promise<void>;
  /** Directed pairing inbox (design 2026-12-15 §5); the service owns every rule. */
  listDirectedRequests(): Promise<readonly AccountDirectedRequest[]>;
  startDirectedPairing(input: AccountDirectedStartRequest): Promise<AccountDirectedResult>;
  respondDirectedPairing(input: AccountDirectedRespondRequest): Promise<AccountDirectedResult>;
  /** The Host redeems the peer's code; the service saves the one-way grant. */
  authorizeDirectedPairing(input: AccountDirectedAuthorizeRequest): Promise<void>;
  /** §4: a reset runs without a session and never signs this device in. */
  resetPassword(input: AccountResetPasswordRequest): Promise<void>;
  /** Revokes one controller's grant without removing it from the account. */
  revokeController(deviceId: string): Promise<void>;
  /** What this Desktop can execute; an unconfigured build answers false. */
  accountCapabilities(): Promise<AccountCapabilities>;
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
  /** Main-only directory updates must not wait for a coalesced renderer push. */
  syncRelayHosts?: (service: DefaultAccountService | null) => void;
  /** Uncoalesced grants; null invalidates a login, never an ordinary app shutdown. */
  syncRelayTurns?: (snapshot: AccountSnapshot | null) => void;
  onSharingPolicy?: (policy: Pick<AccountSharingView, "ceiling" | "localApprovalOnly">) => void;
  onWithdrawal?: (subject: string) => Promise<void>;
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
  /**
   * Vault sync orchestration (§5.4, §6.8). Absent means the three sync
   * channels have nothing to act on and answer with a fixed refusal.
   */
  vaultSync?: VaultSync;
  /** Injected in tests; the controller creates its own file-backed store otherwise. */
  dismissedAlerts?: DismissedAlertsStore;
  relayHost?: {
    create(): ReturnType<typeof createDesktopRacpHost>;
    available(): boolean;
  };
}

export function createAccountController(options: AccountControllerOptions): AccountController {
  const relayOrigin = options.relay.relayOrigin;
  const protection: "os" | "fallback" = safeStorage.isEncryptionAvailable() ? "os" : "fallback";
  const accountDir = join(options.dataDir, "account");

  const { relayHost } = options;
  let activeHost: ReturnType<typeof createDesktopRacpHost> | undefined;
  let service: DefaultAccountService | null = null;
  let servicePromise: Promise<DefaultAccountService> | null = null;
  let unsubscribe: (() => void) | null = null;
  let startPromise: Promise<void> | null = null;
  let started = false;
  let emitTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  let accountEpoch = 0;
  // The same service survives account switches. Only a successful, current
  // sign-in may reattach its directory after invalidation.
  let relayHostsEpoch = accountEpoch;
  let controlGeneration = 0;
  let controlTimer: ReturnType<typeof setTimeout> | null = null;
  /** Access-token listener on the service; dropped with `unsubscribe`. */
  let unsubscribeToken: (() => void) | null = null;
  /** The last service state seen, so vault-sync transitions fire once (§5.9). */
  let observedState: ServiceAccountState = "signedOut";
  /** `signOut()` already asked host-core to clear; the state transition must not repeat it. */
  let signOutCleared = false;
  const dismissedAlerts = options.dismissedAlerts ?? createDismissedAlertsStore({
    file: join(accountDir, DISMISSED_ALERTS_FILE),
    log: (message) => process.emitWarning(message),
  });
  const sharingPolicy = createSharingPolicy({
    directory: accountDir,
    snapshot: () => service?.getSnapshot() ?? null,
    publish(policy, resetHost) {
      if (resetHost) releaseRelayHost();
      options.onSharingPolicy?.({ ...policy });
      scheduleEmit();
    },
    turns(snapshot) {
      if (!disposed) options.syncRelayTurns?.(snapshot);
    },
  });

  function syncRelayHosts(current: DefaultAccountService | null = service, snapshot?: AccountSnapshot): void {
    if (disposed || relayHostsEpoch !== accountEpoch) return;
    options.syncRelayHosts?.(current);
    sharingPolicy.sync(snapshot ?? current?.getSnapshot() ?? null);
  }

  function releaseRelayHost(): void {
    const previous = activeHost;
    activeHost = undefined;
    previous?.dispose();
  }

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
    const created = createDesktopAccountService({
      relayOrigin,
      store: fileAccountStore(join(accountDir, ACCOUNT_DOCUMENT_FILE)),
      protector,
      crypto: nodeCrypto,
      signing: createNodeSigningPort(),
      platform: options.platform,
      ...(options.onWithdrawal === undefined ? {} : { onWithdrawal: options.onWithdrawal }),
      // The device long connection (`GET /v1/link`): without a socket factory
      // the service stays relay-less and every device renders offline.
      sockets: createWebSocketFactory((url, protocols) => new WebSocket(url, protocols)),
      ...(relayHost === undefined ? {} : {
        acceptRelay(peer, transport) {
          if (disposed) return transport.close(1001, "server closing");
          if (!sharingPolicy.value(service?.getSnapshot() ?? null)) {
            return transport.close(1008, "sharing policy unavailable");
          }
          // A disposed Host is terminal, but the service survives sign-out.
          activeHost ??= relayHost.create();
          activeHost.accept(peer, transport);
        },
      }),
      ...(options.now === undefined ? {} : { now: options.now }),
      // The recovery wrapping key is derived in host-core; Main only asks for the
      // public half (§3.9). Without the port the services refuses a recovery genesis.
      ...(options.vaultCrypto === undefined
        ? {}
        : {
            recoveryWrap: {
              wrapPubOf: async (recoveryKey: Uint8Array) =>
                (await (options.vaultCrypto as VaultCryptoPort).recoveryWrapPub(
                  Buffer.from(recoveryKey).toString("base64url"),
                )).wrapPub,
            },
          }),
    });
    unsubscribe = created.onChange((snapshot) => {
      if (snapshot.state !== "trusted" || snapshot.relayHostReady !== true) releaseRelayHost();
      if (snapshot.state !== "pendingPairing" && controlTimer !== null) stopControlRefresh();
      syncRelayHosts(snapshot.state === "signedOut" ? null : created, snapshot);
      handleVaultTransitions(snapshot.state);
      scheduleEmit();
    });
    // Every access token (login, refresh) goes straight to host-core's
    // in-memory credential slot (§6.6). The token itself is never logged.
    // The runtime check keeps light-weight test doubles usable.
    if (typeof created.onAccessToken === "function") {
      unsubscribeToken = created.onAccessToken((event) => {
        const snapshot = created.getSnapshot();
        const { accountId, deviceId } = snapshot;
        if (typeof accountId !== "string" || typeof deviceId !== "string") return;
        void options.vaultSync?.credentialsChanged(event, { accountId, deviceId });
      });
    }
    service = created;
    return created;
  }

  /**
   * §5.9: a device that was removed clears the account vault state and its
   * wrapping key; a session that ends on the relay side is a sign-out.
   */
  function handleVaultTransitions(next: ServiceAccountState): void {
    const previous = observedState;
    observedState = next;
    const sync = options.vaultSync;
    if (sync === undefined) return;
    if (next === "removed") {
      if (previous !== "removed") void sync.deviceRemoved();
      return;
    }
    if (next === "signedOut" && previous !== "signedOut" && !signOutCleared) {
      signOutCleared = true;
      void sync.signedOut();
    }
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
    await dismissedAlerts.load();
    if (relayOrigin === null) return;
    startPromise ??= (async () => {
      const created = await ensureService();
      await created.start();
      started = true;
      syncRelayHosts();
      await sharingPolicy.ready();
      await refreshVaultSync();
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
    const snapshot = service?.getSnapshot() ?? null;
    return toAccountState({
      snapshot,
      relay: options.relay,
      reachable: snapshot?.relayReachable ?? null,
      bridgeAvailable: sharingPolicy.value(snapshot) !== undefined && relayHost?.available() === true,
      sharingPolicy: sharingPolicy.value(snapshot),
      secretProtection: protection,
      devicePaths: (options.paths ?? servicePaths()).current(),
      pairing: service?.pairing.snapshot() ?? null,
      vaultSync: options.vaultSync?.view() ?? null,
      dismissedAlerts: dismissedAlerts.ids(),
    });
  }

  /** Re-reads the sync state for the next push; a failure is logged inside vault-sync. */
  async function refreshVaultSync(): Promise<void> {
    if (options.vaultSync === undefined) return;
    await options.vaultSync.refresh();
  }

  async function mutate(operation: (current: DefaultAccountService) => Promise<void>): Promise<AccountState> {
    assertUsable();
    await operation(await readyService());
    await sharingPolicy.ready();
    return getState();
  }

  async function signIn(input: AccountSignInRequest): Promise<AccountState> {
    invalidateAccount();
    const epoch = accountEpoch;
    await mutate((current) => current.signIn(input));
    if (epoch === accountEpoch) {
      relayHostsEpoch = epoch;
      signOutCleared = false;
      syncRelayHosts();
      await sharingPolicy.ready();
    }
    return getState();
  }

  function completeGenesis(input: AccountCompleteGenesisRequest): Promise<AccountState> {
    return mutate((current) => current.completeGenesis({ includeRecovery: input.includeRecovery }));
  }

  async function signOut(): Promise<AccountState> {
    invalidateAccount();
    // The service stays alive: §3.13 keeps it reusable, and a later sign-in
    // must find the same identity and the same local chain.
    const state = await mutate((current) => current.signOut());
    // §5.9 step 6: clear the account vault backend after the session is gone.
    const sync = options.vaultSync;
    if (sync !== undefined) {
      signOutCleared = true;
      await sync.signedOut();
    }
    return state.trust === "signedOut" ? getState() : state;
  }

  function changePassword(input: AccountChangePasswordRequest): Promise<AccountState> {
    return mutate((current) => current.changePassword({ current: input.current, next: input.next }));
  }

  function setSharing(enabled: boolean): Promise<AccountState> {
    return mutate((current) => current.setSharing(enabled));
  }

  async function setSharingPolicy(input: AccountSetSharingPolicyRequest): Promise<AccountState> {
    assertUsable();
    if (relayOrigin === null) throw relayNotConfigured();
    const epoch = accountEpoch;
    await sharingPolicy.patch(input);
    if (epoch !== accountEpoch) throw accountError("CONFLICT", "the account changed");
    return getState();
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

  function stopControlRefresh(): void {
    controlGeneration++;
    if (controlTimer !== null) clearTimeout(controlTimer);
    controlTimer = null;
  }

  function invalidateAccount(): void {
    accountEpoch++;
    options.syncRelayHosts?.(null);
    sharingPolicy.reset();
    stopControlRefresh();
    releaseRelayHost();
  }

  async function controlSession(epoch: number) {
    const current = await readyService();
    const { accountId, deviceId } = current.getSnapshot();
    function check() {
      assertUsable();
      const snapshot = current.getSnapshot();
      if (epoch !== accountEpoch || snapshot.accountId !== accountId || snapshot.deviceId !== deviceId ||
          snapshot.state === "signedOut") {
        throw accountError("CONFLICT", "the account changed");
      }
      return snapshot.state;
    }
    check();
    return { current, check };
  }

  async function createControlCode(): Promise<AccountControlCodeCreated> {
    stopControlRefresh();
    const generation = controlGeneration;
    const { current, check } = await controlSession(accountEpoch);
    function checkRequest() {
      if (generation !== controlGeneration) throw accountError("CONFLICT", "control request superseded");
      return check();
    }
    checkRequest();
    const { code, expiresAt } = await current.createControlCode();
    if (checkRequest() === "pendingPairing") {
      const now = options.now ?? Date.now;
      const deadline = Math.min(Date.parse(expiresAt), now() + CONTROL_REFRESH_LIMIT_MS);
      // Pending devices may have no ledger push. Keep only the deadline, never the code.
      const { accountId, deviceId } = current.getSnapshot();
      scheduleControlRefresh(current, generation, accountId, deviceId, deadline);
    }
    return { code, expiresAt };
  }

  function scheduleControlRefresh(
    current: DefaultAccountService, generation: number, accountId: string | null,
    deviceId: string | null, deadline: number,
  ): void {
    const now = options.now ?? Date.now;
    function pending(): boolean {
      if (disposed || generation !== controlGeneration || !(now() < deadline)) return false;
      const snapshot = current.getSnapshot();
      return snapshot.state === "pendingPairing" && snapshot.accountId === accountId && snapshot.deviceId === deviceId;
    }
    if (!pending()) return;
    controlTimer = setTimeout(async () => {
      if (!pending()) return;
      try {
        await current.refreshControlAuthorization();
      } catch {
        // A temporary relay outage should not strand a still-valid authorization.
        if (pending()) process.emitWarning("Account control refresh failed; retrying until expiry");
      }
      if (pending()) scheduleControlRefresh(current, generation, accountId, deviceId, deadline);
    }, CONTROL_REFRESH_MS);
    controlTimer.unref();
  }

  async function authorizeControlCode(input: AccountAuthorizeControlCodeRequest): Promise<AccountState> {
    const { current, check } = await controlSession(accountEpoch);
    check();
    await current.authorizeControlCode(input.code);
    check();
    return getState();
  }

  /*
   * Directed pairing, strict reset, controller revocation and capabilities
   * (design 2026-12-15 §4-§6). Main only delegates: the account service owns
   * the ledger, the code, the identity comparison and the grant, and every
   * answer is narrowed by `mapping` before it can reach the renderer.
   */

  async function listDirectedRequests(): Promise<readonly AccountDirectedRequest[]> {
    assertUsable();
    return toDirectedRequests(await (await readyService()).listDirectedRequests());
  }

  async function startDirectedPairing(input: AccountDirectedStartRequest): Promise<AccountDirectedResult> {
    assertUsable();
    return toDirectedResult(await (await readyService()).startDirectedPairing(input));
  }

  async function respondDirectedPairing(input: AccountDirectedRespondRequest): Promise<AccountDirectedResult> {
    assertUsable();
    return toDirectedResult(await (await readyService()).respondDirectedPairing(input));
  }

  async function authorizeDirectedPairing(input: AccountDirectedAuthorizeRequest): Promise<void> {
    assertUsable();
    await (await readyService()).authorizeDirectedPairing(input);
    // The grant is the service's; refresh what the renderer sees before answering.
    await sharingPolicy.ready();
    scheduleEmit();
  }

  async function resetPassword(input: AccountResetPasswordRequest): Promise<void> {
    assertUsable();
    // No `mutate`, no sign-in and no state answer: a verified reset changes the
    // password and leaves this device signed out (§4).
    await (await readyService()).resetPassword(input);
  }

  async function revokeController(deviceId: string): Promise<void> {
    assertUsable();
    await (await readyService()).revokeController(deviceId);
    await sharingPolicy.ready();
    scheduleEmit();
  }

  async function accountCapabilities(): Promise<AccountCapabilities> {
    assertUsable();
    // An unconfigured build advertises nothing instead of failing (D12).
    if (relayOrigin === null) return { directedPairing: false, passwordReset: false };
    return toAccountCapabilities(await readyService());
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

  function requireVaultSync(): VaultSync {
    assertUsable();
    const sync = options.vaultSync;
    if (sync === undefined) throw accountError("INTERNAL", "vault sync is not available");
    return sync;
  }

  /** P-12/P-13: host-core switches backend, unpauses or pauses (§6.8, §6.11). */
  async function setVaultSync(enabled: boolean): Promise<AccountState> {
    const sync = requireVaultSync();
    await sync.setEnabled(enabled, service?.getSnapshot() ?? null);
    scheduleEmit();
    return getState();
  }

  /** §6.9: the user's choice after a suspected rollback. */
  async function resolveVaultRollback(choice: "remote" | "local"): Promise<AccountState> {
    const sync = requireVaultSync();
    await sync.resolveRollback(choice);
    scheduleEmit();
    return getState();
  }

  /** P-08/P-19: records the notice as read on this device; mapping hides it. */
  async function dismissAlert(alertId: string): Promise<AccountState> {
    assertUsable();
    await dismissedAlerts.add(alertId);
    scheduleEmit();
    return getState();
  }

  async function dispose(): Promise<void> {
    if (disposed) return;
    disposed = true;
    invalidateAccount();
    if (emitTimer !== null) {
      clearTimeout(emitTimer);
      emitTimer = null;
    }
    unsubscribe?.();
    unsubscribe = null;
    unsubscribeToken?.();
    unsubscribeToken = null;
    const current = service;
    service = null;
    servicePromise = null;
    if (current !== null) await current.dispose();
    await sharingPolicy.drain();
    options.vaultSync?.dispose();
  }

  return {
    start,
    getState,
    signIn,
    completeGenesis,
    signOut,
    changePassword,
    setDeviceLabel,
    setSharing,
    setSharingPolicy,
    recoveryCreate,
    recoveryUse,
    recoveryConfirmReview,
    recoveryReplace,
    createControlCode,
    authorizeControlCode,
    pairingCreate,
    pairingJoin,
    pairingAccept,
    pairingCancel,
    removeDevice,
    clearPendingDevice,
    setVaultSync,
    resolveVaultRollback,
    dismissAlert,
    listDirectedRequests,
    startDirectedPairing,
    respondDirectedPairing,
    authorizeDirectedPairing,
    resetPassword,
    revokeController,
    accountCapabilities,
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
