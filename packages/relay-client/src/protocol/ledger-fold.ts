import {
  type DeviceDescriptor,
  LEDGER_ENTRY_MAX_BYTES,
  type LedgerEntry,
  type LedgerRecord,
  LedgerRecordSchema,
  type RecoveryDescriptor,
  SIGNING_CONTEXTS,
} from "@pi-harbor/shared/relay";
import * as Value from "typebox/value";
import type { CryptoProvider } from "./crypto.js";
import { decodeBase64Url, encodeBase64Url } from "./encoding.js";
import { deviceIdFromSignPub } from "./ids.js";
import { canonicalJson } from "./jcs.js";
import { unsignedEntry, verifyContent } from "./signing.js";

export interface TrustedDevice {
  readonly descriptor: DeviceDescriptor;
  readonly vaultAccess: boolean;
  readonly via: "genesis" | "pairing" | "recovery";
  readonly addedSeq: number;
  readonly lastSignedSeq: number;
}

export interface PendingRecovery {
  readonly descriptor: RecoveryDescriptor;
  readonly signer: string;
  readonly seq: number;
  readonly relayAppendedAt: string;
}

/** The state after every entry through `headSeq` has been checked. */
export interface TrustState {
  readonly account: string;
  readonly genesisHash: string;
  readonly headSeq: number;
  readonly headHash: string;
  readonly devices: ReadonlyMap<string, TrustedDevice>;
  /** A removed device identity can never be added again. */
  readonly everSeen: ReadonlySet<string>;
  readonly recovery: {
    readonly active?: RecoveryDescriptor;
    readonly pending?: PendingRecovery;
  };
  readonly vault?: {
    readonly vaultId: string;
    readonly generation: number;
    readonly setBy: string;
    readonly seq: number;
  };
}

export interface FoldOptions {
  /** The platform's crypto port. The core never imports a crypto library (§3.3). */
  readonly crypto: CryptoProvider;
  readonly pinnedGenesisHash?: string;
  readonly selfDeviceId?: string;
  /** Entry hashes this device actually signed, recorded before appending. */
  readonly ownSigned?: ReadonlySet<string>;
}

export type FoldFailureReason =
  | "empty_ledger"
  | "invalid_record"
  | "invalid_timestamp"
  | "entry_too_large"
  | "sequence_mismatch"
  | "previous_hash_mismatch"
  | "account_mismatch"
  | "genesis_required"
  | "genesis_not_allowed"
  | "genesis_mismatch"
  | "genesis_signer_mismatch"
  | "device_id_mismatch"
  | "device_already_seen"
  | "unknown_device"
  | "unknown_signer"
  | "recovery_not_active"
  | "invalid_signature"
  | "missing_recovery_new_cosignature"
  | "invalid_recovery_new_cosignature"
  | "missing_recovery_old_cosignature"
  | "invalid_recovery_old_cosignature"
  | "signer_not_allowed"
  | "vault_access_required"
  | "generation_not_increasing"
  | "unsigned_self";

export type FoldResult =
  | { readonly ok: true; readonly state: TrustState }
  | {
      readonly ok: false;
      readonly code: "LEDGER_INVALID" | "LEDGER_UNSIGNED_SELF";
      readonly seq: number;
      readonly reason: FoldFailureReason;
    };

/** The recovery-key waiting period, counted from the relay's append time. */
export const RECOVERY_PENDING_MS = 72 * 60 * 60 * 1000;

const UTF8 = new TextEncoder();

/** `SHA-256(JCS(the complete entry, including sig and cosig))`, base64url. */
export function entryHash(entry: LedgerEntry, crypto: CryptoProvider): string {
  return encodeBase64Url(crypto.sha256(UTF8.encode(canonicalJson(entry))));
}

/**
 * Parse the one ISO 8601 shape the schema allows. Date.parse alone accepts
 * normalized dates such as 30 February, so the round trip is checked too.
 */
export function parseTimestamp(text: string): number | null {
  const time = Date.parse(text);
  if (!Number.isFinite(time)) return null;
  try {
    return new Date(time).toISOString() === text ? time : null;
  } catch {
    return null;
  }
}

/**
 * The recovery key effective at `at`. A pending key replaces the active key
 * only after its 72-hour wait, and only while its signer remains trusted.
 * Invalid or missing times fail closed. The relay can lie about append times;
 * that threat is handled outside the fold (detailed design §3.4).
 */
export function recoveryAt(state: TrustState, at: string): RecoveryDescriptor | null {
  const time = parseTimestamp(at);
  if (time === null) return null;
  const pending = state.recovery.pending;
  if (pending && state.devices.has(pending.signer)) {
    const appended = parseTimestamp(pending.relayAppendedAt);
    if (appended !== null && time >= appended + RECOVERY_PENDING_MS) return pending.descriptor;
  }
  return state.recovery.active ?? null;
}

/** Fold a whole ledger. Any failure is returned; the chain is never repaired. */
export function foldLedger(records: readonly LedgerRecord[], opts: FoldOptions): FoldResult {
  let state: TrustState | null = null;
  for (const record of records) {
    const result = applyRecord(state, record, opts);
    if (!result.ok) return result;
    state = result.state;
  }
  return state === null ? failure(0, "empty_ledger") : { ok: true, state };
}

/**
 * Apply one record. `state` is null only while applying the genesis entry.
 * The input state is not mutated, including when validation fails.
 */
export function applyRecord(state: TrustState | null, record: LedgerRecord, opts: FoldOptions): FoldResult {
  const prepared = prepare(record, opts.crypto);
  if (typeof prepared === "string") return failure(recordSeq(record), prepared);
  const { entry, hash, content } = prepared;

  if (state === null) return applyGenesis(entry, hash, content, opts);

  if (entry.seq !== state.headSeq + 1) return failure(entry.seq, "sequence_mismatch");
  if (entry.prev !== state.headHash) return failure(entry.seq, "previous_hash_mismatch");
  if (entry.account !== state.account) return failure(entry.seq, "account_mismatch");
  if (entry.kind === "genesis") return failure(entry.seq, "genesis_not_allowed");
  if (parseTimestamp(record.relayAppendedAt) === null) return failure(entry.seq, "invalid_timestamp");

  const signer = resolveSigner(state, entry.signer, record.relayAppendedAt);
  if (typeof signer === "string") return failure(entry.seq, signer);
  if (!verifyContent(opts.crypto, SIGNING_CONTEXTS.ledger, content, signer.publicKey, entry.sig)) {
    return failure(entry.seq, "invalid_signature");
  }
  const selfFailure = checkOwnSignature(entry, hash, opts);
  if (selfFailure) return selfFailure;

  const permissionFailure = checkPermissions(state, entry, signer, record.relayAppendedAt, opts.crypto);
  if (permissionFailure) return permissionFailure;

  const next = cloneState(state);
  switch (entry.kind) {
    case "device.add":
      next.everSeen.add(entry.body.device.deviceId);
      next.devices.set(entry.body.device.deviceId, {
        descriptor: entry.body.device,
        vaultAccess: entry.body.vaultAccess,
        via: entry.body.via,
        addedSeq: entry.seq,
        lastSignedSeq: 0,
      });
      break;
    case "device.remove":
      next.devices.delete(entry.body.deviceId);
      if (next.recovery.pending?.signer === entry.body.deviceId) delete next.recovery.pending;
      break;
    case "device.update": {
      const current = next.devices.get(entry.body.deviceId);
      // checkPermissions has already required the target to exist.
      if (!current) return failure(entry.seq, "unknown_device");
      next.devices.set(entry.body.deviceId, {
        ...current,
        descriptor: {
          ...current.descriptor,
          ...(entry.body.label === undefined ? {} : { label: entry.body.label }),
          ...(entry.body.platform === undefined ? {} : { platform: entry.body.platform }),
        },
        ...(entry.body.vaultAccess === undefined ? {} : { vaultAccess: entry.body.vaultAccess }),
      });
      break;
    }
    case "vault.set":
      next.vault = {
        vaultId: entry.body.vaultId,
        generation: entry.body.generation,
        setBy: entry.signer,
        seq: entry.seq,
      };
      break;
    case "recovery.set": {
      const active = recoveryAt(state, record.relayAppendedAt);
      next.recovery = active
        ? { active: entry.body.recovery }
        : {
            pending: {
              descriptor: entry.body.recovery,
              signer: entry.signer,
              seq: entry.seq,
              relayAppendedAt: record.relayAppendedAt,
            },
          };
      break;
    }
  }

  if (signer.kind === "device") {
    const current = next.devices.get(entry.signer);
    if (current) next.devices.set(entry.signer, { ...current, lastSignedSeq: entry.seq });
  }
  next.headSeq = entry.seq;
  next.headHash = hash;
  return { ok: true, state: next };
}

type MutableTrustState = {
  -readonly [K in keyof TrustState]: TrustState[K];
} & {
  devices: Map<string, TrustedDevice>;
  everSeen: Set<string>;
  recovery: { active?: RecoveryDescriptor; pending?: PendingRecovery };
  vault?: { vaultId: string; generation: number; setBy: string; seq: number };
};

function cloneState(state: TrustState): MutableTrustState {
  return {
    account: state.account,
    genesisHash: state.genesisHash,
    headSeq: state.headSeq,
    headHash: state.headHash,
    devices: new Map(state.devices),
    everSeen: new Set(state.everSeen),
    recovery: { ...state.recovery },
    ...(state.vault ? { vault: { ...state.vault } } : {}),
  };
}

type ResolvedSigner =
  | { readonly kind: "device"; readonly device: TrustedDevice; readonly publicKey: Uint8Array }
  | { readonly kind: "recovery"; readonly recovery: RecoveryDescriptor; readonly publicKey: Uint8Array };

/**
 * A device that cannot wrap a vault key or identify a Host cannot manage the
 * account's device set (Android T-MC-12). It may still sign entries about
 * itself, such as a label update.
 */
function canManageOtherDevices(signer: ResolvedSigner): boolean {
  if (signer.kind === "recovery") return true;
  return signer.device.descriptor.hostId !== null && signer.device.descriptor.wrapPub !== null;
}

function resolveSigner(state: TrustState, signer: string, at: string): ResolvedSigner | FoldFailureReason {
  if (signer === "recovery") {
    const recovery = recoveryAt(state, at);
    if (!recovery) return "recovery_not_active";
    const publicKey = decodeBase64Url(recovery.signPub, 32);
    return publicKey ? { kind: "recovery", recovery, publicKey } : "invalid_record";
  }
  const device = state.devices.get(signer);
  if (!device) return "unknown_signer";
  const publicKey = decodeBase64Url(device.descriptor.signPub, 32);
  return publicKey ? { kind: "device", device, publicKey } : "invalid_record";
}

function checkPermissions(
  state: TrustState,
  entry: Exclude<LedgerEntry, { kind: "genesis" }>,
  signer: ResolvedSigner,
  relayAppendedAt: string,
  crypto: CryptoProvider,
): FoldResult | null {
  switch (entry.kind) {
    case "device.add": {
      const body = entry.body;
      if ((body.via === "recovery") !== (signer.kind === "recovery")) {
        return failure(entry.seq, "signer_not_allowed");
      }
      if (state.everSeen.has(body.device.deviceId)) return failure(entry.seq, "device_already_seen");
      if (!matchesDeviceId(body.device, crypto)) return failure(entry.seq, "device_id_mismatch");
      if (body.vaultAccess && body.device.wrapPub === null) {
        return failure(entry.seq, "invalid_record");
      }
      if (signer.kind === "device") {
        if (!canManageOtherDevices(signer)) return failure(entry.seq, "signer_not_allowed");
        if (body.vaultAccess && !signer.device.vaultAccess) {
          return failure(entry.seq, "vault_access_required");
        }
      }
      return null;
    }
    case "device.remove": {
      const body = entry.body;
      if (!state.devices.has(body.deviceId)) return failure(entry.seq, "unknown_device");
      if (body.deviceId !== entry.signer && signer.kind === "device" && !canManageOtherDevices(signer)) {
        return failure(entry.seq, "signer_not_allowed");
      }
      return null;
    }
    case "device.update": {
      const body = entry.body;
      const target = state.devices.get(body.deviceId);
      if (!target) return failure(entry.seq, "unknown_device");
      if ((body.label !== undefined || body.platform !== undefined) && entry.signer !== body.deviceId) {
        return failure(entry.seq, "signer_not_allowed");
      }
      if (
        body.deviceId !== entry.signer &&
        signer.kind === "device" &&
        !canManageOtherDevices(signer)
      ) {
        return failure(entry.seq, "signer_not_allowed");
      }
      if (body.vaultAccess === true && target.descriptor.wrapPub === null) {
        return failure(entry.seq, "invalid_record");
      }
      if (body.vaultAccess !== undefined && signer.kind === "device" && !signer.device.vaultAccess) {
        return failure(entry.seq, "vault_access_required");
      }
      return null;
    }
    case "vault.set": {
      const body = entry.body;
      if (signer.kind !== "device" || !signer.device.vaultAccess || !canManageOtherDevices(signer)) {
        return failure(entry.seq, "vault_access_required");
      }
      if (state.vault && body.generation <= state.vault.generation) {
        return failure(entry.seq, "generation_not_increasing");
      }
      return null;
    }
    case "recovery.set": {
      const body = entry.body;
      if (signer.kind !== "device") return failure(entry.seq, "signer_not_allowed");
      if (!canManageOtherDevices(signer)) return failure(entry.seq, "signer_not_allowed");
      const unsigned = unsignedEntry(entry);
      const newCosig = entry.cosig?.recoveryNew;
      if (!newCosig) return failure(entry.seq, "missing_recovery_new_cosignature");
      const newPub = decodeBase64Url(body.recovery.signPub, 32);
      if (!newPub || !verifyContent(crypto, SIGNING_CONTEXTS.ledgerCosign, unsigned, newPub, newCosig)) {
        return failure(entry.seq, "invalid_recovery_new_cosignature");
      }
      const active = recoveryAt(state, relayAppendedAt);
      if (!active) return null;
      const oldCosig = entry.cosig?.recoveryOld;
      if (!oldCosig) return failure(entry.seq, "missing_recovery_old_cosignature");
      const oldPub = decodeBase64Url(active.signPub, 32);
      if (!oldPub || !verifyContent(crypto, SIGNING_CONTEXTS.ledgerCosign, unsigned, oldPub, oldCosig)) {
        return failure(entry.seq, "invalid_recovery_old_cosignature");
      }
      return null;
    }
  }
}

function applyGenesis(
  entry: LedgerEntry,
  hash: string,
  content: ReturnType<typeof unsignedEntry>,
  opts: FoldOptions,
): FoldResult {
  if (entry.seq !== 0 || entry.kind !== "genesis" || entry.prev !== null) {
    return failure(entry.seq, "genesis_required");
  }
  if (entry.signer !== entry.body.device.deviceId) return failure(entry.seq, "genesis_signer_mismatch");
  if (!matchesDeviceId(entry.body.device, opts.crypto)) return failure(entry.seq, "device_id_mismatch");
  if (entry.body.device.wrapPub === null) return failure(entry.seq, "invalid_record");
  if (opts.pinnedGenesisHash !== undefined && opts.pinnedGenesisHash !== hash) {
    return failure(entry.seq, "genesis_mismatch");
  }
  const publicKey = decodeBase64Url(entry.body.device.signPub, 32);
  if (!publicKey || !verifyContent(opts.crypto, SIGNING_CONTEXTS.ledger, content, publicKey, entry.sig)) {
    return failure(entry.seq, "invalid_signature");
  }
  if (entry.body.recovery) {
    const cosig = entry.cosig?.recoveryNew;
    if (!cosig) return failure(entry.seq, "missing_recovery_new_cosignature");
    const recoveryPub = decodeBase64Url(entry.body.recovery.signPub, 32);
    if (!recoveryPub || !verifyContent(opts.crypto, SIGNING_CONTEXTS.ledgerCosign, content, recoveryPub, cosig)) {
      return failure(entry.seq, "invalid_recovery_new_cosignature");
    }
  }
  const selfFailure = checkOwnSignature(entry, hash, opts);
  if (selfFailure) return selfFailure;

  const device: TrustedDevice = {
    descriptor: entry.body.device,
    vaultAccess: true,
    via: "genesis",
    addedSeq: 0,
    lastSignedSeq: 0,
  };
  return {
    ok: true,
    state: {
      account: entry.account,
      genesisHash: hash,
      headSeq: 0,
      headHash: hash,
      devices: new Map([[device.descriptor.deviceId, device]]),
      everSeen: new Set([device.descriptor.deviceId]),
      recovery: entry.body.recovery ? { active: entry.body.recovery } : {},
    },
  };
}

function prepare(
  record: unknown,
  crypto: CryptoProvider,
): { entry: LedgerEntry; hash: string; content: ReturnType<typeof unsignedEntry> } | FoldFailureReason {
  if (!Value.Check(LedgerRecordSchema, record)) return "invalid_record";
  try {
    const json = canonicalJson(record.entry);
    const bytes = UTF8.encode(json);
    if (bytes.length > LEDGER_ENTRY_MAX_BYTES) return "entry_too_large";
    return { entry: record.entry, hash: encodeBase64Url(crypto.sha256(bytes)), content: unsignedEntry(record.entry) };
  } catch (error) {
    if (error instanceof TypeError) return "invalid_record";
    throw error;
  }
}

function matchesDeviceId(device: DeviceDescriptor, crypto: CryptoProvider): boolean {
  const publicKey = decodeBase64Url(device.signPub, 32);
  return publicKey !== null && deviceIdFromSignPub(publicKey, crypto) === device.deviceId;
}

function checkOwnSignature(entry: LedgerEntry, hash: string, opts: FoldOptions): FoldResult | null {
  if (opts.selfDeviceId !== undefined && opts.ownSigned !== undefined && entry.signer === opts.selfDeviceId && !opts.ownSigned.has(hash)) {
    return { ok: false, code: "LEDGER_UNSIGNED_SELF", seq: entry.seq, reason: "unsigned_self" };
  }
  return null;
}

function failure(seq: number, reason: FoldFailureReason): FoldResult {
  return { ok: false, code: "LEDGER_INVALID", seq, reason };
}

function recordSeq(record: unknown): number {
  const entry = (record as { entry?: { seq?: unknown } } | null | undefined)?.entry;
  const seq = entry?.seq;
  return typeof seq === "number" && Number.isSafeInteger(seq) && seq >= 0 ? seq : 0;
}
