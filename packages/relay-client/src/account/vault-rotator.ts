/*
 * Vault rotation and vault join orchestration (detailed design §6.10 §6.8,
 * overview design §10.4 §10.6; task HC-09).
 *
 * Every external action goes through an injected port: host-core's private
 * `configSync.account.*` RPCs, the trust chain (`vault.set` with a CAS
 * `expectedHead`), the relay's vault key store, and this platform's crypto and
 * clock. Nothing here performs I/O on its own, so a test can drive the whole
 * state machine with fakes.
 *
 * One rotator belongs to one signed-in device. `rotate()` runs steps 0–6 of
 * §6.10: close the upload gate on the old vault, stage a new vault, wrap the
 * new key for every recipient, CAS `vault.set`, and either reconcile
 * (`committed`) or abort, delete the staged vault and join the winner. A crash
 * anywhere leaves host-core's rotation record behind; `recover()` reconciles it
 * against the chain once the device is signed in again.
 */
import { type LedgerRecord, type WrapObject, WrapRecipientSchema, VaultIdSchema } from "@pi-harbor/shared/relay";
import * as Value from "typebox/value";
import type { CryptoProvider } from "../protocol/crypto.js";
import { applyRecord, recoveryAt, type TrustState } from "../protocol/ledger-fold.js";
import { signWrapObject, verifyWrapObject, wrapRecipients, type WrapRecipient } from "../vault-keys.js";
import type { RelayAccountClient } from "./client.js";
import { invalidRequest, isRelayError, RelayError } from "./errors.js";
import type { AppendResult } from "./ledger.js";

/** Seconds in the §6.10 step 7 cleanup window are not enforced here; the relay GCs isolated vaults. */

/** One recipient host-core sealed the vault key for (`configSync.account.wrapVaultKey`, §6.8). */
export interface SealedWrap {
  readonly recipient: string;
  readonly enc: string;
  readonly ct: string;
  readonly ctHash?: string;
}

/** The three answers of `configSync.account.reconcileRotation` (§6.8, §6.10). */
export type ReconcileOutcome = "committed" | "aborted" | "none";

export interface ReconcileRotationResult {
  readonly outcome: ReconcileOutcome;
  /**
   * The staged vault from host-core's rotation record, when it had one. Only
   * needed after a crash: it tells the rotator which vault on the relay to
   * delete when the chain never adopted it (§6.10 crash recovery).
   */
  readonly stagedVaultId?: string;
}

/**
 * host-core's private account RPCs (§6.8). Arguments and answers are exactly
 * the table in §6.8; `syncNow` is the existing `configSync.syncNow` (§6.10
 * step 1) and may be absent when the host cannot pull on demand.
 */
export interface VaultHostPort {
  /** §6.10 step 0: close the upload gate of `vaultId`. */
  markRotationPending(input: { readonly vaultId: string }): Promise<void>;
  /** §6.10 step 1: pull and merge from the old vault one last time. */
  syncNow?(): Promise<void>;
  /** §6.10 step 2: create the staged vault and record the switch. */
  stageRotation(input: {
    readonly accountId: string;
    readonly oldVaultId: string;
    readonly newGeneration: number;
  }): Promise<{ readonly stagedVaultId: string }>;
  /** §6.10 step 5: committed/aborted against the chain's latest `vault.set`. */
  reconcileRotation(input: {
    readonly chainVaultId: string;
    readonly chainGeneration: number;
  }): Promise<ReconcileRotationResult>;
  /** §6.10 step 3: seal the vault key for every recipient. `ctHash` is `SHA-256(enc || ct)`. */
  wrapVaultKey(input: {
    readonly accountId: string;
    readonly vaultId: string;
    readonly generation: number;
    readonly recipients: readonly WrapRecipient[];
  }): Promise<{ readonly wraps: readonly SealedWrap[] }>;
  /** §6.10 step 6: open the wrap addressed to `recipient` (the recovery wrap with `recoveryKey`, base64url). */
  unwrapVaultKey(input: {
    readonly accountId: string;
    readonly vaultId: string;
    readonly generation: number;
    readonly recipient: string;
    readonly enc: string;
    readonly ct: string;
    readonly recoveryKey?: string;
  }): Promise<void>;
  /** §10.4: first vault key of the account; the key stays in host-core. */
  createVaultKey(input: { readonly accountId: string }): Promise<{ readonly vaultId: string }>;
  /** §6.5: switch host-core's active backend to the account vault. */
  configure(input: {
    readonly relayOrigin: string;
    readonly accountId: string;
    readonly deviceId: string;
    readonly vaultId: string;
    readonly generation: number;
    readonly mode: "create" | "join";
  }): Promise<void>;
  /** §6.8 `clear`: `superseded` drops only the old vault's key and cache. */
  clear(input: { readonly scope: "signOut" | "removed" | "superseded"; readonly vaultId?: string }): Promise<void>;
}

/** The relay's vault key store (`/v1/vaults/{vaultId}/keys/{recipient}`, `DELETE /v1/vaults/{vaultId}`). */
export interface VaultRelayPort {
  putWrap(vaultId: string, recipient: string, wrap: WrapObject): Promise<void>;
  /** `null` when the relay has no wrap for that recipient yet. */
  getWrap(vaultId: string, recipient: string): Promise<WrapObject | null>;
  deleteVault(vaultId: string): Promise<void>;
}

/** The folded chain plus the records it was folded from. */
export interface VaultChainSnapshot {
  readonly state: TrustState;
  /** `relayAppendedAt` of the head record; decides the recovery key in force (§3.4). */
  readonly headAppendedAt: string | null;
  readonly records: readonly LedgerRecord[];
}

/** The trust-chain port (§3.7): read, refresh, and CAS `vault.set`. */
export interface VaultChainPort {
  /** The folded chain this device holds; `null` before genesis. */
  snapshot(): VaultChainSnapshot | null;
  /** Pull the chain and fold it; `null` before genesis. */
  refresh(): Promise<VaultChainSnapshot | null>;
  /**
   * Append `vault.set { vaultId, generation }` with `expectedHead` and no
   * conflict retry (§6.10 step 4). A moved head is a lost CAS and throws
   * `LEDGER_CONFLICT`.
   */
  appendVaultSet(input: {
    readonly expectedHead: string;
    readonly vaultId: string;
    readonly generation: number;
  }): Promise<AppendResult>;
}

/** This device, as the vault flows need it. */
export interface VaultActor {
  readonly relayOrigin: string;
  readonly accountId: string;
  readonly deviceId: string;
  /** Ed25519 seed that signs wrap objects (`pi-relay.wrap.v1`). */
  readonly signSeed: Uint8Array;
}

export interface VaultRotatorOptions {
  readonly crypto: CryptoProvider;
  readonly host: VaultHostPort;
  readonly relay: VaultRelayPort;
  readonly chain: VaultChainPort;
  /** Clock for the recovery key in force (§3.4). */
  readonly now: () => number;
  /** The signed-in device, or `null` when there is none. */
  readonly actor: () => VaultActor | null;
  readonly log?: (message: string) => void;
}

/*
 * Rotation triggers (overview design §10.6). After the newest `vault.set` on
 * the chain, any of these means the vault key has to be replaced:
 *
 * - a `device.remove` of a device that held vault access;
 * - a `device.update` that revoked a device's vault access;
 * - a recovery key that is now in force differs from the one the vault was
 *   wrapped for (a `recovery.set` took effect at once, or its 72-hour wait
 *   elapsed since).
 */
export const ROTATION_TRIGGER_KINDS = [
  "device_removed",
  "vault_access_revoked",
  "recovery_key_changed",
] as const;
export type RotationTriggerKind = (typeof ROTATION_TRIGGER_KINDS)[number];

export interface RotationTrigger {
  /** Sequence of the entry that triggered the rotation. */
  readonly seq: number;
  readonly kind: RotationTriggerKind;
  /** The device whose access went away, for the two device triggers. */
  readonly deviceId?: string;
}

export interface RotationTriggerInput {
  readonly records: readonly LedgerRecord[];
  readonly state: TrustState;
  readonly crypto: CryptoProvider;
  /** Current time, ISO 8601, for the recovery key in force. */
  readonly now: string;
}

/**
 * The trigger entries after the chain's latest `vault.set` (§6.10 step 0).
 * Pure: the caller supplies the records, the folded state and the clock.
 */
export function rotationTriggers(input: RotationTriggerInput): RotationTrigger[] {
  const { records, state, crypto, now } = input;
  const vaultSeq = state.vault?.seq;
  if (vaultSeq === undefined) return [];
  const vaultIndex = records.findIndex((record) => record.entry.seq === vaultSeq);
  const vaultRecord = vaultIndex < 0 ? undefined : records[vaultIndex];
  if (vaultRecord === undefined || vaultRecord.entry.kind !== "vault.set") return [];

  // Fold up to the vault entry to learn the recovery key it was wrapped for
  // and the vault access each device held back then.
  const access = new Map<string, boolean>();
  let folded: TrustState | null = null;
  for (let index = 0; index <= vaultIndex; index += 1) {
    const record = records[index];
    if (record === undefined) break;
    trackAccess(record.entry, access);
    const result = applyRecord(folded, record, { crypto });
    if (!result.ok) {
      throw new RelayError({
        code: "LEDGER_INVALID",
        message: `the local chain failed to fold at seq ${result.seq}: ${result.reason}`,
        reason: result.reason,
      });
    }
    folded = result.state;
  }
  const triggers: RotationTrigger[] = [];
  const effectiveAtVault = folded === null ? null : recoveryAt(folded, vaultRecord.relayAppendedAt);

  for (let index = vaultIndex + 1; index < records.length; index += 1) {
    const record = records[index];
    if (record === undefined) break;
    const entry = record.entry;
    if (entry.kind === "device.remove") {
      if (access.get(entry.body.deviceId) === true) {
        triggers.push({ seq: entry.seq, kind: "device_removed", deviceId: entry.body.deviceId });
      }
      access.delete(entry.body.deviceId);
    } else if (entry.kind === "device.update") {
      if (entry.body.vaultAccess !== undefined) {
        const had = access.get(entry.body.deviceId) === true;
        if (entry.body.vaultAccess === false && had) {
          triggers.push({ seq: entry.seq, kind: "vault_access_revoked", deviceId: entry.body.deviceId });
        }
        access.set(entry.body.deviceId, entry.body.vaultAccess);
      }
    } else if (entry.kind === "device.add") {
      access.set(entry.body.device.deviceId, entry.body.vaultAccess);
    }
  }

  const effectiveNow = recoveryAt(state, now);
  if (!sameRecovery(effectiveAtVault, effectiveNow)) {
    triggers.push({ seq: recoverySetSeqOf(records, effectiveNow) ?? vaultSeq, kind: "recovery_key_changed" });
  }
  return triggers;
}

/** What `rotate()` answers (§6.10 steps 0–6). */
export type RotationResult =
  | { readonly status: "not_needed"; readonly triggers: readonly RotationTrigger[] }
  | {
      readonly status: "skipped";
      readonly triggers: readonly RotationTrigger[];
      readonly reason: "no_chain" | "no_vault" | "no_vault_access";
    }
  | {
      readonly status: "committed";
      readonly oldVaultId: string;
      readonly vaultId: string;
      readonly generation: number;
      readonly seq: number;
      readonly triggers: readonly RotationTrigger[];
    }
  | {
      readonly status: "aborted";
      readonly oldVaultId: string;
      readonly stagedVaultId: string;
      readonly vaultId: string;
      readonly generation: number;
      readonly join: VaultJoinResult;
      readonly triggers: readonly RotationTrigger[];
    };

/** Why a device did not join the chain's vault (§6.10 step 6). */
export type VaultJoinSkipReason = "no_chain" | "no_vault" | "no_vault_access" | "no_wrap" | "already_current";

/** What `join()` answers. */
export type VaultJoinResult =
  | { readonly status: "joined"; readonly vaultId: string; readonly generation: number }
  | { readonly status: "skipped"; readonly reason: VaultJoinSkipReason };

/** What `create()` answers: the first vault, or the one another device published first. */
export type VaultCreationResult =
  | { readonly status: "created"; readonly vaultId: string; readonly generation: number; readonly seq: number }
  | { readonly status: "joined"; readonly vaultId: string; readonly generation: number; readonly join: VaultJoinResult };

/** What `recover()` answers for host-core's rotation record (§6.10 crash recovery). */
export type VaultRecoveryResult =
  | { readonly status: "none" }
  | { readonly status: "committed"; readonly vaultId: string; readonly generation: number }
  | {
      readonly status: "aborted";
      /** The staged vault whose relay copy was deleted, when host-core named it. */
      readonly stagedVaultId: string | null;
      readonly vaultId: string;
      readonly generation: number;
      readonly join: VaultJoinResult;
    };

/**
 * The §6.10 state machine and the §10.4/§6.10-step-6 join, driven by injected
 * ports. One instance serves one signed-in device; `actor()` returns `null`
 * after sign-out, so every entry point refuses loudly instead of acting for a
 * stale session.
 */
export class VaultRotator {
  private readonly crypto: CryptoProvider;
  private readonly host: VaultHostPort;
  private readonly relay: VaultRelayPort;
  private readonly chain: VaultChainPort;
  private readonly clock: () => number;
  private readonly actorOf: () => VaultActor | null;

  constructor(options: VaultRotatorOptions) {
    this.crypto = options.crypto;
    this.host = options.host;
    this.relay = options.relay;
    this.chain = options.chain;
    this.clock = options.now;
    this.actorOf = options.actor;
  }

  /**
   * The trigger entries after the chain's latest `vault.set` (§6.10 step 0).
   * Empty when the chain has no vault, no trigger, or the snapshot predates
   * the vault.
   */
  needsRotation(snapshot: VaultChainSnapshot | null): RotationTrigger[] {
    if (snapshot === null) return [];
    return rotationTriggers({
      records: snapshot.records,
      state: snapshot.state,
      crypto: this.crypto,
      now: new Date(this.clock()).toISOString(),
    });
  }

  /**
   * Run §6.10 steps 0–6 for the vault the chain currently points at. A
   * concurrent rotation is resolved by the CAS: whoever loses aborts, deletes
   * its staged vault and joins the winner.
   */
  async rotate(): Promise<RotationResult> {
    const actor = this.requireActor();
    const snapshot = this.chain.snapshot();
    if (snapshot === null) return { status: "skipped", triggers: [], reason: "no_chain" };
    const triggers = this.needsRotation(snapshot);
    const vault = snapshot.state.vault;
    if (vault === undefined) return { status: "skipped", triggers, reason: "no_vault" };
    if (snapshot.state.devices.get(actor.deviceId)?.vaultAccess !== true) {
      return { status: "skipped", triggers, reason: "no_vault_access" };
    }
    if (triggers.length === 0) return { status: "not_needed", triggers };

    // Step 0: close the old vault's upload gate, then let host-core merge once
    // from it (step 1). Both happen before anything is staged.
    await this.host.markRotationPending({ vaultId: vault.vaultId });
    await this.host.syncNow?.();

    // Step 2: stage the new vault.
    const generation = vault.generation + 1;
    const staged = await this.host.stageRotation({
      accountId: actor.accountId,
      oldVaultId: vault.vaultId,
      newGeneration: generation,
    });
    const stagedVaultId = staged.stagedVaultId;

    // Step 3: recipients of the head being CAS'd — the devices that keep vault
    // access plus the recovery key in force — wrapped and uploaded before the
    // CAS so no device ever sees a vault without its wrap.
    const recipients = this.recipientsOf(snapshot);
    await this.wrapAndUpload(actor, stagedVaultId, generation, recipients);

    // Step 4: CAS.
    let appended: AppendResult;
    try {
      appended = await this.chain.appendVaultSet({
        expectedHead: snapshot.state.headHash,
        vaultId: stagedVaultId,
        generation,
      });
    } catch (error) {
      if (!isRelayError(error) || error.code !== "LEDGER_CONFLICT") throw error;
      return this.abortAndJoin(actor, { oldVaultId: vault.vaultId, stagedVaultId, triggers });
    }

    // Step 5a: committed. host-core must agree the staged vault is the chain's.
    const reconciled = await this.host.reconcileRotation({
      chainVaultId: stagedVaultId,
      chainGeneration: generation,
    });
    if (reconciled.outcome !== "committed") {
      throw new RelayError({
        code: "LEDGER_FORK",
        message: `vault.set committed at seq ${appended.seq} but host-core reported ${reconciled.outcome}`,
      });
    }
    // Only the old vault's key and cache on this device go; other devices do
    // the same when they switch, and the relay copy is deleted in step 7.
    await this.host.clear({ scope: "superseded", vaultId: vault.vaultId });
    return {
      status: "committed",
      oldVaultId: vault.vaultId,
      vaultId: stagedVaultId,
      generation,
      seq: appended.seq,
      triggers,
    };
  }

  /**
   * §6.10 step 6: join the vault the chain points at. Fetches this device's
   * wrap, verifies it against the current trust state (wrapper has vault
   * access, `vaultId` and `generation` match, signature valid), unwraps it
   * through host-core and switches host-core to the vault.
   */
  async join(snapshot: VaultChainSnapshot | null = this.chain.snapshot()): Promise<VaultJoinResult> {
    const actor = this.requireActor();
    if (snapshot === null) return { status: "skipped", reason: "no_chain" };
    const state = snapshot.state;
    const vault = state.vault;
    if (vault === undefined) return { status: "skipped", reason: "no_vault" };
    if (state.devices.get(actor.deviceId)?.vaultAccess !== true) {
      return { status: "skipped", reason: "no_vault_access" };
    }
    const wrap = await this.relay.getWrap(vault.vaultId, actor.deviceId);
    if (wrap === null) {
      // Nothing wrapped to this device yet. A freshly admitted device gets its
      // wrap with the next rotation; the caller reports the skip.
      return { status: "skipped", reason: "no_wrap" };
    }
    const verified = verifyWrapObject(wrap, state, { crypto: this.crypto, recipient: actor.deviceId });
    if (!verified.ok) {
      throw new RelayError({
        code: "VAULT_KEY_UNTRUSTED",
        message: `the wrapped vault key for this device was refused: ${verified.reason}`,
        reason: verified.reason,
      });
    }
    await this.host.unwrapVaultKey({
      accountId: actor.accountId,
      vaultId: vault.vaultId,
      generation: vault.generation,
      recipient: actor.deviceId,
      enc: wrap.enc,
      ct: wrap.ct,
    });
    await this.host.configure({
      relayOrigin: actor.relayOrigin,
      accountId: actor.accountId,
      deviceId: actor.deviceId,
      vaultId: vault.vaultId,
      generation: vault.generation,
      mode: "join",
    });
    return { status: "joined", vaultId: vault.vaultId, generation: vault.generation };
  }

  /**
   * First vault of the account (§10.4, §6.10 step 6's starting point): create
   * the vault key, wrap it for every recipient, upload the wraps, publish
   * `vault.set { generation: 1 }` and switch host-core with mode `create`.
   * When the chain already points at a vault, or another device publishes one
   * first, this joins that vault instead.
   */
  async create(): Promise<VaultCreationResult> {
    const actor = this.requireActor();
    const snapshot = this.chain.snapshot();
    if (snapshot === null) throw invalidRequest("the account has no trust chain yet");
    const state = snapshot.state;
    const existing = state.vault;
    if (existing !== undefined) {
      const join = await this.join(snapshot);
      return { status: "joined", vaultId: existing.vaultId, generation: existing.generation, join };
    }
    if (state.devices.get(actor.deviceId)?.vaultAccess !== true) {
      throw new RelayError({
        code: "RELAY_FORBIDDEN",
        message: "this device has no vault access and cannot create the account vault",
      });
    }
    const generation = 1;
    const recipients = this.recipientsOf(snapshot);
    const { vaultId } = await this.host.createVaultKey({ accountId: actor.accountId });
    await this.wrapAndUpload(actor, vaultId, generation, recipients);
    try {
      const appended = await this.chain.appendVaultSet({
        expectedHead: state.headHash,
        vaultId,
        generation,
      });
      await this.host.configure({
        relayOrigin: actor.relayOrigin,
        accountId: actor.accountId,
        deviceId: actor.deviceId,
        vaultId,
        generation,
        mode: "create",
      });
      return { status: "created", vaultId, generation, seq: appended.seq };
    } catch (error) {
      if (!isRelayError(error) || error.code !== "LEDGER_CONFLICT") throw error;
      // Another device published a vault first: drop ours and join theirs.
      await this.relay.deleteVault(vaultId);
      const fresh = await this.chain.refresh();
      const chainVault = fresh?.state.vault;
      if (fresh === null || chainVault === undefined) {
        throw new RelayError({
          code: "LEDGER_INVALID",
          message: "the chain has no vault.set after a vault creation conflict",
        });
      }
      const join = await this.join(fresh);
      return { status: "joined", vaultId: chainVault.vaultId, generation: chainVault.generation, join };
    }
  }

  /**
   * Crash recovery (§6.10): after a restart, host-core still holds a rotation
   * record. Reconcile it against the chain's latest `vault.set`: `committed`
   * keeps the staged vault, `aborted` deletes the staged copy on the relay and
   * joins the chain's vault. `none` means there was no record.
   */
  async recover(): Promise<VaultRecoveryResult> {
    this.requireActor();
    const snapshot = this.chain.snapshot();
    const vault = snapshot?.state.vault;
    if (snapshot === null || vault === undefined) return { status: "none" };
    const reconciled = await this.host.reconcileRotation({
      chainVaultId: vault.vaultId,
      chainGeneration: vault.generation,
    });
    if (reconciled.outcome === "none") return { status: "none" };
    if (reconciled.outcome === "committed") {
      return { status: "committed", vaultId: vault.vaultId, generation: vault.generation };
    }
    const stagedVaultId = reconciled.stagedVaultId ?? null;
    if (stagedVaultId !== null && stagedVaultId !== vault.vaultId) {
      await this.relay.deleteVault(stagedVaultId);
    }
    const join = await this.join(snapshot);
    return {
      status: "aborted",
      stagedVaultId,
      vaultId: vault.vaultId,
      generation: vault.generation,
      join,
    };
  }

  /** Step 5b: reconcile the abort, delete the staged vault, and join a winner's vault. */
  private async abortAndJoin(
    actor: VaultActor,
    input: { readonly oldVaultId: string; readonly stagedVaultId: string; readonly triggers: readonly RotationTrigger[] },
  ): Promise<RotationResult> {
    const { oldVaultId, stagedVaultId, triggers } = input;
    const fresh = await this.chain.refresh();
    const chainVault = fresh?.state.vault;
    if (fresh === null || chainVault === undefined) {
      throw new RelayError({
        code: "LEDGER_INVALID",
        message: "the chain has no vault.set after a vault rotation conflict",
      });
    }
    const reconciled = await this.host.reconcileRotation({
      chainVaultId: chainVault.vaultId,
      chainGeneration: chainVault.generation,
    });
    if (reconciled.outcome === "committed") {
      // The append landed after all (for example a retried response): finish 5a.
      await this.host.clear({ scope: "superseded", vaultId: oldVaultId });
      return {
        status: "committed",
        oldVaultId,
        vaultId: chainVault.vaultId,
        generation: chainVault.generation,
        seq: chainVault.seq,
        triggers,
      };
    }
    if (reconciled.outcome !== "aborted") {
      throw new RelayError({
        code: "LEDGER_INVALID",
        message: `host-core reported ${reconciled.outcome} after a vault rotation conflict`,
      });
    }
    await this.relay.deleteVault(stagedVaultId);
    let join: VaultJoinResult;
    if (chainVault.vaultId === oldVaultId) {
      // Another entry moved the head without rotating the vault; host-core is
      // back on the vault this device already has.
      join = { status: "skipped", reason: "already_current" };
    } else {
      // Another device rotated: join its vault (step 6) and drop the old key.
      join = await this.join(fresh);
      if (join.status === "joined") {
        await this.host.clear({ scope: "superseded", vaultId: oldVaultId });
      }
    }
    return {
      status: "aborted",
      oldVaultId,
      stagedVaultId,
      vaultId: chainVault.vaultId,
      generation: chainVault.generation,
      join,
      triggers,
    };
  }

  /** Seal, sign and upload one wrap object per recipient (§6.10 step 3, §6.7). */
  private async wrapAndUpload(
    actor: VaultActor,
    vaultId: string,
    generation: number,
    recipients: readonly WrapRecipient[],
  ): Promise<void> {
    if (recipients.length === 0) {
      throw invalidRequest("a vault key needs at least one recipient");
    }
    const sealed = await this.host.wrapVaultKey({
      accountId: actor.accountId,
      vaultId,
      generation,
      recipients,
    });
    const wraps: WrapObject[] = [];
    for (const recipient of recipients) {
      const match = sealed.wraps.find((candidate) => candidate.recipient === recipient.recipient);
      if (match === undefined) {
        throw invalidRequest(`host-core did not wrap the vault key for ${recipient.recipient}`);
      }
      wraps.push(
        signWrapObject(this.crypto, { deviceId: actor.deviceId, signSeed: actor.signSeed }, {
          account: actor.accountId,
          vaultId,
          generation,
          recipient: recipient.recipient,
          enc: match.enc,
          ct: match.ct,
          ...(match.ctHash === undefined ? {} : { ctHash: match.ctHash }),
        }),
      );
    }
    for (const wrap of wraps) {
      await this.relay.putWrap(vaultId, wrap.recipient, wrap);
    }
  }

  /** Every device that keeps vault access plus the recovery key in force (§6.10 step 3). */
  private recipientsOf(snapshot: VaultChainSnapshot): WrapRecipient[] {
    const at = snapshot.headAppendedAt ?? new Date(this.clock()).toISOString();
    return wrapRecipients(snapshot.state, at, this.crypto);
  }

  private requireActor(): VaultActor {
    const actor = this.actorOf();
    if (actor === null) {
      throw new RelayError({ code: "RELAY_AUTH_REQUIRED", message: "not signed in" });
    }
    return actor;
  }
}


function trackAccess(entry: LedgerRecord["entry"], access: Map<string, boolean>): void {
  switch (entry.kind) {
    case "genesis":
      access.set(entry.body.device.deviceId, true);
      break;
    case "device.add":
      access.set(entry.body.device.deviceId, entry.body.vaultAccess);
      break;
    case "device.update":
      if (entry.body.vaultAccess !== undefined) access.set(entry.body.deviceId, entry.body.vaultAccess);
      break;
    case "device.remove":
      access.delete(entry.body.deviceId);
      break;
    default:
      break;
  }
}

function sameRecovery(left: TrustState["recovery"]["active"] | null, right: TrustState["recovery"]["active"] | null): boolean {
  if (left === null || left === undefined || right === null || right === undefined) {
    return (left ?? null) === (right ?? null);
  }
  return left.signPub === right.signPub && left.wrapPub === right.wrapPub;
}

function recoverySetSeqOf(records: readonly LedgerRecord[], descriptor: TrustState["recovery"]["active"] | null): number | undefined {
  if (descriptor === null || descriptor === undefined) return undefined;
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const entry = records[index]?.entry;
    if (entry?.kind === "recovery.set" && entry.body.recovery.signPub === descriptor.signPub &&
        entry.body.recovery.wrapPub === descriptor.wrapPub) {
      return entry.seq;
    }
  }
  return undefined;
}

/* --------------------------------------------------------------------------
 * Host RPC adapter and relay adapter
 * ------------------------------------------------------------------------ */

/** Calls one host-core RPC by full method name (`configSync.account.*`, §6.8). */
export type HostRpcCall = (method: string, params?: unknown) => Promise<unknown>;

/**
 * Adapt a `host.call(method, params)` function to `VaultHostPort` (§6.8). Every
 * answer is shape-checked before it flows into the rotator; a malformed answer
 * is an error, never a guess. The adapter exposes no `syncNow`: the caller
 * wires `configSync.syncNow` explicitly if it wants step 1.
 */
export function vaultHostPortFromRpc(call: HostRpcCall): VaultHostPort {
  const account = (method: string, params: unknown): Promise<unknown> =>
    call(`configSync.account.${method}`, params);
  return {
    async markRotationPending({ vaultId }) {
      await account("markRotationPending", { vaultId });
    },
    async stageRotation({ accountId, oldVaultId, newGeneration }) {
      const answer = await account("stageRotation", { accountId, oldVaultId, newGeneration });
      return { stagedVaultId: requiredString(answer, "stagedVaultId", "stageRotation") };
    },
    async reconcileRotation({ chainVaultId, chainGeneration }) {
      const answer = await account("reconcileRotation", { chainVaultId, chainGeneration });
      const outcome = requiredString(answer, "outcome", "reconcileRotation");
      if (outcome !== "committed" && outcome !== "aborted" && outcome !== "none") {
        throw new Error(`host-core answered an unknown reconcileRotation outcome: ${outcome}`);
      }
      const staged = optionalString(answer, "stagedVaultId", "reconcileRotation");
      return staged === undefined ? { outcome } : { outcome, stagedVaultId: staged };
    },
    async wrapVaultKey({ accountId, vaultId, generation, recipients }) {
      const answer = await account("wrapVaultKey", { accountId, vaultId, generation, recipients });
      return { wraps: sealedWrapsOf(answer) };
    },
    async unwrapVaultKey(input) {
      await account("unwrapVaultKey", input);
    },
    async createVaultKey({ accountId }) {
      const answer = await account("createVaultKey", { accountId });
      return { vaultId: requiredString(answer, "vaultId", "createVaultKey") };
    },
    async configure(input) {
      await account("configure", input);
    },
    async clear(input) {
      await account("clear", input);
    },
  };
}

/** The relay vault key store over `RelayAccountClient` (§2.9). */
export function vaultRelayPort(client: Pick<RelayAccountClient, "putVaultWrap" | "getVaultWrap" | "deleteVault">): VaultRelayPort {
  return {
    putWrap: (vaultId, recipient, wrap) => client.putVaultWrap(vaultId, recipient, wrap),
    getWrap: (vaultId, recipient) => client.getVaultWrap(vaultId, recipient),
    deleteVault: (vaultId) => client.deleteVault(vaultId),
  };
}

/** Check a `vault.set` body shape before it is signed; used by callers building their own chain port. */
export function checkVaultSet(vaultId: string, generation: number): { readonly vaultId: string; readonly generation: number } {
  if (!Value.Check(VaultIdSchema, vaultId)) throw invalidRequest("vaultId is not a valid vault identifier");
  if (!Number.isSafeInteger(generation) || generation < 0) throw invalidRequest("generation must be a non-negative integer");
  return { vaultId, generation };
}

function sealedWrapsOf(answer: unknown): SealedWrap[] {
  const wraps = (answer as { wraps?: unknown } | null)?.wraps;
  if (!Array.isArray(wraps)) throw new Error("host-core's wrapVaultKey answer carries no wraps array");
  return wraps.map((item: unknown, index) => {
    const record = item as Record<string, unknown> | null;
    const recipient = record?.recipient;
    const enc = record?.enc;
    const ct = record?.ct;
    const ctHash = record?.ctHash;
    if (typeof recipient !== "string" || !Value.Check(WrapRecipientSchema, recipient)) {
      throw new Error(`host-core's wrapVaultKey answer has an invalid recipient at index ${index}`);
    }
    if (typeof enc !== "string" || typeof ct !== "string") {
      throw new Error(`host-core's wrapVaultKey answer has no sealed bytes at index ${index}`);
    }
    if (ctHash !== undefined && typeof ctHash !== "string") {
      throw new Error(`host-core's wrapVaultKey answer has an invalid ctHash at index ${index}`);
    }
    return ctHash === undefined ? { recipient, enc, ct } : { recipient, enc, ct, ctHash };
  });
}

function requiredString(answer: unknown, field: string, method: string): string {
  const value = (answer as Record<string, unknown> | null)?.[field];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`host-core's ${method} answer carries no ${field}`);
  }
  return value;
}

function optionalString(answer: unknown, field: string, method: string): string | undefined {
  const value = (answer as Record<string, unknown> | null)?.[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`host-core's ${method} answer carries an invalid ${field}`);
  }
  return value;
}
