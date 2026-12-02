import type { DeviceDescriptor, LedgerHead, LoginDevice, LoginRequest, RecoveryDescriptor } from "@pi-harbor/shared/relay";
import type { CryptoProvider, WebSocketFactory } from "../protocol/crypto.js";
import { type TrustState, recoveryAt } from "../protocol/ledger-fold.js";
import {
  decodeRecoveryKey,
  deriveRecoverySignSeed,
  encodeRecoveryKey,
  RECOVERY_CODE_CHARACTERS,
  RECOVERY_KEY_BYTES,
  recoverySignPub,
} from "../protocol/recovery-codes.js";
import { encodeBase64Url } from "../protocol/encoding.js";
import { RECOVERY_PENDING_MS } from "../protocol/ledger-fold.js";
import { RelayAccountClient } from "./client.js";
import { AccountStateError, invalidRequest, isRelayError, RELAY_CLIENT_ERROR_CODES, RelayError } from "./errors.js";
import {
  createDeviceIdentity,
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
import { DeviceLink, type DevicePresence, type LinkTimerPort, systemTimers } from "./link.js";
import {
  type ConnectionPathPort,
  ConnectionPathSelector,
  type DirectChannel,
  type P2pDialer,
} from "./path.js";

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
 * Where the recovery key's wrapping public key comes from (§3.9, §6.7). That
 * derivation runs in host-core and nowhere else, so the service asks for the
 * public half instead of computing it — two implementations of a clamp is how a
 * recovery key ends up unlocking nothing.
 */
export interface RecoveryWrapPort {
  /** `wrapPub` as base64url, for the recovery descriptor; throws if it cannot derive. */
  wrapPubOf(recoveryKey: Uint8Array): Promise<string>;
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
 * `device.add` is appended with this device's ledger client. Out of scope here,
 * and deliberately absent: recovery keys (§3.9), the end-to-end channel
 * (§3.11), connectors (§3.12) and vault keys (§6). The state `recoveryReview`
 * exists so a later implementation can enter it without changing the shape
 * Main consumes.
 */
export class DefaultAccountService {
  private readonly options: AccountServiceOptions;
  private readonly clock: () => number;
  private readonly documents: AccountDocuments;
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
  /** The ledger pull the link asked for, while it is running. */
  private pullInFlight: Promise<void> | null = null;
  private state: AccountState = "signedOut";
  private disabledReason: DisabledReason | null = null;
  private loaded = false;
  private disposed = false;

  constructor(options: AccountServiceOptions) {
    this.options = options;
    this.clock = options.now ?? (() => Date.now());
    this.documents = new AccountDocumentsImpl(options.store, {
      relayOrigin: options.relayOrigin,
      now: this.clock,
    });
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
    return {
      state: this.state,
      disabledReason: this.disabledReason,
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
      await this.documents.update((document) => ({
        ...document,
        accountId: response.account.accountId,
        email: input.email,
      }));
      await this.tokens.adopt(response);
      this.ledgerClient = this.createLedger(identity);
      await this.refreshChain();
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
      this.stopLink();
      await this.tokens.clear();
      if (this.state === "disabled") await this.discardTrust();
      this.ledgerClient = null;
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
    });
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
      // §3.9 also unpacks the recovery-wrapped vault key here and marks a
      // rotation pending. The vault object store (§6.9) is not built yet, so a
      // chain without `vault.set` has nothing to unpack and the review completes.
      await this.documents.update((document) => ({ ...document, reviewPending: false }));
      this.setState("trusted");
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
    const port = this.options.recoveryWrap;
    if (port === undefined) {
      throw new RelayError({
        code: RELAY_CLIENT_ERROR_CODES.unsupported,
        message: "this build cannot derive a recovery wrapping key",
      });
    }
    const next = this.options.crypto.randomBytes(RECOVERY_KEY_BYTES);
    let nextSeed: Uint8Array | null = null;
    let oldKey: Uint8Array | null = null;
    let oldSeed: Uint8Array | null = null;
    let oldCosigner: RecoveryCosigner | null = null;
    try {
      const wrapPub = await port.wrapPubOf(next);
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
    const port = this.options.recoveryWrap;
    if (port === undefined) {
      throw new RelayError({
        code: RELAY_CLIENT_ERROR_CODES.unsupported,
        message: "this build cannot derive a recovery wrapping key",
      });
    }
    const wrapPub = await port.wrapPubOf(key);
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
    const link = new DeviceLink({
      relayOrigin: this.options.relayOrigin,
      deviceId: identity.deviceId,
      signSeed: identity.signSeed,
      signing: this.options.signing,
      accessToken: () => this.tokens.currentAccessToken(),
      sockets,
      timers: this.timers,
      assist: this.connectionPathSelector,
      pullLedger: () => this.pullChainFromLink(),
      presence: () => ({
        sharing: this.options.sharing?.() ?? false,
        // The link is stopped on sign-out, so this is only ever `true` in the
        // window between the tokens clearing and `stopLink` running.
        signedOut: this.tokens.currentAccessToken() === null,
      }),
      onPresenceChanged: () => this.emit(),
      onRoute: () => this.emit(),
      onStateChange: () => this.emit(),
      onLedgerAcked: () => this.emit(),
      onPairingEvent: (event) => this.onPairingEvent(event),
      onBlocked: () => this.onDeviceBlocked(),
      ...(this.options.log === undefined ? {} : { log: this.options.log }),
      ...(this.options.random === undefined ? {} : { random: this.options.random }),
    });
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
    const started: Promise<void> = this.refreshChain()
      .then(() => undefined)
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

  private async loadDocument(): Promise<AccountDocument | null> {
    if (this.loaded) return this.documents.current();
    const document = await this.documents.load();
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
      storage: accountLedgerStorage(this.documents),
      accountId: () => this.documents.current()?.accountId ?? null,
      now: this.clock,
    });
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
    this.state = state;
    this.disabledReason = reason;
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
    identity.wrapSecret.fill(0);
    this.identity = null;
  }
}

/**
 * Presence the service hands to `hosts`. Shared and empty, so a service with no
 * link allocates nothing and reports every Host as offline.
 */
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
