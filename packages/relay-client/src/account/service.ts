import type {
  DeviceDescriptor,
  DirectedRequest,
  DirectedResult,
  LedgerHead,
  LoginDevice,
  LoginRequest,
  RecoveryDescriptor,
} from "@pi-harbor/shared/relay";
import type { CryptoProvider, WebSocketFactory } from "../protocol/crypto.js";
import { type TrustState, entryHash, recoveryAt } from "../protocol/ledger-fold.js";
import { RelayChannels } from "../e2e/channel.js";
import type { RelayHostAccept, RelayTransportConnection } from "../e2e/transport.js";
import {
  decodeRecoveryKey,
  deriveRecoverySignSeed,
  encodeRecoveryKey,
  RECOVERY_CODE_CHARACTERS,
  RECOVERY_KEY_BYTES,
  recoveryRecipient,
  recoverySignPub,
} from "../protocol/recovery-codes.js";
import { decodeBase64Url, encodeBase64Url } from "../protocol/encoding.js";
import { verifyWrapObject } from "../vault-keys.js";
import { RECOVERY_PENDING_MS } from "../protocol/ledger-fold.js";
import { RelayAccountClient } from "./client.js";
import { authorizedControllers, matchesLedgerIdentity, mintControlCode, verifyController } from "./control-code.js";
import { AccountStateError, invalidRequest, isRelayError, RELAY_CLIENT_ERROR_CODES, RelayError } from "./errors.js";
import {
  createDeviceIdentity,
  type CreateDeviceIdentityOptions,
  type DeviceIdentity,
  descriptorOf,
  fromStoredIdentity,
  loginDevice,
  normalizeDeviceLabel,
  toStoredIdentity,
  withLabel,
} from "./identity.js";
import {
  accountLedgerStorage,
  type EntryCosign,
  LedgerClient,
  type RecoveryCosigner,
  recoveryCosigner,
} from "./ledger.js";
import { PairingController, type PairingSnapshot } from "./pairing.js";
import type { SigningPort } from "./ports.js";
import {
  type AccountDocument,
  type AccountDocuments,
  AccountDocuments as AccountDocumentsImpl,
  type AccountStorePort,
  type SecretProtector,
  SerialQueue,
} from "./store.js";
import { type AccessTokenEvent, TokenManager } from "./tokens.js";
import { type FetchLike, RelayTransport } from "./transport.js";
import { type Withdrawal, Withdrawals, type WithdrawalReason } from "./withdrawals.js";
import { DeviceLink, type DevicePresence, type LinkTimerPort, systemTimers } from "./link.js";
import {
  type ConnectionPathPort,
  ConnectionPathSelector,
  type DirectChannel,
  type P2pDialer,
} from "./path.js";
import {
  type RotationResult,
  type VaultActor,
  type VaultChainPort,
  type VaultChainSnapshot,
  type VaultCreationResult,
  type VaultHostPort,
  type VaultRecoveryResult,
  vaultRelayPort,
  VaultRotator,
} from "./vault-rotator.js";

/** The seven states of detailed design §3.13. */
export const ACCOUNT_STATES = [
  "signedOut",
  "genesisPending",
  "pendingPairing",
  "trusted",
  "recoveryReview",
  "disabled",
  "removed",
] as const;
export type AccountState = (typeof ACCOUNT_STATES)[number];

/** Why the account is `disabled`; the UI maps each to copy (design §7.7). */
export type DisabledReason = "genesis_changed" | "ledger_invalid" | "ledger_fork";

/** A trusted device that is a Host, offered to the consumer connector (§3.13). */
export interface HostCandidate {
  readonly deviceId: string;
  readonly hostId: string;
  readonly label: string;
  /**
   * What the relay last reported through the device link (detailed design
   * §2.8). `false` before the first `presence.changed`, and after a disconnect
   * clears the table: absence of a report is never read as “online”.
   */
  readonly online: boolean;
}

/**
 * One relay-reported device row that has not joined yet (detailed design §2.4).
 * It is unsigned: Main renders it only to identify and clear it (P-08).
 */
export interface PendingDeviceRow {
  readonly deviceId: string;
  readonly label: string;
  readonly platform: string;
  readonly createdAt: string;
  readonly lastSeenAt: string | null;
}

/**
 * What Main may render. `state` is the state machine; the rest is either
 * persisted account data or the folded trust chain. `trust` is Main-only and
 * never reaches the renderer (design §3.13).
 */
export interface AccountSnapshot {
  readonly state: AccountState;
  readonly disabledReason: DisabledReason | null;
  readonly accountId: string | null;
  readonly email: string | null;
  readonly deviceId: string | null;
  readonly deviceLabel: string | null;
  readonly platform: string | null;
  readonly hostId: string | null;
  readonly genesisHash: string | null;
  readonly head: LedgerHead | null;
  readonly secretProtection: "os" | "fallback";
  readonly trust: TrustState | null;
  readonly hosts: readonly HostCandidate[];
  readonly authorizedControllerIds?: readonly string[];
  /** Local sharing participation, not permission to control this device. */
  readonly sharingEnabled?: boolean;
  readonly relayHostReady?: boolean;
  /** Display hints only. Older snapshot producers may omit link information. */
  readonly relayReachable?: boolean | null;
  readonly devicePresence?: ReadonlyMap<string, Pick<DevicePresence, "online" | "sharing">>;
  /**
   * Relay-reported rows that have not joined the chain yet (§2.4). Only filled
   * while the account is `trusted`: a pending device only ever sees itself.
   */
  readonly pendingDevices: readonly PendingDeviceRow[];
  /** Withdrawals still waiting for their matching `bye.ack` (§3.12, P-18, P-20). */
  readonly withdrawals: readonly Withdrawal[];
}

export interface SignInInput {
  email: string;
  password: string;
  setupCode?: string;
}

export interface CompleteGenesisInput {
  includeRecovery: boolean;
}

export interface ChangePasswordInput {
  current: string;
  next: string;
}

/**
 * The pairing port of detailed design §3.13. The code is returned once, by
 * `create`, and never appears in a snapshot (P-05): the relay never sees it and
 * nothing that leaves this process carries it.
 */
export interface PairingService {
  /** P-05: open a mailbox and mint the code the other device types. */
  create(): Promise<{ pairingId: string; code: string; expiresAt: string }>;
  /** P-04: join the mailbox whose code the trusted device showed. */
  join(code: string): Promise<void>;
  /** P-06: the fingerprints matched, so admit the device (§3.8, step 5-6). */
  accept(input: { pairingId: string; grantVault: boolean }): Promise<void>;
  /** Give up the mailbox; a fingerprint mismatch closes it the same way. */
  cancel(input: { pairingId: string; reason: "user" | "fingerprint_mismatch" }): Promise<void>;
  /** What the pairing dialogs render; `null` when no mailbox is open here. */
  snapshot(): PairingSnapshot | null;
}

/**
 * What host-core answers for a recovery key's wrapping half (§6.8
 * `recoveryWrapPub`): the X25519 wrapping public key, plus the vault-API
 * recipient id it is addressed by (`recovery-` and the key's fingerprint).
 */
export interface RecoveryWrapKey {
  /** `wrapPub` as base64url, for the recovery descriptor. */
  readonly wrapPub: string;
  /** The recipient id relay-client addresses the recovery wrap to. */
  readonly recipient: string;
}

/**
 * Where the recovery key's wrapping public key comes from (§3.9, §6.7). That
 * derivation runs in host-core and nowhere else, so the service asks for the
 * public half instead of computing it — two implementations of a clamp is how a
 * recovery key ends up unlocking nothing.
 */
export interface RecoveryWrapPort {
  /**
   * `{ wrapPub, recipient }` for the recovery key; throws if host-core cannot
   * derive it. A bare `wrapPub` string from an older host build is still
   * accepted as a fallback and the recipient is derived locally.
   */
  wrapPubOf(recoveryKey: Uint8Array): Promise<RecoveryWrapKey | string>;
}

/**
 * The recovery key on this device (detailed design §3.9). The key is in memory
 * only: `create` mints it, `discard` forgets it, and committing the genesis
 * entry or a successful `use` consumes it. A crash before either leaves the
 * account where it was, which is exactly where the user has to type a key again.
 */
export interface RecoveryService {
  /** Mint R and answer the code to show once. */
  create(): { recoveryKey: string };
  /** True while a key is waiting to be committed. */
  pending(): boolean;
  /** Forget the held key without committing it. */
  discard(): void;
  /**
   * Join with R: derive the signing key, check the chain says this key is in
   * force at its head, append `device.add { via: "recovery" }`, then hand this
   * device to `recoveryReview`. Only valid in `pendingPairing` (§3.9, P-11).
   */
  use(recoveryKey: string): Promise<void>;
  /**
   * Finish the review (§3.9, P-11): the key typed again must still be the one in
   * force, then every device the user dropped is removed and this device becomes
   * `trusted`. Only valid in `recoveryReview`.
   */
  confirmReview(input: RecoveryConfirmInput): Promise<void>;
  /**
   * Replace R (§3.9, P-10): mint a new key, append `recovery.set` signed here and
   * co-signed by the new key. Passing the key currently in force adds
   * `cosig.recoveryOld`, so the new key takes effect at once; without it the
   * replacement waits `RECOVERY_PENDING_MS`. Only valid in `trusted`.
   */
  replace(input?: RecoveryReplaceInput): Promise<RecoveryReplacement>;
}

/** What the replace dialog collected: the key in force, if the user still has it. */
export interface RecoveryReplaceInput {
  /** R currently in force; omitting it starts the 72-hour wait. */
  readonly currentRecoveryKey?: string;
}

/** The new key, plus when it takes effect — `null` means right away (§3.9). */
export interface RecoveryReplacement {
  readonly recoveryKey: string;
  /** `null` when the old key co-signed; otherwise the end of the wait. */
  readonly effectiveAt: string | null;
}

/** What the review screen answers: the devices to drop, and the key again. */
export interface RecoveryConfirmInput {
  /** Devices to remove from the account; empty keeps every other device. */
  readonly remove: readonly string[];
  /** R, typed again: a restart is exactly when the user has to prove they hold it. */
  readonly recoveryKey: string;
}

export interface AccountServiceOptions {
  /** Relay origin from build configuration; there is no `setRelayUrl` (§3.13). */
  relayOrigin: string;
  store: AccountStorePort;
  protector: SecretProtector;
  crypto: CryptoProvider;
  signing: SigningPort;
  platform: string;
  hostId?: string | null;
  /** Explicit local capability, never inferred from the display platform. */
  identityMode?: CreateDeviceIdentityOptions["identityMode"];
  /** Default label for a fresh device identity. */
  deviceLabel?: string;
  fetch?: FetchLike;
  now?: () => number;
  /**
   * Opens the device long connection (§3.10). Absent disables the link, so a
   * service without a WebSocket implementation behaves exactly as before: no
   * presence, no routes, no connection paths.
   */
  sockets?: WebSocketFactory;
  /** Desktop only, invoked after end-to-end authentication and local consent. */
  acceptRelay?: RelayHostAccept;
  /** Resolve only after the verified relay subject's queued turns are durably cancelled. */
  onWithdrawal?(subject: string): Promise<void>;
  /** Timers for the link and the path selector; defaults to the platform timers. */
  timers?: LinkTimerPort;
  /** Jitter source for the link's backoff. Defaults to `Math.random`. */
  random?: () => number;
  /** Whether this device is sharing; reported through `presence.set`. */
  sharing?: () => boolean;
  /** The assisted-connection layer (§2.8 addendum). */
  paths?: {
    dialer?: P2pDialer;
    /** Takes a direct channel for an outbound route; without it the relay is used. */
    onDirect?: (route: { routeId: string; deviceId: string }, channel: DirectChannel) => void;
    /** Takes a direct channel the peer opened to us. */
    onInboundChannel?: (channel: DirectChannel) => void;
  };
  /** Diagnostics for the link: socket errors, malformed frames, failed pulls. */
  log?: (message: string) => void;
  /**
   * Where the recovery wrapping public key is derived (§3.9). Absent means
   * `completeGenesis({ includeRecovery: true })` cannot run, and it says so
   * instead of writing a genesis entry with an unusable recovery key.
   */
  recoveryWrap?: RecoveryWrapPort;
  /**
   * host-core's private `configSync.account.*` port (§6.8): vault key
   * creation, wrapping, the rotation state machine and the backend switch.
   * Absent disables every vault flow, so a service without host-core behaves
   * exactly as before.
   */
  vaultHost?: VaultHostPort;
}

export type Unsubscribe = () => void;

/**
 * The account client facade and its state machine (detailed design §3.13).
 *
 * Every mutation runs through one queue, and anything that is persisted is
 * written before `onChange` fires, so a listener never observes state that a
 * restart would contradict.
 *
 * The device link (§3.10) is owned here: it starts once tokens exist, stops on
 * sign-out and dispose, and feeds presence and route events back into
 * `onChange`. Pairing mailboxes (§3.8) are owned here too, through `pairing`:
 * the same link delivers their `pairing.event` frames, and the creator's
 * `device.add` is appended with this device's ledger client. Each device link
 * owns an encrypted route manager; account state stays authoritative for grants.
 */
export class DefaultAccountService {
  private readonly options: AccountServiceOptions;
  private readonly clock: () => number;
  private readonly documents: AccountDocuments;
  private readonly withdrawals: Withdrawals;
  private withdrawing = false;
  private readonly transport: RelayTransport;
  private readonly client: RelayAccountClient;
  private readonly tokens: TokenManager;
  private readonly queue = new SerialQueue();
  private readonly pairingController: PairingController;
  /**
   * The pairing port (§3.13). Stable for the service's lifetime so Main can
   * hold it once and still see every mailbox opened later.
   */
  readonly pairing: PairingService;
  /** The recovery key held for `completeGenesis` (§3.9); never persisted. */
  readonly recovery: RecoveryService;
  /** R itself, while a genesis entry is being prepared. */
  private recoveryKey: Uint8Array | null = null;
  private readonly timers: LinkTimerPort;
  private readonly connectionPathSelector: ConnectionPathSelector;
  private readonly changeListeners = new Set<(snapshot: AccountSnapshot) => void>();
  private readonly tokenListeners = new Set<(event: AccessTokenEvent) => void>();
  private identity: DeviceIdentity | null = null;
  private ledgerClient: LedgerClient | null = null;
  private link: DeviceLink | null = null;
  private channels: RelayChannels | null = null;
  /** The ledger pull the link asked for, while it is running. */
  private pullInFlight: Promise<void> | null = null;
  private state: AccountState = "signedOut";
  private disabledReason: DisabledReason | null = null;
  private loaded = false;
  private disposed = false;
  /** Relay-reported pending rows; replaced, never mutated (§2.4). */
  private pendingDevices: readonly PendingDeviceRow[] = [];
  /** The vault flows (§6.10); `null` when no host-core port is wired. */
  private readonly vault: VaultRotator | null;
  /** The vault this session already joined or rotated to, so a pull does not redo it. */
  private vaultCurrent: { readonly vaultId: string; readonly generation: number } | null = null;
  /** host-core's rotation record was already reconciled in this session (§6.10 crash recovery). */
  private rotationReconciled = false;
  /** The last vault step failure, kept for diagnostics instead of being swallowed. */
  private vaultFailure: string | null = null;

  constructor(options: AccountServiceOptions) {
    this.options = options;
    this.clock = options.now ?? (() => Date.now());
    this.documents = new AccountDocumentsImpl(options.store, {
      relayOrigin: options.relayOrigin,
      now: this.clock,
    });
    this.withdrawals = new Withdrawals(this.documents, options.crypto, this.clock);
    let tokens: TokenManager | null = null;
    this.transport = new RelayTransport({
      relayOrigin: options.relayOrigin,
      fetch: options.fetch ?? ((input, init) => globalThis.fetch(input, init)),
      accessToken: () => tokens?.currentAccessToken() ?? null,
      onUnauthorized: () => tokens?.refreshAfterUnauthorized() ?? Promise.resolve(null),
    });
    this.client = new RelayAccountClient(this.transport);
    tokens = new TokenManager({
      documents: this.documents,
      protector: options.protector,
      refreshWith: (refreshToken) => this.client.refresh(refreshToken),
      now: this.clock,
      onAccessToken: (event) => {
        for (const listener of [...this.tokenListeners]) listener(event);
      },
      onSignedOut: () => this.endSession(),
    });
    this.tokens = tokens;
    this.timers = options.timers ?? systemTimers();
    this.connectionPathSelector = new ConnectionPathSelector({
      send: (frame) => this.link?.send(frame) ?? false,
      timers: this.timers,
      ...(options.paths?.dialer === undefined ? {} : { dialer: options.paths.dialer }),
      ...(options.paths?.onDirect === undefined ? {} : { onDirect: options.paths.onDirect }),
      ...(options.paths?.onInboundChannel === undefined
        ? {}
        : { onInboundChannel: options.paths.onInboundChannel }),
    });
    this.pairingController = new PairingController({
      client: this.client,
      crypto: options.crypto,
      now: this.clock,
      accountId: () => this.documents.current()?.accountId ?? null,
      selfDeviceId: () => this.identity?.deviceId ?? null,
      // `descriptorOf` is pure and reads no secret, so a call before an identity
      // exists fails with the same error the port would: not signed in.
      selfDescriptor: () => descriptorOf(this.requireIdentity()),
      admitDevice: (input) => this.admitDevice(input),
      confirmChain: (input) => this.confirmChain(input),
      onChange: () => this.emit(),
    });
    this.pairing = this.createPairingPort(this.pairingController);
    this.recovery = this.createRecoveryPort();
    const vaultHost = options.vaultHost;
    this.vault =
      vaultHost === undefined
        ? null
        : new VaultRotator({
            crypto: options.crypto,
            host: vaultHost,
            relay: vaultRelayPort(this.client),
            chain: this.vaultChainPort(),
            now: this.clock,
            actor: () => this.vaultActor(),
          });
  }

  /** Self-check, load, refresh, pull. Safe to call more than once. */
  async start(): Promise<void> {
    await this.queue.run(async () => {
      this.assertUsable();
      const document = await this.loadDocument();
      this.loaded = true;
      if (document === null) {
        this.setState("signedOut");
        return;
      }
      if (document.identity !== null) this.identity = fromStoredIdentity(document.identity);
      if (document.identity === null || document.tokens === null) {
        this.setState("signedOut");
        return;
      }
      await this.tokens.hydrate();
      try {
        await this.tokens.ensureFresh();
      } catch (error) {
        if (this.failToSignedOut(error)) return;
        throw error;
      }
      await this.refreshChain();
      if (this.state === "trusted") await this.refreshPendingDevices();
      if (this.state === "trusted") await this.runVaultFlows();
      this.ensureLink();
    });
  }

  /**
   * How each device is reached right now (detailed design §2.8). Main reads it
   * when it renders a device row; the map only ever contains devices this
   * process holds an open route to.
   */
  get connectionPaths(): ConnectionPathPort {
    return this.connectionPathSelector;
  }

  /** Drop listeners, the link and in-memory keys. The persisted session is unaffected. */
  async dispose(): Promise<void> {
    this.disposed = true;
    this.stopLink();
    this.forgetRecoveryKey();
    this.pairingController.dispose();
    this.connectionPathSelector.dispose();
    this.changeListeners.clear();
    this.tokenListeners.clear();
    this.ledgerClient = null;
    this.tokens.forget();
    this.zeroIdentity();
  }

  getSnapshot(): AccountSnapshot {
    const document = this.documents.current();
    const trust = this.ledgerClient?.state() ?? null;
    const identity = this.identity;
    const linkState = this.link?.state();
    const sharingEnabled = this.sharingEnabled();
    const relayReachable = linkState === "ready" ? true : linkState === "backoff" ? false : null;
    // Never expose the mutable relay table or use it to establish trust. It
    // also includes pending devices and stale sharing flags for offline peers.
    const devicePresence = new Map<string, Pick<DevicePresence, "online" | "sharing">>();
    const presence = this.presence();
    if (relayReachable && this.state === "trusted" && trust !== null) {
      for (const deviceId of trust.devices.keys()) {
        if (deviceId === identity?.deviceId) {
          devicePresence.set(deviceId, { online: true, sharing: sharingEnabled });
          continue;
        }
        const peer = presence.get(deviceId);
        if (peer?.online && !peer.signedOut) {
          devicePresence.set(deviceId, { online: true, sharing: peer.sharing });
        }
      }
    }
    return {
      relayReachable,
      sharingEnabled,
      relayHostReady: this.channels?.hostReady() ?? false,
      devicePresence,
      state: this.state,
      disabledReason: this.disabledReason,
      pendingDevices: this.state === "trusted" ? this.pendingDevices : [],
      withdrawals: this.withdrawals.list(),
      accountId: document?.accountId ?? null,
      email: document?.email ?? null,
      deviceId: identity?.deviceId ?? document?.identity?.deviceId ?? null,
      deviceLabel: identity?.label ?? document?.identity?.label ?? null,
      platform: identity?.platform ?? document?.identity?.platform ?? null,
      hostId: identity?.hostId ?? document?.identity?.hostId ?? null,
      genesisHash: this.ledgerClient?.genesisHashPinned() ?? document?.genesisHash ?? null,
      head: trust === null ? null : { seq: trust.headSeq, headHash: trust.headHash },
      secretProtection: this.options.protector.protection,
      trust,
      authorizedControllerIds: this.authorizedControllerIds(),
      hosts: hostCandidates(trust, identity?.deviceId ?? null, this.presence()),
    };
  }

  onChange(listener: (snapshot: AccountSnapshot) => void): Unsubscribe {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  onAccessToken(listener: (event: AccessTokenEvent) => void): Unsubscribe {
    this.tokenListeners.add(listener);
    return () => this.tokenListeners.delete(listener);
  }

  /**
   * `POST /v1/auth/challenge` then `/login`. The resulting state is decided by
   * the chain: empty with a setup code is `genesisPending`, self absent is
   * `pendingPairing`, self present is `trusted`, self removed is `removed`.
   */
  async signIn(input: SignInInput): Promise<void> {
    await this.queue.run(async () => {
      this.assertUsable();
      await this.loadDocument();
      const identity = await this.ensureIdentity();
      const challenge = await this.client.challenge();
      const device: LoginDevice = loginDevice(identity, this.options.signing, {
        relayOrigin: this.options.relayOrigin,
        challenge: challenge.challenge,
      });
      const request: LoginRequest = {
        email: input.email,
        password: input.password,
        ...(input.setupCode === undefined || input.setupCode.length === 0 ? {} : { setupCode: input.setupCode }),
        device,
      };
      const response = await this.client.login(request);
      // A new login must not inherit a previous session's link or sharing choice.
      if (this.state === "trusted" && response.account.accountId !== this.documents.current()?.accountId) {
        await this.withdraw("signed_out");
      }
      this.stopLink();
      await this.documents.update(({ sharing: _sharing, ...document }) => ({
        ...document,
        accountId: response.account.accountId,
        email: input.email,
      }));
      await this.tokens.adopt(response);
      this.ledgerClient = this.createLedger(identity);
      this.vaultCurrent = null;
      this.rotationReconciled = false;
      this.vaultFailure = null;
      await this.refreshChain();
      if (this.state === "trusted") await this.refreshPendingDevices();
      if (this.state === "trusted") await this.runVaultFlows();
      this.ensureLink();
    });
  }

  /**
   * Write the genesis entry, pin its hash and become `trusted`. Only valid in
   * `genesisPending`.
   */
  async completeGenesis(input: CompleteGenesisInput): Promise<void> {
    await this.queue.run(async () => {
      this.assertUsable();
      if (this.state !== "genesisPending") throw new AccountStateError("completeGenesis", this.state);
      const identity = this.requireIdentity();
      const ledger = this.requireLedger();
      // A recovery key leaves this object the moment the genesis entry commits or
      // the append fails: either way the user has to generate a new one, which is
      // what §3.9 asks for.
      let recoveryKey: Uint8Array | null = input.includeRecovery ? this.takeRecoveryKey() : null;
      let seed: Uint8Array | null = null;
      try {
        let options: { recovery?: RecoveryDescriptor; cosign?: EntryCosign } = {};
        if (recoveryKey !== null) {
          const built = await this.recoveryGenesis(recoveryKey);
          options = built.options;
          seed = built.seed;
        }
        const result = await ledger.append(ledger.buildGenesis(descriptorOf(identity), options));
        await this.documents.update((document) => ({ ...document, genesisHash: result.entryHash }));
        this.setState("trusted");
        // Becoming trusted opens the device list: read the pending rows now so
        // the account page's pair picker does not stay empty until a later pull.
        await this.refreshPendingDevices();
      } finally {
        seed?.fill(0);
        recoveryKey?.fill(0);
        recoveryKey = null;
      }
    });
  }

  /** Revoke this device's token family and clear the tokens; keep the identity. */
  async signOut(): Promise<void> {
    await this.queue.run(async () => {
      this.assertUsable();
      await this.withdraw("signed_out");
      // Stop admitting routes before waiting for the relay to revoke the session.
      this.stopLink();
      const hadSession =
        this.tokens.currentAccessToken() !== null || this.tokens.refreshExpiresAt() !== null;
      if (hadSession) {
        try {
          await this.client.logout();
        } catch (error) {
          // The session is going away either way; a rejected or unreachable
          // logout must not leave the user signed in locally.
          if (!isRelayError(error)) throw error;
        }
      }
      await this.tokens.clear();
      if (this.state === "disabled") await this.discardTrust();
      this.ledgerClient = null;
      this.vaultCurrent = null;
      this.rotationReconciled = false;
      this.setState("signedOut");
    });
  }

  async changePassword(input: ChangePasswordInput): Promise<void> {
    await this.queue.run(async () => {
      this.assertUsable();
      if (this.state !== "trusted") throw new AccountStateError("changePassword", this.state);
      await this.client.changePassword({ oldPassword: input.current, newPassword: input.next });
    });
  }

  /** Rename this device through `device.update`; only the device may rename itself. */
  async setDeviceLabel(label: string): Promise<void> {
    await this.queue.run(async () => {
      this.assertUsable();
      const identity = this.requireIdentity();
      if (this.state !== "trusted") throw new AccountStateError("setDeviceLabel", this.state);
      const normalized = normalizeDeviceLabel(label);
      const ledger = this.requireLedger();
      await ledger.append(ledger.buildSelfLabel(normalized));
      const renamed = withLabel(identity, normalized);
      this.identity = renamed;
      await this.documents.update((document) => ({ ...document, identity: toStoredIdentity(renamed) }));
      this.emit();
    });
  }

  /** Append `device.remove`; removing this device leaves the account `removed`. */
  async removeDevice(deviceId: string): Promise<void> {
    await this.queue.run(async () => {
      this.assertUsable();
      if (this.state !== "trusted") throw new AccountStateError("removeDevice", this.state);
      const ledger = this.requireLedger();
      await ledger.append(ledger.buildDeviceRemove(deviceId, "user"));
      const removedSelf = deviceId === this.requireIdentity().deviceId;
      if (removedSelf) this.stopLink();
      this.setState(removedSelf ? "removed" : "trusted");
    });
  }

  /** `DELETE /v1/devices/{deviceId}`: clear a `pending` device row (design §2.4). */
  async clearPendingDevice(deviceId: string): Promise<void> {
    await this.queue.run(async () => {
      this.assertUsable();
      if (this.state !== "trusted") throw new AccountStateError("clearPendingDevice", this.state);
      await this.client.deleteDevice(deviceId);
      if (this.pendingDevices.some((row) => row.deviceId === deviceId)) {
        this.pendingDevices = this.pendingDevices.filter((row) => row.deviceId !== deviceId);
        this.emit();
      }
    });
  }

  async createControlCode(): Promise<{ code: string; expiresAt: string }> {
    return this.queue.run(async () => {
      this.requireControlSession("createControlCode");
      const device = descriptorOf(this.requireIdentity());
      const code = mintControlCode(this.options.crypto);
      const { expiresAt } = await this.client.createControlCode({ code, device });
      this.requireControlSession("createControlCode");
      return { code, expiresAt };
    });
  }

  async refreshControlAuthorization(): Promise<void> {
    await this.queue.run(async () => {
      this.requireControlSession("refreshControlAuthorization");
      await this.refreshChain();
    });
  }

  async authorizeControlCode(code: string): Promise<void> {
    await this.queue.run(async () => {
      this.requireControlHost();
      await this.refreshChain();
      const { self, hostId } = this.requireControlHost();
      const { device } = await this.client.redeemControlCode({ code });
      const { devices } = await this.client.devices();
      verifyController(device, self.deviceId, devices, this.options.crypto);
      const { trust } = this.requireControlHost();
      if (!trust.devices.has(device.deviceId)) {
        const ledger = this.requireLedger();
        const add = ledger.buildDeviceAdd(device, {
          via: "pairing",
          pairingId: encodeBase64Url(this.options.crypto.randomBytes(8)),
          vaultAccess: false,
        });
        await ledger.append((state) => {
          // Recheck on every conflict retry, before signing another entry.
          this.requireControlHost();
          if (!state || state.everSeen.has(device.deviceId)) throw invalidRequest("device already seen");
          return add(state);
        });
      }
      const current = this.requireControlHost().trust;
      if (!matchesLedgerIdentity(device, current)) throw invalidRequest("control device differs from ledger");
      const grant = {
        accountId: current.account, genesisHash: current.genesisHash,
        localDeviceId: self.deviceId, hostId,
        deviceId: device.deviceId, signPub: device.signPub, noisePub: device.noisePub,
      };
      await this.documents.update((document) => {
        this.requireControlHost();
        const others = (document.controlGrants ?? []).filter((item) =>
          item.deviceId !== grant.deviceId || item.localDeviceId !== grant.localDeviceId ||
          item.accountId !== grant.accountId);
        return { ...document, controlGrants: [...others, grant] };
      });
      this.emit();
    });
  }

  /**
   * What this relay implements (design §6). A relay without the endpoints
   * answers `404`, which means "not supported" rather than a failure.
   */
  async accountCapabilities(): Promise<{ directedPairing: boolean; passwordReset: boolean }> {
    this.assertUsable();
    try {
      return await this.client.accountCapabilities();
    } catch (error) {
      if (isRelayError(error) && (error.httpStatus === 404 || error.httpStatus === 405)) {
        return { directedPairing: false, passwordReset: false };
      }
      throw error;
    }
  }

  /** This device's own inbox: only requests it takes part in, and never a code. */
  async listDirectedRequests(): Promise<readonly DirectedRequest[]> {
    return this.queue.run(async () => {
      this.requireControlSession("listDirectedRequests");
      const { requests } = await this.client.listDirectedPairings();
      // The inbox is what refreshes the account page on a timer and on the
      // manual Refresh; a trusted Host re-reads its pending devices with it so
      // a phone that just signed in shows up in the pair picker.
      if (this.state === "trusted") await this.refreshPendingDevices();
      return requests;
    });
  }

  /**
   * Start a request for one directed pair; `role` is this device's own role.
   * A second start for the same live pair answers with the same request and
   * never mints a replacement code (design §5).
   */
  async startDirectedPairing(input: { peerDeviceId: string; role: "host" | "controller" }): Promise<DirectedResult> {
    return this.queue.run(async () => {
      this.requireControlSession("startDirectedPairing");
      const result = await this.client.createDirectedPairing({ peerDeviceId: input.peerDeviceId, role: input.role });
      this.requireControlSession("startDirectedPairing");
      return result;
    });
  }

  /** The peer accepts or declines; the initiator cancels. None of them authorizes. */
  async respondDirectedPairing(input: { id: string; action: "accept" | "decline" | "cancel" }): Promise<DirectedResult> {
    return this.queue.run(async () => {
      this.requireControlSession("respondDirectedPairing");
      return this.client.respondDirectedPairing(input.id, { action: input.action });
    });
  }

  /**
   * The Host's half of directed pairing (design §5, §6): redeem this request's
   * code once, revalidate the controller against the relay's own rows and this
   * chain, admit it with `vaultAccess: false` when it is not on the ledger yet,
   * save the one-way grant locally and only then report the result. A failure
   * after redemption reports `failed` and is rethrown: the code is gone, so the
   * user has to start a new request rather than retry the old one.
   */
  async authorizeDirectedPairing(input: { id: string; code: string }): Promise<void> {
    await this.queue.run(async () => {
      this.requireControlHost("authorizeDirectedPairing");
      await this.refreshChain();
      const { self, hostId } = this.requireControlHost("authorizeDirectedPairing");
      const { device } = await this.client.authorizeDirectedPairing(input.id, { code: input.code });
      try {
        const { devices } = await this.client.devices();
        verifyController(device, self.deviceId, devices, this.options.crypto);
        const { trust } = this.requireControlHost("authorizeDirectedPairing");
        if (!trust.devices.has(device.deviceId)) {
          const ledger = this.requireLedger();
          const add = ledger.buildDeviceAdd(device, {
            via: "pairing",
            pairingId: encodeBase64Url(this.options.crypto.randomBytes(8)),
            vaultAccess: false,
          });
          await ledger.append((state) => {
            // Recheck on every conflict retry, before signing another entry.
            this.requireControlHost("authorizeDirectedPairing");
            if (!state || state.everSeen.has(device.deviceId)) throw invalidRequest("device already seen");
            return add(state);
          });
        }
        const current = this.requireControlHost("authorizeDirectedPairing").trust;
        if (!matchesLedgerIdentity(device, current)) throw invalidRequest("the paired device differs from the ledger");
        const grant = {
          accountId: current.account, genesisHash: current.genesisHash,
          localDeviceId: self.deviceId, hostId,
          deviceId: device.deviceId, signPub: device.signPub, noisePub: device.noisePub,
        };
        await this.documents.update((document) => {
          this.requireControlHost("authorizeDirectedPairing");
          const others = (document.controlGrants ?? []).filter((item) =>
            item.deviceId !== grant.deviceId || item.localDeviceId !== grant.localDeviceId ||
            item.accountId !== grant.accountId);
          return { ...document, controlGrants: [...others, grant] };
        });
      } catch (error) {
        await this.reportDirectedResult(input.id, "failed");
        throw error;
      }
      await this.reportDirectedResult(input.id, "granted");
      this.emit();
    });
  }

  /** Best effort: the relay's record of the outcome must never mask the local one. */
  private async reportDirectedResult(id: string, outcome: "granted" | "failed"): Promise<void> {
    try {
      await this.client.reportDirectedPairing(id, { outcome });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.options.log?.(`directed pairing result was not delivered: ${detail}`);
    }
  }

  /**
   * Withdraw one controller's local grant (design §6). The device stays on the
   * account and on the ledger; only this Host's one-way consent goes, and every
   * route that depended on it closes now.
   */
  async revokeController(deviceId: string): Promise<void> {
    await this.queue.run(async () => {
      const host = this.requireControlHost("revokeController");
      if (deviceId === host.self.deviceId) throw invalidRequest("a Host cannot revoke its own access");
      await this.documents.update((document) => {
        const current = this.requireControlHost("revokeController");
        const grants = (document.controlGrants ?? []).filter((item) =>
          item.deviceId !== deviceId || item.accountId !== current.trust.account ||
          item.genesisHash !== current.trust.genesisHash || item.localDeviceId !== current.self.deviceId ||
          item.hostId !== current.hostId);
        return { ...document, controlGrants: grants };
      });
      this.link?.revalidateInboundControl();
      this.channels?.revalidate();
      this.publishSharing();
      this.emit();
    });
  }

  /**
   * `POST /v1/auth/password/reset` (design §4): an unexpired, unused reset code,
   * the new password and this device's proof. It never adopts tokens, so the
   * caller stays signed out and goes back to sign-in with the email filled.
   */
  async resetPassword(input: { email: string; resetCode: string; newPassword: string }): Promise<void> {
    await this.queue.run(async () => {
      this.assertUsable();
      await this.loadDocument();
      const identity = await this.ensureIdentity();
      const challenge = await this.client.challenge();
      const device: LoginDevice = loginDevice(identity, this.options.signing, {
        relayOrigin: this.options.relayOrigin,
        challenge: challenge.challenge,
      });
      await this.client.resetPassword({
        email: input.email,
        resetCode: input.resetCode,
        newPassword: input.newPassword,
        device,
      });
    });
  }

  /** The Desktop confirmation changes sharing only, never the directed grants. */
  async setSharing(enabled: boolean): Promise<void> {
    await this.queue.run(async () => {
      this.assertUsable();
      if (this.options.sharing) throw new AccountStateError("setSharing", this.state);
      if (!enabled && this.sharingEnabled()) await this.withdraw("sharing_disabled");
      await this.documents.update(({ sharing: _sharing, ...document }) => {
        const { self, hostId, trust } = this.requireControlHost("setSharing");
        if (!enabled) return document;
        return {
          ...document,
          sharing: { accountId: trust.account, genesisHash: trust.genesisHash, localDeviceId: self.deviceId, hostId },
        };
      });
      this.publishSharing();
      this.emit();
    });
  }

  private async withdraw(reason: WithdrawalReason): Promise<void> {
    const device = this.trustedDevice();
    if (!device) return;
    const targets: string[] = [];
    for (const { descriptor } of device.trust.devices.values()) {
      if (descriptor.deviceId !== device.self.deviceId && descriptor.hostId && descriptor.wrapPub) {
        targets.push(descriptor.deviceId);
      }
    }
    this.withdrawing = true;
    try {
      this.link?.revalidateInboundControl();
      if (targets.length) {
        await this.withdrawals.enqueue(targets, reason);
        await this.channels?.withdrawExisting();
      }
      if (reason === "signed_out" && this.link?.state() === "ready") {
        this.link.send({ type: "presence.set", sharing: false, signedOut: true });
      }
    } finally {
      this.withdrawing = false;
    }
  }

  /** Re-read external consent without restarting the device link or changing grants. */
  refreshSharing(): void {
    if (this.disposed || !this.options.sharing) return;
    this.publishSharing();
    this.emit();
  }

  private sharingEnabled(): boolean {
    if (this.withdrawing) return false;
    if (this.options.identityMode === "controlOnly") {
      return this.trustedDevice() !== null && (this.options.sharing?.() ?? false);
    }
    const host = this.controlHost();
    if (!host) return false;
    if (this.options.sharing) return this.options.sharing();
    const choice = this.documents.current()?.sharing;
    return choice !== undefined && choice.accountId === host.trust.account &&
      choice.genesisHash === host.trust.genesisHash && choice.localDeviceId === host.self.deviceId &&
      choice.hostId === host.hostId;
  }

  private publishSharing(): void {
    this.channels?.revalidate();
    if (this.link?.state() === "ready") {
      this.link.send({ type: "presence.set", sharing: this.sharingEnabled() });
    }
  }

  /** A retained factory must never dial as a different login. */
  transportFactory(targetDeviceId: string): () => Promise<RelayTransportConnection> {
    const channels = this.channels;
    return async () => {
      if (!channels || this.channels !== channels) {
        throw new RelayError({ code: "PEER_OFFLINE", message: "device link unavailable" });
      }
      return channels.connect(targetDeviceId);
    };
  }

  canControlThisHost(deviceId: string): boolean {
    return this.authorizedControllerIds().includes(deviceId);
  }

  private authorizedControllerIds(): string[] {
    const document = this.documents.current();
    const trust = this.trust();
    if (this.disposed || this.state !== "trusted" || !document?.controlGrants?.length ||
        !trust || !this.identity || this.tokens.currentAccessToken() === null) return [];
    return authorizedControllers(document, descriptorOf(this.identity), trust);
  }

  private requireControlSession(operation: string): void {
    this.assertUsable();
    if ((this.state !== "pendingPairing" && this.state !== "trusted") || this.tokens.currentAccessToken() === null) {
      throw new AccountStateError(operation, this.state);
    }
  }

  private trustedDevice() {
    if (this.disposed || this.state !== "trusted" || !this.identity || this.tokens.currentAccessToken() === null) {
      return null;
    }
    const self = descriptorOf(this.identity);
    const trust = this.trust();
    if (!trust || trust.account !== this.documents.current()?.accountId || !matchesLedgerIdentity(self, trust)) return null;
    return { self, trust };
  }

  private controlHost() {
    const device = this.trustedDevice();
    if (!device || device.self.hostId === null || device.self.wrapPub === null) return null;
    return { ...device, hostId: device.self.hostId };
  }

  private requireControlHost(operation = "authorizeControlCode") {
    this.assertUsable();
    const host = this.controlHost();
    if (!host) throw new AccountStateError(operation, this.state);
    return host;
  }

  /** The folded trust state, or `null` before genesis. */
  trust(): TrustState | null {
    return this.ledgerClient?.state() ?? null;
  }

  /** The pinned genesis hash, once this device has one. */
  genesisHash(): string | null {
    return this.ledgerClient?.genesisHashPinned() ?? this.documents.current()?.genesisHash ?? null;
  }

  /**
   * The §3.13 pairing port: the state machine checks live here, the mailbox
   * itself in `PairingController`. `create` and `accept` need a trusted chain,
   * because the creator is the one that appends `device.add`; `join` is what a
   * `pendingPairing` device does; `cancel` only has to know the mailbox.
   */
  private createPairingPort(controller: PairingController): PairingService {
    return {
      create: async () => {
        this.assertUsable();
        this.requirePairingState("pairingCreate");
        return controller.create();
      },
      join: async (code: string) => {
        this.assertUsable();
        if (this.state !== "pendingPairing" && this.state !== "trusted") {
          throw new AccountStateError("pairingJoin", this.state);
        }
        await controller.join(code);
      },
      accept: async (input) => {
        this.assertUsable();
        this.requirePairingState("pairingAccept");
        this.requireMailbox(controller, input.pairingId);
        await controller.accept({ grantVault: input.grantVault });
      },
      cancel: async (input) => {
        this.assertUsable();
        this.requireMailbox(controller, input.pairingId);
        await controller.cancel({ reason: input.reason });
      },
      snapshot: () => controller.getSnapshot(),
    };
  }

  /** A mailbox is opened and confirmed from a trusted device only (§3.8). */
  private requirePairingState(operation: string): void {
    if (this.state !== "trusted") throw new AccountStateError(operation, this.state);
  }

  /**
   * The §3.9 recovery port. `create` mints R and keeps it here — not in the
   * document, not in a snapshot — and `discard` or a committed genesis entry is
   * what clears it. Generating a new one wipes the previous key first, so two
   * recovery keys never coexist.
   */
  private createRecoveryPort(): RecoveryService {
    return {
      create: () => {
        this.assertUsable();
        if (this.state !== "genesisPending") throw new AccountStateError("recoveryCreate", this.state);
        this.forgetRecoveryKey();
        const key = this.options.crypto.randomBytes(RECOVERY_KEY_BYTES);
        this.recoveryKey = key;
        return { recoveryKey: encodeRecoveryKey(key) };
      },
      pending: () => this.recoveryKey !== null,
      discard: () => this.forgetRecoveryKey(),
      use: (recoveryKey) => this.recoveryUse(recoveryKey),
      confirmReview: (input) => this.recoveryConfirmReview(input),
      replace: (input) => this.recoveryReplace(input),
    };
  }

  /** Take the held key for the genesis entry; it leaves this object for good. */
  private takeRecoveryKey(): Uint8Array {
    const key = this.recoveryKey;
    this.recoveryKey = null;
    if (key === null) {
      throw new RelayError({
        code: "RECOVERY_KEY_INVALID",
        message: "no recovery key was created for this account",
      });
    }
    return key;
  }

  /**
   * Join with the recovery key (§3.9, P-11). The chain is the only authority:
   * the key must be the one in force at the head, and the new device may only
   * add itself. The review gate that follows is what stops a stolen key from
   * silently resuming a user's sharing — see `decideState`.
   */
  private async recoveryUse(code: string): Promise<void> {
    this.assertUsable();
    if (this.state !== "pendingPairing") throw new AccountStateError("recoveryUse", this.state);
    const key = decodeRecoveryKey(code);
    if (key === null) {
      throw new RelayError({
        code: "RECOVERY_KEY_INVALID",
        message: `a recovery key is ${RECOVERY_CODE_CHARACTERS} Crockford characters`,
      });
    }
    const identity = this.requireIdentity();
    const seed = deriveRecoverySignSeed(key, this.options.crypto);
    try {
      const signPub = encodeBase64Url(recoverySignPub(key, this.options.crypto));
      const after = await this.refreshChain();
      // A chain the fold rejected already turned this into `disabled`; there is
      // nothing to append to and no state to report.
      if (after === "disabled") return;
      const ledger = this.requireLedger();
      const at = ledger.headAppendedAt();
      const trust = ledger.state();
      const active = trust === null || at === null ? null : recoveryAt(trust, at);
      if (active === null || active.signPub !== signPub) {
        throw new RelayError({
          code: "RECOVERY_KEY_INVALID",
          message: "this recovery key is not the one in force on this account's chain",
        });
      }
      await ledger.append(
        ledger.buildDeviceAdd(descriptorOf(identity), { vaultAccess: true, via: "recovery" }),
        { id: "recovery", seed },
      );
      await this.documents.update((document) => ({ ...document, reviewPending: true }));
      this.setState("recoveryReview");
    } finally {
      seed.fill(0);
      key.fill(0);
    }
  }

  /**
   * Finish the review (§3.9, P-11). The key is asked for again because a
   * restart is exactly when "this device is on the chain" must not be taken as
   * the user's consent: whoever holds R proved it, and the devices they dropped
   * are removed before sharing resumes.
   */
  private async recoveryConfirmReview(input: RecoveryConfirmInput): Promise<void> {
    this.assertUsable();
    if (this.state !== "recoveryReview") throw new AccountStateError("recoveryConfirmReview", this.state);
    const identity = this.requireIdentity();
    const remove = [...new Set(input.remove)];
    if (remove.includes(identity.deviceId)) {
      throw invalidRequest("the review cannot remove the device that is finishing it");
    }
    const key = decodeRecoveryKey(input.recoveryKey);
    if (key === null) {
      throw new RelayError({
        code: "RECOVERY_KEY_INVALID",
        message: `a recovery key is ${RECOVERY_CODE_CHARACTERS} Crockford characters`,
      });
    }
    try {
      const signPub = encodeBase64Url(recoverySignPub(key, this.options.crypto));
      const after = await this.refreshChain();
      // The chain moved under the review: this device was removed, or the flag
      // was cleared elsewhere. Either way the caller has to look again.
      if (after !== "recoveryReview") throw new AccountStateError("recoveryConfirmReview", after);
      const ledger = this.requireLedger();
      const at = ledger.headAppendedAt();
      const trust = ledger.state();
      const active = trust === null || at === null ? null : recoveryAt(trust, at);
      if (active === null || active.signPub !== signPub) {
        throw new RelayError({
          code: "RECOVERY_KEY_INVALID",
          message: "this recovery key is not the one in force on this account's chain",
        });
      }
      for (const deviceId of remove) {
        await ledger.append(ledger.buildDeviceRemove(deviceId, "recovery_review"));
      }
      // §3.9: open the recovery wrap and close the old vault's upload gate
      // before leaving the review; a chain without `vault.set` skips both.
      await this.unpackRecoveryVault(key);
      await this.documents.update((document) => ({ ...document, reviewPending: false }));
      this.setState("trusted");
      await this.runVaultFlows();
    } finally {
      key.fill(0);
    }
  }

  /**
   * Replace R (§3.9, P-10). The new key always co-signs the `recovery.set`; the
   * old one co-signs too when the caller still holds it, and that second
   * signature is what makes the change take effect at once instead of after the
   * 72-hour wait. A key that does not decode, or does not match the one in force,
   * simply does not co-sign: §3.9 then falls back to the wait rather than
   * refusing, because the user may legitimately have lost the old key.
   */
  private async recoveryReplace(input: RecoveryReplaceInput = {}): Promise<RecoveryReplacement> {
    this.assertUsable();
    if (this.state !== "trusted") throw new AccountStateError("recoveryReplace", this.state);
    const next = this.options.crypto.randomBytes(RECOVERY_KEY_BYTES);
    let nextSeed: Uint8Array | null = null;
    let oldKey: Uint8Array | null = null;
    let oldSeed: Uint8Array | null = null;
    let oldCosigner: RecoveryCosigner | null = null;
    try {
      const { wrapPub } = await this.recoveryWrapKeyFor(next);
      nextSeed = deriveRecoverySignSeed(next, this.options.crypto);
      const descriptor: RecoveryDescriptor = {
        signPub: encodeBase64Url(recoverySignPub(next, this.options.crypto)),
        wrapPub,
      };
      const recoveryNew = recoveryCosigner(this.options.signing, nextSeed);
      const ledger = this.requireLedger();
      const at = ledger.headAppendedAt();
      const trust = ledger.state();
      const active = trust === null || at === null ? null : recoveryAt(trust, at);
      if (active !== null) {
        // §3.4 rule 5: a replacement while a key is in force must carry that
        // key's co-signature, so it cannot be swapped by whoever holds a device.
        // A missing or different key is therefore an error, not a silent wait.
        oldKey = input.currentRecoveryKey === undefined ? null : decodeRecoveryKey(input.currentRecoveryKey);
        const oldSignPub = oldKey === null ? null : encodeBase64Url(recoverySignPub(oldKey, this.options.crypto));
        if (oldKey === null || oldSignPub !== active.signPub) {
          oldKey?.fill(0);
          oldKey = null;
          throw new RelayError({
            code: "RECOVERY_KEY_INVALID",
            message: "the key in force has to co-sign its replacement; this one does not match it",
          });
        }
        oldSeed = deriveRecoverySignSeed(oldKey, this.options.crypto);
        oldCosigner = recoveryCosigner(this.options.signing, oldSeed);
      }
      // Both signatures present means no waiting period (§3.9).
      const cosign: EntryCosign =
        oldCosigner === null ? { recoveryNew } : { recoveryNew, recoveryOld: oldCosigner };
      await ledger.append(ledger.buildRecoverySet(descriptor, cosign));
      const appendedAt = ledger.headAppendedAt();
      // §3.9 also starts a vault rotation once the new key is in force; the vault
      // object store (§6.9) is not built yet, so there is nothing to rotate.
      const effectiveAt =
        oldSeed === null && appendedAt !== null
          ? new Date(Date.parse(appendedAt) + RECOVERY_PENDING_MS).toISOString()
          : null;
      return { recoveryKey: encodeRecoveryKey(next), effectiveAt };
    } finally {
      nextSeed?.fill(0);
      oldSeed?.fill(0);
      oldKey?.fill(0);
      next.fill(0);
    }
  }

  /**
   * The recovery descriptor and co-signature the genesis entry carries (§3.9).
   * `wrapPub` comes from host-core: the wrapping derivation runs there only.
   */
  private async recoveryGenesis(key: Uint8Array): Promise<{
    options: { recovery: RecoveryDescriptor; cosign: EntryCosign };
    seed: Uint8Array;
  }> {
    const { wrapPub } = await this.recoveryWrapKeyFor(key);
    const seed = deriveRecoverySignSeed(key, this.options.crypto);
    return {
      options: {
        recovery: {
          signPub: encodeBase64Url(recoverySignPub(key, this.options.crypto)),
          wrapPub,
        },
        cosign: { recoveryNew: recoveryCosigner(this.options.signing, seed) },
      },
      seed,
    };
  }

  /**
   * The recovery key's wrapping half from host-core (§3.9, §6.8). The port is
   * required: without it no genesis or replacement carrying a recovery key can
   * be written. An older host build answering only `wrapPub` is still
   * accepted, and the recipient is derived here as a fallback; when host-core
   * answers `{ wrapPub, recipient }`, its recipient is the one used to
   * address the recovery wrap.
   */
  private async recoveryWrapKeyFor(key: Uint8Array): Promise<RecoveryWrapKey> {
    const port = this.options.recoveryWrap;
    if (port === undefined) {
      throw new RelayError({
        code: RELAY_CLIENT_ERROR_CODES.unsupported,
        message: "this build cannot derive a recovery wrapping key",
      });
    }
    const answer = await port.wrapPubOf(key);
    if (typeof answer === "string") {
      return { wrapPub: answer, recipient: recoveryRecipientOf(answer, this.options.crypto) };
    }
    return { wrapPub: requireWrapPub(answer.wrapPub), recipient: requireRecipient(answer.recipient) };
  }

  /** The last vault step failure for diagnostics; `null` after a clean step. */
  vaultError(): string | null {
    return this.vaultFailure;
  }

  /**
   * Turn on the account vault for this device (§10.4, §6.10): the first device
   * with vault access creates the vault key, wraps it for every vault-access
   * device and the recovery key in force, publishes `vault.set { generation: 1 }`
   * and switches host-core with mode `create`. When the chain already points
   * at a vault, this device joins it instead (mode `join`). Errors propagate to
   * the caller: this is an explicit user action.
   */
  async enableVaultSync(): Promise<void> {
    await this.queue.run(async () => {
      this.assertUsable();
      if (this.state !== "trusted") throw new AccountStateError("enableVaultSync", this.state);
      const rotator = this.vault;
      if (rotator === null) {
        throw new RelayError({
          code: RELAY_CLIENT_ERROR_CODES.unsupported,
          message: "this build has no account vault port",
        });
      }
      await this.refreshChain();
      if (this.state !== "trusted") throw new AccountStateError("enableVaultSync", this.state);
      const snapshot = this.vaultChainSnapshot();
      if (snapshot === null) throw invalidRequest("the account has no trust chain");
      let result: VaultCreationResult;
      const existing = snapshot.state.vault;
      if (
        existing !== undefined &&
        this.vaultCurrent?.vaultId === existing.vaultId &&
        this.vaultCurrent.generation === existing.generation
      ) {
        return;
      }
      if (existing === undefined) {
        result = await rotator.create();
      } else {
        const join = await rotator.join(snapshot);
        result = { status: "joined", vaultId: existing.vaultId, generation: existing.generation, join };
      }
      this.vaultFailure = null;
      this.vaultCurrent = { vaultId: result.vaultId, generation: result.generation };
      this.emit();
    });
  }

  /**
   * The vault steps that follow a trust-chain refresh while this device is
   * trusted: reconcile host-core's rotation record once per session, join the
   * chain's vault when this device is not on it, and rotate when trigger
   * entries appeared after the latest `vault.set` (§6.10). A failure is kept in
   * `vaultError()` and logged instead of escaping into a link pull; the next
   * refresh retries.
   */
  private async runVaultFlows(): Promise<void> {
    const rotator = this.vault;
    if (rotator === null || this.disposed || this.state !== "trusted") return;
    if (this.vaultActor() === null) return;
    try {
      await this.reconcileVaultOnce(rotator);
      await this.joinVaultIfNeeded(rotator);
      await this.rotateVaultIfNeeded(rotator);
      this.vaultFailure = null;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.vaultFailure = detail;
      this.options.log?.(`vault step failed: ${detail}`);
    }
  }

  /** §6.10 crash recovery: reconcile host-core's rotation record against the chain after login. */
  private async reconcileVaultOnce(rotator: VaultRotator): Promise<void> {
    if (this.rotationReconciled) return;
    const result: VaultRecoveryResult = await rotator.recover();
    if (result.status === "committed") {
      this.vaultCurrent = { vaultId: result.vaultId, generation: result.generation };
    } else if (result.status === "aborted" && result.join.status === "joined") {
      this.vaultCurrent = { vaultId: result.join.vaultId, generation: result.join.generation };
    }
    this.rotationReconciled = true;
  }

  /** §6.10 step 6: fetch this device's wrap for the chain's vault, unwrap and switch to it. */
  private async joinVaultIfNeeded(rotator: VaultRotator): Promise<void> {
    const snapshot = this.vaultChainSnapshot();
    const vault = snapshot?.state.vault;
    if (snapshot === null || vault === undefined) return;
    if (this.vaultCurrent?.vaultId === vault.vaultId && this.vaultCurrent.generation === vault.generation) {
      return;
    }
    const self = this.requireIdentity().deviceId;
    if (snapshot.state.devices.get(self)?.vaultAccess !== true) return;
    const joined = await rotator.join(snapshot);
    if (joined.status === "joined") {
      this.vaultCurrent = { vaultId: joined.vaultId, generation: joined.generation };
    } else if (joined.reason === "no_wrap") {
      this.options.log?.("the relay holds no wrapped vault key for this device yet");
    }
  }

  /** §6.10 step 0–6: rotate when a trigger entry follows the latest `vault.set`. */
  private async rotateVaultIfNeeded(rotator: VaultRotator): Promise<void> {
    const snapshot = this.vaultChainSnapshot();
    if (snapshot === null || snapshot.state.vault === undefined) return;
    const self = this.requireIdentity().deviceId;
    if (snapshot.state.devices.get(self)?.vaultAccess !== true) return;
    if (rotator.needsRotation(snapshot).length === 0) return;
    const result: RotationResult = await rotator.rotate();
    if (result.status === "committed") {
      this.vaultCurrent = { vaultId: result.vaultId, generation: result.generation };
    } else if (result.status === "aborted") {
      this.vaultCurrent =
        result.join.status === "joined"
          ? { vaultId: result.join.vaultId, generation: result.join.generation }
          : { vaultId: result.vaultId, generation: result.generation };
    }
  }

  private vaultActor(): VaultActor | null {
    const identity = this.identity;
    const accountId = this.documents.current()?.accountId ?? null;
    if (this.disposed || identity === null || accountId === null) return null;
    if (this.tokens.currentAccessToken() === null) return null;
    return {
      relayOrigin: this.options.relayOrigin,
      accountId,
      deviceId: identity.deviceId,
      signSeed: identity.signSeed,
    };
  }

  private vaultChainSnapshot(): VaultChainSnapshot | null {
    const ledger = this.ledgerClient;
    const state = ledger?.state() ?? null;
    if (ledger === null || state === null) return null;
    return { state, headAppendedAt: ledger.headAppendedAt(), records: ledger.ledgerRecords() };
  }

  private vaultChainPort(): VaultChainPort {
    return {
      snapshot: () => this.vaultChainSnapshot(),
      refresh: async () => {
        await this.refreshChain();
        return this.vaultChainSnapshot();
      },
      appendVaultSet: async ({ expectedHead, vaultId, generation }) => {
        const ledger = this.requireLedger();
        return ledger.appendOnce(ledger.buildVaultSet(vaultId, generation), expectedHead);
      },
    };
  }

  /**
   * §3.9 `confirmReview`: a device admitted with the recovery key opens the
   * recovery wrap and closes the old vault's upload gate, so the rotation that
   * the review's `device.remove` entries trigger can read the old vault. A
   * chain without `vault.set`, or a build without host-core, skips this.
   */
  private async unpackRecoveryVault(recoveryKey: Uint8Array): Promise<void> {
    const host = this.options.vaultHost;
    if (host === undefined) return;
    const ledger = this.requireLedger();
    const trust = ledger.state();
    const vault = trust?.vault;
    if (trust === null || trust === undefined || vault === undefined) return;
    const at = ledger.headAppendedAt();
    const active = at === null ? null : recoveryAt(trust, at);
    if (active === null) return;
    const wrap = await this.recoveryWrapKeyFor(recoveryKey);
    if (wrap.wrapPub !== active.wrapPub) {
      throw invalidRequest("host-core's recovery wrapping key differs from the one this account's chain holds");
    }
    const found = await this.client.getVaultWrap(vault.vaultId, wrap.recipient);
    if (found === null) {
      throw new RelayError({
        code: "VAULT_KEY_UNTRUSTED",
        message: "the relay holds no wrapped vault key for the recovery key",
      });
    }
    const verified = verifyWrapObject(found, trust, { crypto: this.options.crypto, recipient: wrap.recipient });
    if (!verified.ok) {
      throw new RelayError({
        code: "VAULT_KEY_UNTRUSTED",
        message: `the recovery wrap was refused: ${verified.reason}`,
        reason: verified.reason,
      });
    }
    await host.unwrapVaultKey({
      accountId: trust.account,
      vaultId: vault.vaultId,
      generation: vault.generation,
      recipient: wrap.recipient,
      enc: found.enc,
      ct: found.ct,
      recoveryKey: encodeBase64Url(recoveryKey),
    });
    await host.markRotationPending({ vaultId: vault.vaultId });
  }

  private forgetRecoveryKey(): void {
    this.recoveryKey?.fill(0);
    this.recoveryKey = null;
  }

  /**
   * The mailbox the caller names must be the one open here. A dialog holding a
   * stale `pairingId` gets `PAIRING_EXPIRED` — the same answer as for a mailbox
   * the relay already dropped, because retrying helps in neither case (§3.8).
   */
  private requireMailbox(controller: PairingController, pairingId: string): void {
    const open = controller.getSnapshot();
    if (open === null || open.pairingId !== pairingId) {
      throw new RelayError({ code: "PAIRING_EXPIRED", message: "this pairing mailbox is not open" });
    }
  }

  /**
   * Creator, step 6 (§3.8): append `device.add` and report the head the joiner
   * has to check. The ledger signs the entry and records it in `ownSigned`, so
   * the new device folds it as ours rather than as a stranger's.
   */
  private async admitDevice(input: {
    descriptor: DeviceDescriptor;
    pairingId: string;
    vaultAccess: boolean;
  }): Promise<{ genesisHash: string; headHash: string }> {
    const ledger = this.requireLedger();
    const appended = await ledger.append(
      ledger.buildDeviceAdd(input.descriptor, {
        vaultAccess: input.vaultAccess,
        via: "pairing",
        pairingId: input.pairingId,
      }),
    );
    const genesisHash = ledger.genesisHashPinned();
    if (genesisHash === null) {
      throw new RelayError({ code: "LEDGER_INVALID", message: "the chain has no genesis entry" });
    }
    return { genesisHash, headHash: appended.head.headHash };
  }

  /**
   * Joiner (§3.8): pull the chain and answer whether it holds this device at the
   * head the creator named. A pull that fails is not an answer — the caller sees
   * the failure instead of a silent "no".
   */
  private async confirmChain(input: {
    genesisHash: string;
    headHash: string;
    deviceId: string;
  }): Promise<boolean> {
    await this.queue.run(async () => {
      this.assertUsable();
      await this.refreshChain();
    });
    const ledger = this.ledgerClient;
    const trust = ledger?.state() ?? null;
    if (ledger === null || trust === null) return false;
    if (ledger.genesisHashPinned() !== input.genesisHash) return false;
    return trust.headHash === input.headHash && trust.devices.has(input.deviceId);
  }

  /**
   * A `pairing.event` frame from the device link (§2.8). It can only advance a
   * mailbox this device already holds; a failure has no caller to report to, so
   * it goes to the diagnostic log instead of being swallowed.
   */
  private onPairingEvent(event: { pairingId: string; event: "joined" | "accepted" | "closed" }): void {
    void this.pairingController.handleEvent(event).catch((error: unknown) => {
      const detail = error instanceof Error ? error.message : String(error);
      this.options.log?.(`pairing event failed: ${detail}`);
    });
  }

  /**
   * Start the device link once there is a token to present (§3.10). The link is
   * additive: without an injected socket factory the service never opens one,
   * so nothing earlier changes.
   */
  private ensureLink(): void {
    if (this.disposed || this.link !== null) return;
    // A device the relay blocked is never connected again, even after a restart
    // of the service: only a fresh sign-in can clear `removed`.
    if (this.state === "removed") return;
    const sockets = this.options.sockets;
    if (sockets === undefined) return;
    const identity = this.identity;
    if (identity === null) return;
    // Without an access token there is nothing to present in `link.hello`; the
    // next sign-in calls this again.
    if (this.tokens.currentAccessToken() === null) return;
    const link: DeviceLink = new DeviceLink({
      relayOrigin: this.options.relayOrigin,
      deviceId: identity.deviceId,
      signSeed: identity.signSeed,
      signing: this.options.signing,
      accessToken: () => this.tokens.currentAccessToken(),
      sockets,
      timers: this.timers,
      assist: this.connectionPathSelector,
      pullLedger: async () => {
        await channels.refresh();
        if (this.link === link) this.emit();
      },
      onRouteFrame: (frame) => channels.frame(frame),
      onData: (id, bytes) => channels.data(id, bytes),
      inboundControlRefusal: (deviceId) => {
        if (!this.canControlThisHost(deviceId)) return "PEER_UNTRUSTED";
        return this.sharingEnabled() ? null : "PEER_NOT_SHARING";
      },
      presence: () => ({
        sharing: this.sharingEnabled(),
        // The link is stopped on sign-out, so this is only ever `true` in the
        // window between the tokens clearing and `stopLink` running.
        signedOut: this.tokens.currentAccessToken() === null,
      }),
      onPresenceChanged: () => {
        channels.revalidate();
        this.emit();
      },
      onRoute: (event) => {
        if (event.type === "closed") channels.closed(event.route.routeId, event.code);
        this.emit();
      },
      onStateChange: (state) => {
        if (state !== "ready") {
          channels.reset();
          this.pullInFlight = null;
        }
        this.emit();
      },
      onLedgerAcked: () => this.emit(),
      onPairingEvent: (event) => this.onPairingEvent(event),
      onBlocked: () => this.onDeviceBlocked(),
      ...(this.options.log === undefined ? {} : { log: this.options.log }),
      ...(this.options.random === undefined ? {} : { random: this.options.random }),
    });
    const channels = new RelayChannels({
      link,
      timers: this.timers,
      crypto: this.options.crypto,
      deviceId: identity.deviceId,
      secret: identity.noiseSecret,
      trust: () => this.trustedDevice()?.trust ?? null,
      sharing: () => this.sharingEnabled(),
      authorize: (id) => this.canControlThisHost(id),
      accept: identity.hostId && identity.wrapSecret ? this.options.acceptRelay : undefined,
      withdrawals: this.withdrawals,
      onWithdrawal: this.options.onWithdrawal,
      hashAt: (seq) => {
        const record = this.documents.current()?.records.find(({ entry }) => entry.seq === seq);
        return record ? entryHash(record.entry, this.options.crypto) : undefined;
      },
      onFork: () => this.setState("disabled", "ledger_fork"),
      pull: () => this.pullChainFromLink(),
    });
    this.channels = channels;
    this.link = link;
    link.start();
  }

  /**
   * A ledger pull that the link asked for. Single-flight, because
   * `ledger.updated` can arrive twice while a pull is still running, and two
   * concurrent folds on one `LedgerClient` would interleave its state.
   */
  private pullChainFromLink(): Promise<void> {
    const inFlight = this.pullInFlight;
    if (inFlight !== null) return inFlight;
    const link = this.link;
    const started = this.queue.run(async () => {
      if (this.disposed || !link || this.link !== link || this.state === "removed" || this.state === "disabled") return;
      await this.refreshChain();
      if (this.state === "trusted") await this.refreshPendingDevices();
      if (this.state === "trusted") await this.runVaultFlows();
    })
      .finally(() => {
        if (this.pullInFlight === started) this.pullInFlight = null;
      });
    this.pullInFlight = started;
    return started;
  }

  /** Close the link; the routes it carried are gone, so no path may survive. */
  private stopLink(): void {
    const link = this.link;
    this.link = null;
    this.channels = null;
    this.pullInFlight = null;
    link?.stop();
    this.connectionPathSelector.reset();
  }

  /** `DEVICE_BLOCKED` is terminal: the relay removed this device (§3.10). */
  private onDeviceBlocked(): void {
    this.stopLink();
    if (this.state === "removed") return;
    this.setState("removed");
  }

  /** Presence the link reports for the other devices; empty without a link. */
  private presence(): ReadonlyMap<string, DevicePresence> {
    return this.link?.presence() ?? EMPTY_PRESENCE;
  }

  // AccountDocuments caches a read before validating the document. Retain a
  // failed load so a retry cannot mistake that empty cache for a new install.
  private initialDocumentLoad?: Promise<AccountDocument | null>;

  private async loadDocument(): Promise<AccountDocument | null> {
    if (this.loaded) return this.documents.current();
    this.initialDocumentLoad ??= this.documents.load();
    const document = await this.initialDocumentLoad;
    const stored = document?.identity;
    // A null Host ID is also valid on older full identities. Never rewrite a
    // signed descriptor or decode a wrapping secret on a controller.
    if (stored != null && (this.options.identityMode === "controlOnly") !== (stored.wrapSecret === null)) {
      throw invalidRequest("the stored identity is incompatible with this device mode");
    }
    delete this.initialDocumentLoad;
    this.loaded = true;
    return document;
  }

  /** The identity, created and persisted on first use (before any login). */
  private async ensureIdentity(): Promise<DeviceIdentity> {
    if (this.identity !== null) return this.identity;
    const document = await this.loadDocument();
    if (document?.identity !== null && document?.identity !== undefined) {
      this.identity = fromStoredIdentity(document.identity);
      return this.identity;
    }
    const created = createDeviceIdentity({
      crypto: this.options.crypto,
      platform: this.options.platform,
      label: this.options.deviceLabel ?? this.options.platform,
      hostId: this.options.hostId ?? null,
      identityMode: this.options.identityMode ?? "full",
      now: this.clock,
    });
    await this.documents.update((document) => ({ ...document, identity: toStoredIdentity(created) }));
    this.identity = created;
    return created;
  }

  private createLedger(identity: DeviceIdentity): LedgerClient {
    return new LedgerClient({
      client: this.client,
      identity,
      signing: this.options.signing,
      crypto: this.options.crypto,
      storage: accountLedgerStorage(this.documents),
      accountId: () => this.documents.current()?.accountId ?? null,
      now: this.clock,
    });
  }

  /**
   * Read the relay-reported rows that are still `pending` (detailed design
   * §2.4): a trusted device sees every row, and anything else only itself, so
   * the list is read only while `trusted` (P-08). A failed read keeps the last
   * known rows: they are display-only hints, and a transient outage must not
   * fail a chain refresh or wipe a row the user is about to clear.
   */
  private async refreshPendingDevices(): Promise<void> {
    if (this.disposed || this.state !== "trusted" || this.tokens.currentAccessToken() === null) {
      this.pendingDevices = [];
      return;
    }
    try {
      const { devices } = await this.client.devices();
      if (this.disposed || this.state !== "trusted") return;
      const pending: PendingDeviceRow[] = [];
      for (const row of devices) {
        if (row.relayState !== "pending") continue;
        pending.push({
          deviceId: row.deviceId,
          label: row.label,
          platform: row.platform,
          createdAt: row.createdAt,
          lastSeenAt: row.lastSeenAt,
        });
      }
      if (samePendingDevices(this.pendingDevices, pending)) return;
      this.pendingDevices = pending;
      this.emit();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.options.log?.(`pending device list could not be read: ${detail}`);
    }
  }

  /**
   * Reload the local copy, pull what is missing, persist the head and decide
   * the state. A broken chain disables the account instead of being repaired.
   */
  private async refreshChain(): Promise<AccountState> {
    const identity = this.requireIdentity();
    const ledger = this.ledgerClient ?? this.createLedger(identity);
    this.ledgerClient = ledger;
    try {
      await ledger.load();
      await ledger.pull();
    } catch (error) {
      if (this.failToDisabled(error)) return this.state;
      throw error;
    }
    // A pull that the link asked for can finish after sign-out; it must not
    // resurrect the session it was started for.
    if (this.tokens.currentAccessToken() === null) {
      this.ledgerClient = null;
      return this.state;
    }
    const trust = ledger.state();
    if (trust && (trust.account !== this.documents.current()?.accountId ||
        (trust.devices.has(identity.deviceId) && !matchesLedgerIdentity(descriptorOf(identity), trust)))) {
      this.setState("disabled", "ledger_invalid");
      return this.state;
    }
    this.setState(this.decideState(ledger.state()));
    return this.state;
  }

  /**
   * Where the chain says this device is (§3.13). The persisted review flag
   * outranks "this device is on the chain": a device admitted with the recovery
   * key stays in `recoveryReview` across restarts until the user confirms which
   * devices to keep (§3.9).
   */
  private decideState(trust: TrustState | null): AccountState {
    const deviceId = this.requireIdentity().deviceId;
    if (trust === null) return "genesisPending";
    if (trust.devices.has(deviceId)) return this.reviewPending() ? "recoveryReview" : "trusted";
    if (trust.everSeen.has(deviceId)) return "removed";
    return "pendingPairing";
  }

  /** The persisted "review not finished" flag; only `confirmReview` clears it. */
  private reviewPending(): boolean {
    return this.documents.current()?.reviewPending === true;
  }

  /** Map a ledger failure to `disabled`; false when the error is not ours. */
  private failToDisabled(error: unknown): boolean {
    if (!isRelayError(error)) return false;
    if (error.code === "LEDGER_FORK") {
      this.setState("disabled", "ledger_fork");
      return true;
    }
    if (error.code === "LEDGER_INVALID" || error.code === "LEDGER_UNSIGNED_SELF") {
      this.setState("disabled", error.reason === "genesis_mismatch" ? "genesis_changed" : "ledger_invalid");
      return true;
    }
    return false;
  }

  private failToSignedOut(error: unknown): boolean {
    if (!isRelayError(error)) return false;
    if (error.code === "RELAY_AUTH_REQUIRED" || error.httpStatus === 401) {
      this.endSession();
      return true;
    }
    return false;
  }

  /** The session ended on the relay side; keep the identity and the local chain. */
  private endSession(): void {
    if (this.state === "signedOut") return;
    this.stopLink();
    this.ledgerClient = null;
    this.setState("signedOut");
  }

  /** P-21: after a genesis mismatch, forget the old chain so a re-login re-decides. */
  private async discardTrust(): Promise<void> {
    await this.documents.update((document) => ({
      ...document,
      genesisHash: null,
      head: null,
      records: [],
      ownSigned: [],
    }));
  }

  private requireIdentity(): DeviceIdentity {
    if (this.identity === null) throw new RelayError({ code: "RELAY_AUTH_REQUIRED", message: "not signed in" });
    return this.identity;
  }

  private requireLedger(): LedgerClient {
    if (this.ledgerClient === null) {
      this.ledgerClient = this.createLedger(this.requireIdentity());
    }
    return this.ledgerClient;
  }

  private assertUsable(): void {
    if (this.disposed) throw new AccountStateError("use after dispose", this.state);
  }

  private setState(state: AccountState, reason: DisabledReason | null = null): void {
    const trustChanged = (this.state === "trusted") !== (state === "trusted");
    this.state = state;
    this.disabledReason = reason;
    if (state !== "trusted") this.pendingDevices = [];
    if (state !== "trusted" && this.documents.current()?.sharing) {
      // Block immediately, including synchronous link failures. Document writes
      // serialize with token updates and any in-flight change of consent.
      this.publishSharing();
      void this.documents.update(({ sharing: _sharing, ...document }) => document).catch(() => {
        this.options.log?.("could not clear the local sharing choice");
      });
    } else if (trustChanged && this.options.sharing) {
      this.publishSharing();
    } else {
      // A ledger update can revoke a peer even when our own state stays trusted.
      this.channels?.revalidate();
    }
    this.emit();
  }

  private emit(): void {
    const snapshot = this.getSnapshot();
    for (const listener of [...this.changeListeners]) listener(snapshot);
  }

  private zeroIdentity(): void {
    const identity = this.identity;
    if (identity === null) return;
    identity.signSeed.fill(0);
    identity.noiseSecret.fill(0);
    identity.wrapSecret?.fill(0);
    this.identity = null;
  }
}

/**
 * Presence the service hands to `hosts`. Shared and empty, so a service with no
 * link allocates nothing and reports every Host as offline.
 */
  /** Same rows in the same order, so an unchanged read never emits a snapshot. */
function samePendingDevices(
  left: readonly PendingDeviceRow[],
  right: readonly PendingDeviceRow[],
): boolean {
  return left.length === right.length &&
    left.every((row, index) => {
      const other = right[index];
      return other !== undefined && row.deviceId === other.deviceId && row.label === other.label &&
        row.platform === other.platform && row.createdAt === other.createdAt &&
        row.lastSeenAt === other.lastSeenAt;
    });
}

const EMPTY_PRESENCE: ReadonlyMap<string, DevicePresence> = new Map();

/**
 * The Hosts in the folded chain, with the presence the link reported. `online`
 * is `false` for a device the relay never mentioned, and for all of them while
 * there is no link.
 */
function hostCandidates(
  trust: TrustState | null,
  selfDeviceId: string | null,
  presence: ReadonlyMap<string, DevicePresence>,
): HostCandidate[] {
  if (trust === null) return [];
  const hosts: HostCandidate[] = [];
  for (const [deviceId, device] of trust.devices) {
    const hostId = device.descriptor.hostId;
    if (hostId === null || deviceId === selfDeviceId) continue;
    hosts.push({
      deviceId,
      hostId,
      label: device.descriptor.label,
      online: presence.get(deviceId)?.online ?? false,
    });
  }
  return hosts;
}

/**
 * Reject a `wrapPub` that is not a 32-byte base64url key: a malformed input
 * must fail here rather than become wrap or descriptor bytes.
 */
function requireWrapPub(wrapPub: string): string {
  if (decodeBase64Url(wrapPub, 32) === null) {
    throw invalidRequest("host-core's recovery wrapping key is not a 32-byte base64url value");
  }
  return wrapPub;
}

/** Check the shape of host-core's recovery recipient (`recovery-` + 12 Crockford characters). */
function requireRecipient(recipient: string): string {
  if (!/^recovery-[0-9a-hjkmnp-tv-z]{12}$/.test(recipient)) {
    throw invalidRequest("host-core's recovery recipient is not a recovery recipient id");
  }
  return recipient;
}

/** Legacy fallback: derive the recovery recipient locally from a bare `wrapPub` (§3.9). */
function recoveryRecipientOf(wrapPub: string, crypto: CryptoProvider): string {
  const bytes = decodeBase64Url(wrapPub, 32);
  if (bytes === null) throw invalidRequest("host-core's recovery wrapping key is not a 32-byte base64url value");
  return recoveryRecipient(bytes, crypto);
}
