import {
  type DeviceDescriptor,
  type LedgerAck,
  type LedgerAckContent,
  type LedgerEntry,
  LedgerEntrySchema,
  type LedgerEntryKind,
  type LedgerHead,
  type LedgerRecord,
  type RecoveryDescriptor,
  SIGNING_CONTEXTS,
  type UnsignedLedgerEntry,
  UnsignedLedgerEntrySchema,
} from "@pi-harbor/shared/relay";
import * as Value from "typebox/value";
import {
  applyRecord,
  entryHash,
  type FoldOptions,
  type FoldResult,
  type TrustState,
} from "../protocol/ledger-fold.js";
import type { CryptoProvider } from "../protocol/crypto.js";
import type { RelayAccountClient } from "./client.js";
import { invalidRequest, isRelayError, RelayError } from "./errors.js";
import { type DeviceIdentity, descriptorOf } from "./identity.js";
import type { SigningPort } from "./ports.js";
import type { AccountDocuments } from "./store.js";

/** Detailed design §3.7: at most this many rebuilds after a conflict. */
export const LEDGER_CONFLICT_RETRIES = 3;
/** A page holds at most 200 records (§2.4); this bounds a runaway pull loop. */
const MAX_PULL_PAGES = 50;

/** What the ledger client keeps on disk, inside the account document. */
export interface LedgerLocalState {
  records: LedgerRecord[];
  genesisHash: string | null;
  ownSigned: string[];
}

/** Persistence port for the local ledger copy. */
export interface LedgerStorage {
  read(): LedgerLocalState;
  write(next: LedgerLocalState): Promise<void>;
}

/** The ledger fields of the account document as its storage (detailed design §3.7). */
export function accountLedgerStorage(documents: AccountDocuments): LedgerStorage {
  return {
    read() {
      const document = documents.current();
      return {
        records: document === null ? [] : [...document.records],
        genesisHash: document === null ? null : document.genesisHash,
        ownSigned: document === null ? [] : [...document.ownSigned],
      };
    },
    async write(next) {
      await documents.update((document) => ({
        ...document,
        records: next.records,
        genesisHash: next.genesisHash,
        ownSigned: next.ownSigned,
      }));
    },
  };
}

/**
 * Builds the `kind` and `body` of the next entry. `append` adds the envelope
 * (`seq`, `prev`, `at`, `signer`), so a caller cannot pick a head that is no
 * longer current. `cosign` is only read for the kinds that carry one: `genesis`
 * and `recovery.set` (detailed design §3.9).
 */
export type EntryPlan = (
  state: TrustState | null,
) => { kind: LedgerEntryKind; body: unknown; cosign?: EntryCosign };

/** Co-signs one entry's unsigned content with a recovery key (§3.9). */
export type RecoveryCosigner = (unsigned: UnsignedLedgerEntry) => string;

/** The recovery co-signatures an entry carries, each over its unsigned content. */
export interface EntryCosign {
  readonly recoveryNew?: RecoveryCosigner;
  readonly recoveryOld?: RecoveryCosigner;
}

/**
 * Who signs the next entry. Absent means this device; `"recovery"` is the
 * account's active recovery key (§3.9), whose seed exists only while the user
 * holds it, and the fold verifies it against that key's public key.
 */
export interface AppendSigner {
  readonly id: "recovery";
  /** The recovery signing seed from `deriveRecoverySignSeed`. */
  readonly seed: Uint8Array;
}

/**
 * A co-signer over `pi-relay.ledger.cosign.v1` for a recovery signing seed. The
 * seed comes from `deriveRecoverySignSeed`; it never leaves the caller's scope.
 */
export function recoveryCosigner(signing: SigningPort, seed: Uint8Array): RecoveryCosigner {
  return (unsigned) => signing.sign(seed, SIGNING_CONTEXTS.ledgerCosign, unsigned);
}

export interface AppendResult {
  entry: LedgerEntry;
  entryHash: string;
  seq: number;
  head: LedgerHead;
}

export interface LedgerClientOptions {
  client: RelayAccountClient;
  identity: DeviceIdentity;
  signing: SigningPort;
  /** The platform's crypto port for hashing and signature checks (§3.3). */
  crypto: CryptoProvider;
  storage: LedgerStorage;
  /** The account id, known once login returned it. */
  accountId: () => string | null;
  now: () => number;
}

/**
 * The trust-chain client (detailed design §3.7).
 *
 * It folds the relay's records locally with the protocol core, keeps the
 * pinned genesis hash and the hashes of its own entries, and appends with
 * `expectedHead`. A conflict re-pulls and rebuilds; a hash disagreement at the
 * same sequence is `LEDGER_FORK`, which the service turns into `disabled`.
 */
export class LedgerClient {
  private readonly client: RelayAccountClient;
  private readonly identity: DeviceIdentity;
  private readonly signing: SigningPort;
  private readonly crypto: CryptoProvider;
  private readonly storage: LedgerStorage;
  private readonly clock: () => number;
  private readonly accountId: () => string | null;
  private records: LedgerRecord[] = [];
  private genesisHash: string | null = null;
  private ownSigned: Set<string> = new Set();
  private trust: TrustState | null = null;
  private loaded = false;

  constructor(options: LedgerClientOptions) {
    this.client = options.client;
    this.identity = options.identity;
    this.signing = options.signing;
    this.crypto = options.crypto;
    this.storage = options.storage;
    this.accountId = options.accountId;
    this.clock = options.now;
  }

  /** The folded state, or `null` before genesis. Load first. */
  state(): TrustState | null {
    return this.trust;
  }

  genesisHashPinned(): string | null {
    return this.genesisHash;
  }

  /**
   * `relayAppendedAt` of the last record held here, or `null` before genesis.
   * The recovery key in force is a function of that time (§3.9): a replacement
   * still inside its 72-hour wait must not count as usable yet.
   */
  headAppendedAt(): string | null {
    return this.records.at(-1)?.relayAppendedAt ?? null;
  }

  /**
   * The local records in sequence order. The vault rotator scans them for the
   * rotation triggers after the latest `vault.set` (detailed design §6.10
   * step 0). The array is live: callers must not mutate it.
   */
  ledgerRecords(): readonly LedgerRecord[] {
    return this.records;
  }

  /**
   * Fold the local copy. This is the trust anchor: a record that fails the
   * fold is reported, never repaired (detailed design §3.4).
   */
  async load(): Promise<TrustState | null> {
    const local = this.storage.read();
    this.records = [...local.records];
    this.genesisHash = local.genesisHash;
    this.ownSigned = new Set(local.ownSigned);
    this.loaded = true;
    this.trust = this.foldAll(this.records);
    this.pinGenesis();
    return this.trust;
  }

  /**
   * Fetch everything after the local head, applying each record in order. A
   * record we already hold must hash the same as the local copy, otherwise the
   * relay rewrote history and the answer is `LEDGER_FORK`.
   */
  async pull(): Promise<TrustState | null> {
    if (!this.loaded) await this.load();
    for (let page = 0; page < MAX_PULL_PAGES; page += 1) {
      // `after` is the first sequence we want (inclusive): a fresh client asks
      // for 0 so the genesis entry is reachable, and a caught-up one asks for
      // head + 1. `ledgerPageQuery` clamps at 0.
      const after = this.trust === null ? 0 : this.trust.headSeq + 1;
      const response = await this.client.ledger(after);
      const fresh = this.collectFresh(response.records);
      if (fresh.length > 0) {
        this.records = [...this.records, ...fresh];
        this.trust = this.foldAll(this.records);
        this.pinGenesis();
        await this.persist();
      }
      this.checkHead(response.head);
      if (!response.more || response.records.length === 0) break;
    }
    return this.trust;
  }

  /**
   * Sign and append one entry. The hash of the entry is recorded in
   * `ownSigned` before the request, so a crash after a successful append
   * cannot make our own entry look like someone else's (detailed design §3.5).
   * A `LEDGER_CONFLICT` re-pulls and rebuilds, at most
   * `LEDGER_CONFLICT_RETRIES` times.
   */
  async append(plan: EntryPlan, signer?: AppendSigner): Promise<AppendResult> {
    if (!this.loaded) await this.load();
    let attempt = 0;
    for (;;) {
      const entry = this.buildEntry(plan, signer);
      const hash = entryHash(entry, this.crypto);
      this.ownSigned.add(hash);
      await this.persist();

      try {
        const response = await this.client.append(entry, entry.prev);
        return await this.acceptAppended(entry, hash, response.seq, response.entryHash, response.head, response.relayAppendedAt);
      } catch (error) {
        if (isRelayError(error) && error.code === "LEDGER_CONFLICT" && attempt < LEDGER_CONFLICT_RETRIES) {
          attempt += 1;
          await this.pull();
          continue;
        }
        throw error;
      }
    }
  }

  /**
   * Sign and append one entry against `expectedHead` without the conflict
   * retry `append` performs (§6.10 step 4): the caller is performing a CAS, so
   * a moved head is a lost race and throws `LEDGER_CONFLICT` untouched. When
   * the local head already differs from `expectedHead`, nothing is signed.
   */
  async appendOnce(plan: EntryPlan, expectedHead: string): Promise<AppendResult> {
    if (!this.loaded) await this.load();
    const state = this.trust;
    if (state === null || state.headHash !== expectedHead) {
      throw new RelayError({
        code: "LEDGER_CONFLICT",
        message: "the local chain head moved before the entry was signed",
      });
    }
    const entry = this.buildEntry(plan);
    const hash = entryHash(entry, this.crypto);
    this.ownSigned.add(hash);
    await this.persist();
    const response = await this.client.append(entry, entry.prev);
    return this.acceptAppended(entry, hash, response.seq, response.entryHash, response.head, response.relayAppendedAt);
  }

  /** Sign `{ account, deviceId, seq, headHash }` and post the current ack (§3.7). */
  async postAck(): Promise<LedgerAck | null> {
    const state = this.trust;
    const account = this.accountId();
    if (state === null || account === null) return null;
    const content: LedgerAckContent = {
      account,
      deviceId: this.identity.deviceId,
      seq: state.headSeq,
      headHash: state.headHash,
    };
    const ack: LedgerAck = { ...content, sig: this.signing.sign(this.identity.signSeed, SIGNING_CONTEXTS.ack, content) };
    await this.client.postAck(ack);
    return ack;
  }

  /** Genesis entry for this account; the relay accepts it only from `genesis_device_id`. */
  buildGenesis(
    device: DeviceDescriptor = descriptorOf(this.identity),
    options: { recovery?: RecoveryDescriptor; cosign?: EntryCosign } = {},
  ): EntryPlan {
    return () => ({
      kind: "genesis",
      body: {
        device,
        vaultAccess: true,
        ...(options.recovery === undefined ? {} : { recovery: options.recovery }),
      },
      ...(options.cosign === undefined ? {} : { cosign: options.cosign }),
    });
  }

  /**
   * `recovery.set` (§3.9): the descriptor in force from now on, co-signed by the
   * new key always and by the old one when the caller still holds it — the old
   * signature is what makes a replacement take effect immediately instead of
   * after the 72-hour wait.
   */
  buildRecoverySet(recovery: RecoveryDescriptor, cosign: EntryCosign = {}): EntryPlan {
    const carriesSignature = cosign.recoveryNew !== undefined || cosign.recoveryOld !== undefined;
    return () => ({
      kind: "recovery.set",
      body: { recovery },
      ...(carriesSignature ? { cosign } : {}),
    });
  }

  /** `device.add` for a device that joined through pairing or recovery (§3.7, §3.8). */
  buildDeviceAdd(
    device: DeviceDescriptor,
    options: { vaultAccess: boolean; via: "pairing" | "recovery"; pairingId?: string },
  ): EntryPlan {
    return () => ({
      kind: "device.add",
      body: {
        device,
        vaultAccess: options.vaultAccess,
        via: options.via,
        ...(options.pairingId === undefined ? {} : { pairingId: options.pairingId }),
      },
    });
  }

  /** `device.update` of this device's own label (only the device may rename itself). */
  buildSelfLabel(label: string): EntryPlan {
    return () => ({ kind: "device.update", body: { deviceId: this.identity.deviceId, label } });
  }

  /** `vault.set` (§6.10 step 4): the vault and generation the chain points at from now on. */
  buildVaultSet(vaultId: string, generation: number): EntryPlan {
    return () => ({ kind: "vault.set", body: { vaultId, generation } });
  }

  /** `device.remove`; a device may always remove itself, others need a Host device. */
  buildDeviceRemove(deviceId: string, reason: string): EntryPlan {
    return () => ({ kind: "device.remove", body: { deviceId, reason } });
  }

  /** Assemble and sign the entry for `plan` against the current head. */
  buildEntry(plan: EntryPlan, signer?: AppendSigner): LedgerEntry {
    const account = this.accountId();
    if (account === null) throw invalidRequest("the account id is unknown; sign in first");
    const state = this.trust;
    const planned = plan(state);
    const unsigned: unknown = {
      v: 1,
      account,
      seq: state === null ? 0 : state.headSeq + 1,
      prev: state === null ? null : state.headHash,
      at: new Date(this.clock()).toISOString(),
      kind: planned.kind,
      body: planned.body,
      signer: signer?.id ?? this.identity.deviceId,
    };
    if (!Value.Check(UnsignedLedgerEntrySchema, unsigned)) {
      throw invalidRequest(`the ${planned.kind} entry body does not match pi-relay.ledger.v1`);
    }
    const signed = signLedgerEntry(this.identity, this.signing, unsigned, signer?.seed);
    const cosign = planned.cosign;
    if (cosign === undefined) return signed;
    // The contract's field is `cosig`; `cosign` is only this layer's name for the
    // plan that produces it.
    const cosigned: LedgerEntry = {
      ...signed,
      cosig: {
        ...(cosign.recoveryNew === undefined ? {} : { recoveryNew: cosign.recoveryNew(unsigned) }),
        ...(cosign.recoveryOld === undefined ? {} : { recoveryOld: cosign.recoveryOld(unsigned) }),
      },
    };
    if (!Value.Check(LedgerEntrySchema, cosigned)) {
      throw invalidRequest(`the ${planned.kind} entry carries a co-signature the contract does not allow`);
    }
    return cosigned;
  }

  private async acceptAppended(
    entry: LedgerEntry,
    hash: string,
    seq: number,
    returnedHash: string,
    head: LedgerHead,
    relayAppendedAt: string,
  ): Promise<AppendResult> {
    if (seq !== entry.seq) {
      throw new RelayError({
        code: "LEDGER_FORK",
        message: `the relay appended seq ${seq} while this device built seq ${entry.seq}`,
      });
    }
    if (returnedHash !== hash) {
      throw new RelayError({
        code: "LEDGER_FORK",
        message: `the relay hashes seq ${seq} differently from this device`,
      });
    }
    const record: LedgerRecord = { entry, relayAppendedAt };
    const foldOptions = this.foldOptions();
    const result = applyRecord(this.trust, record, foldOptions);
    if (!result.ok) throw foldError(result);
    this.records = [...this.records, record];
    this.trust = result.state;
    if (entry.seq === 0 && this.genesisHash === null) this.genesisHash = hash;
    await this.persist();
    if (head.seq > entry.seq) await this.pull();
    return { entry, entryHash: hash, seq, head };
  }

  /** Records we do not have yet; a rewritten seq is a fork. */
  private collectFresh(records: readonly LedgerRecord[]): LedgerRecord[] {
    const fresh: LedgerRecord[] = [];
    for (const record of records) {
      if (record.entry.seq === 0 && this.genesisHash !== null && entryHash(record.entry, this.crypto) !== this.genesisHash) {
        // The account was rebuilt under a different genesis: P-21.
        throw new RelayError({
          code: "LEDGER_INVALID",
          reason: "genesis_mismatch",
          message: "the relay's genesis entry is not the one this device pinned",
        });
      }
      const local: LedgerRecord | undefined = this.records[record.entry.seq];
      if (local === undefined) {
        fresh.push(record);
        continue;
      }
      if (entryHash(local.entry, this.crypto) !== entryHash(record.entry, this.crypto)) {
        throw new RelayError({
          code: "LEDGER_FORK",
          message: `the relay serves a different entry at seq ${record.entry.seq}`,
        });
      }
    }
    return fresh;
  }

  /** The relay's head must agree with ours wherever they overlap. */
  private checkHead(head: LedgerHead | null): void {
    if (head === null || this.trust === null) return;
    if (head.seq < this.trust.headSeq) {
      throw new RelayError({
        code: "LEDGER_FORK",
        message: `the relay head is behind the local copy: ${head.seq} < ${this.trust.headSeq}`,
      });
    }
    if (head.seq === this.trust.headSeq && head.headHash !== this.trust.headHash) {
      // A different entry at seq 0 means the account was rebuilt from scratch
      // (P-21: `genesis_changed`); deeper rewrite is a fork.
      if (this.trust.headSeq === 0) {
        throw new RelayError({
          code: "LEDGER_INVALID",
          reason: "genesis_mismatch",
          message: "the relay's genesis entry is not the one this device pinned",
        });
      }
      throw new RelayError({ code: "LEDGER_FORK", message: "the relay head disagrees with the local copy" });
    }
  }

  private foldAll(records: readonly LedgerRecord[]): TrustState | null {
    if (records.length === 0) return null;
    const options = this.foldOptions();
    let state: TrustState | null = null;
    for (const record of records) {
      const result: FoldResult = applyRecord(state, record, options);
      if (!result.ok) throw foldError(result);
      state = result.state;
    }
    return state;
  }

  private foldOptions(): FoldOptions {
    return {
      crypto: this.crypto,
      ...(this.genesisHash === null ? {} : { pinnedGenesisHash: this.genesisHash }),
      selfDeviceId: this.identity.deviceId,
      ownSigned: this.ownSigned,
    };
  }

  /** The genesis entry this device folded is the pin from then on (P-21). */
  private pinGenesis(): void {
    if (this.genesisHash !== null) return;
    const first: LedgerRecord | undefined = this.records[0];
    if (first !== undefined) this.genesisHash = entryHash(first.entry, this.crypto);
  }

  private async persist(): Promise<void> {
    await this.storage.write({
      records: this.records,
      genesisHash: this.genesisHash,
      ownSigned: [...this.ownSigned],
    });
  }
}

/**
 * Sign one unsigned entry; the only place a ledger signature is produced. The
 * seed defaults to this device's own; §3.9 passes the recovery key's seed
 * instead, with `unsigned.signer` already set to `"recovery"`.
 */
export function signLedgerEntry(
  identity: DeviceIdentity,
  signing: SigningPort,
  unsigned: UnsignedLedgerEntry,
  seed: Uint8Array = identity.signSeed,
): LedgerEntry {
  const entry: unknown = { ...unsigned, sig: signing.sign(seed, SIGNING_CONTEXTS.ledger, unsigned) };
  if (!Value.Check(LedgerEntrySchema, entry)) {
    throw invalidRequest(`the ${unsigned.kind} entry is not a valid signed ledger entry`);
  }
  return entry;
}

function foldError(result: Extract<FoldResult, { ok: false }>): RelayError {
  return new RelayError({
    code: result.code === "LEDGER_UNSIGNED_SELF" ? "LEDGER_UNSIGNED_SELF" : "LEDGER_INVALID",
    message: `the ledger failed the fold at seq ${result.seq}: ${result.reason}`,
    reason: result.reason,
  });
}
