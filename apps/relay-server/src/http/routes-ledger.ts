import { createHash } from "node:crypto";
import {
  AckRequestSchema,
  LEDGER_ENTRY_MAX_BYTES,
  LEDGER_PAGE_MAX_RECORDS,
  type LedgerAck,
  type LedgerAppendRequest,
  LedgerAppendRequestSchema,
  type LedgerEntry,
  LedgerEntrySchema,
  type LedgerHead,
  SIGNING_CONTEXTS,
  UnsignedLedgerEntrySchema,
} from "@pi-harbor/shared/relay";
import * as Value from "typebox/value";
import { recordAudit } from "../audit/events.js";
import { type AuthContext, revokeDeviceSessions } from "../auth/tokens.js";
import { verifySignature } from "../auth/verify.js";
import { encodeBase64Url } from "../base64url.js";
import { canonicalJsonBytes, type JcsValue } from "../canonical.js";
import { LIMITS } from "../config.js";
import type { RelayDb } from "../db/relay-db.js";
import { deviceIdFromSignPub } from "../device-id.js";
import { deviceSignPubOf as deviceSignPub } from "../ledger/device-sign-pub.js";
import type { RelayHandler, RelayRequest, RelayResponse, RelayServices } from "./context.js";
import { isoTimestamp, ledgerHead, requireDevice } from "./context.js";
import { badRequest, forbidden, RelayHttpError, rateLimited } from "./errors.js";
import type { RouteDefinition } from "./router.js";
import { validate } from "./validate.js";

/**
 * The device ledger (detailed design §2.6). The relay is not a signer: it stores
 * entries, refuses ones that do not continue the chain it holds, and reports the
 * head so a writer can retry a lost race.
 */
export const LEDGER_ROUTES: readonly RouteDefinition<RelayHandler>[] = [
  { method: "GET", path: "/v1/ledger", value: readPage },
  { method: "POST", path: "/v1/ledger", value: append },
  { method: "POST", path: "/v1/ledger/acks", value: appendAck },
  { method: "GET", path: "/v1/ledger/acks", value: listAcks },
];

const HOUR_MS = 60 * 60 * 1000;
const SEQ_QUERY = /^[0-9]{1,16}$/;

/** Schema-checked wire data, seen as the canonical-JSON domain it is encoded in. */
function jcs(value: object): JcsValue {
  return value as JcsValue;
}

/** `entryHash`, the value `prev` and the acknowledgements refer to (detailed design §2.6). */
export function entryHashOf(entry: LedgerEntry): string {
  const digest = createHash("sha256").update(canonicalJsonBytes(jcs(entry))).digest();
  return encodeBase64Url(new Uint8Array(digest));
}

/** The entry without `sig` and `cosig`: exactly what the signature covers (appendix D). */
function unsignedOf(entry: LedgerEntry): Record<string, unknown> {
  const record: Record<string, unknown> = { ...entry };
  delete record.sig;
  delete record.cosig;
  return record;
}

/**
 * One page of entries from `after` onward (detailed design §2.4). `after` is
 * the first sequence the client wants, so a fresh client asks for 0 — which is
 * the only way to receive the genesis entry (the chain's first entry is seq 0,
 * not seq 1). `more` says whether another page exists, so a client never has to
 * guess from a short page.
 */
function readPage(request: RelayRequest, services: RelayServices): RelayResponse {
  const auth = requireDevice(services, request);
  const from = firstSeqToReturn(request.query.get("after"));
  const rows = services.db.connection
    .prepare(
      `SELECT seq, body_json, relay_appended_at FROM ledger_entries
       WHERE account_id = ? AND seq >= ? ORDER BY seq LIMIT ?`,
    )
    .all(auth.accountId, from, LEDGER_PAGE_MAX_RECORDS + 1);
  const more = rows.length > LEDGER_PAGE_MAX_RECORDS;
  const records = rows.slice(0, LEDGER_PAGE_MAX_RECORDS).map((row: Record<string, unknown>) => ({
    entry: parseStoredEntry(row.body_json),
    relayAppendedAt: isoTimestamp(Number(row.relay_appended_at)),
  }));
  return { status: 200, body: { records, head: ledgerHead(services.db, auth.accountId), more } };
}

/** `after` is inclusive: the first sequence to return. Omitted means "from seq 0". */
function firstSeqToReturn(raw: string | null): number {
  if (raw === null || raw === "") return 0;
  if (!SEQ_QUERY.test(raw)) throw badRequest("after must be a non-negative decimal integer");
  return Number(raw);
}

/** A stored entry is re-checked on the way out, so a corrupt row fails loudly instead of leaking. */
function parseStoredEntry(bodyJson: unknown): LedgerEntry {
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(bodyJson));
  } catch (error) {
    throw new RelayHttpError({ status: 500, code: "RELAY_INTERNAL", message: "a stored ledger entry is not JSON", cause: error });
  }
  if (!Value.Check(LedgerEntrySchema, parsed)) {
    throw new Error("the relay database holds a ledger entry that is not a pi-relay.v1 entry");
  }
  return parsed;
}

/**
 * `POST /v1/ledger` in the order of detailed design §2.6, inside one
 * `BEGIN IMMEDIATE` transaction so two writers cannot both extend the same head.
 * Nothing is written until every rule has passed.
 */
function append(request: RelayRequest, services: RelayServices): RelayResponse {
  const auth = requireDevice(services, request);
  const body = validate(LedgerAppendRequestSchema, request.body, "the ledger append request");
  return services.db.tx("immediate", () => appendWithin(services, auth, body));
}

function appendWithin(services: RelayServices, auth: AuthContext, body: LedgerAppendRequest): RelayResponse {
  const db = services.db;
  const connection = db.connection;
  const now = services.now();
  const entry = body.entry;
  if (entry.account !== auth.accountId) {
    throw badRequest("the entry belongs to a different account");
  }
  const head = ledgerHead(db, auth.accountId);
  // 3. The writer states the head it believes in; a mismatch is its race to retry.
  const expectedHead = head === null ? null : head.headHash;
  if (body.expectedHead !== expectedHead) {
    throw new RelayHttpError({
      status: 409,
      code: "LEDGER_CONFLICT",
      message: `the ledger head is ${head === null ? "empty" : `${head.seq}:${head.headHash}`}`,
    });
  }
  const unsigned = unsignedOf(entry);
  if (!Value.Check(UnsignedLedgerEntrySchema, unsigned)) {
    throw forbidden("LEDGER_INVALID", "the entry does not match pi-relay.v1");
  }
  if (canonicalJsonBytes(jcs(entry)).byteLength > LEDGER_ENTRY_MAX_BYTES) {
    throw forbidden("LEDGER_INVALID", `an entry is at most ${LEDGER_ENTRY_MAX_BYTES} bytes of canonical JSON`);
  }
  // 1. What a submitting device is allowed to append (§2.6 step 1).
  const submitsGenesis = entry.kind === "genesis";
  const recoverySigned = entry.signer === "recovery";
  if (auth.relayState !== "active" && !submitsGenesis) {
    // A device that is not trusted yet may only open the chain, or add itself
    // with the recovery key — the case where every other device is gone.
    const selfAdd =
      recoverySigned && entry.kind === "device.add" && entry.body.device.deviceId === auth.deviceId;
    if (!selfAdd) {
      throw forbidden(
        "DEVICE_PENDING",
        "a device that is not trusted yet can only append the genesis entry or add itself with the recovery key",
      );
    }
  }
  // 2. A device signs for itself; a recovery-signed entry carries the key's
  //    signature instead, and any logged-in device of the account may submit it.
  if (!recoverySigned && entry.signer !== auth.deviceId) {
    throw forbidden("LEDGER_INVALID", "a device signs only its own entries");
  }
  if (entry.seq !== (head === null ? 0 : head.seq + 1)) {
    throw forbidden("LEDGER_INVALID", "seq must be the current head plus one");
  }
  if (entry.prev !== expectedHead) {
    throw forbidden("LEDGER_INVALID", "prev must be the current head");
  }
  if (submitsGenesis) {
    checkGenesis(services, auth, entry, head, deviceSignPub(db, auth.accountId, auth.deviceId));
  }
  // 3. Capacity, then the per-device append rate (§2.6 steps 4 and 5). The rate
  //    query counts by signer, so recovery-signed entries never count against
  //    the submitting device.
  enforceCapacity(db, auth.accountId, entry);
  enforceAppendRate(db, auth.accountId, auth.deviceId, now);
  // 4. The signature, from the key the relay holds for the signer. A recovery
  //    key has no device row; the fold below verifies it against the key the
  //    chain says is in force.
  if (!recoverySigned) {
    const signPub = deviceSignPub(db, auth.accountId, auth.deviceId);
    if (!verifySignature(SIGNING_CONTEXTS.ledger, signPub, jcs(unsigned), entry.sig)) {
      throw forbidden("LEDGER_INVALID", "the entry signature is not valid");
    }
  }
  // 5. The fold (§2.6 step 6): the same `applyRecord` the clients run, against
  //    the state this relay derives from what it already stores. Nothing is
  //    written until it passes.
  const folded = services.trust.next(auth.accountId, entry, now);
  const entryHash = entryHashOf(entry);
  connection
    .prepare(
      `INSERT INTO ledger_entries (account_id, seq, entry_hash, kind, signer, body_json, relay_appended_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(auth.accountId, entry.seq, entryHash, entry.kind, entry.signer, JSON.stringify(entry), now);
  // Only the seq and the entry kind: §2.10's rule for `ledger.append`.
  recordAudit(connection, now, {
    kind: "ledger.append",
    outcome: "ok",
    accountId: auth.accountId,
    deviceId: auth.deviceId,
    detail: `seq ${entry.seq}, ${entry.kind}`,
  });
  services.trust.commit(auth.accountId, folded);
  applyDerivedState(services, auth, entry, now);
  return {
    status: 200,
    body: {
      seq: entry.seq,
      entryHash,
      head: { seq: entry.seq, headHash: entryHash },
      relayAppendedAt: isoTimestamp(now),
    },
  };
}

/**
 * The genesis entry opens the chain, so it is the one entry that cannot be
 * checked against a predecessor: it must come from the account's genesis device,
 * into an empty chain, and describe the device whose key signs it (detailed
 * design §2.5, §3.4).
 */
function checkGenesis(
  services: RelayServices,
  auth: AuthContext,
  entry: LedgerEntry,
  head: LedgerHead | null,
  signPub: string,
): void {
  if (head !== null) throw forbidden("LEDGER_INVALID", "the chain already has a genesis entry");
  const account = services.db.connection
    .prepare("SELECT genesis_device_id FROM accounts WHERE id = ?")
    .get(auth.accountId);
  const genesisDeviceId = account?.genesis_device_id;
  if (genesisDeviceId === null || genesisDeviceId === undefined) {
    throw forbidden("LEDGER_INVALID", "this account has already opened its chain");
  }
  if (String(genesisDeviceId) !== auth.deviceId) {
    throw forbidden("LEDGER_INVALID", "only the account's genesis device may append the genesis entry");
  }
  if (entry.kind !== "genesis") return;
  if (entry.body.device.deviceId !== auth.deviceId || entry.signer !== entry.body.device.deviceId) {
    throw forbidden("LEDGER_INVALID", "the genesis entry must describe the device that signed it");
  }
  if (entry.body.device.signPub !== signPub) {
    throw forbidden("LEDGER_INVALID", "the genesis entry must describe the key this device registered");
  }
  const signPubBytes = Buffer.from(signPub, "base64url");
  if (deviceIdFromSignPub(new Uint8Array(signPubBytes)) !== entry.body.device.deviceId) {
    throw forbidden("LEDGER_INVALID", "the genesis deviceId does not match its signing key");
  }
  if (entry.prev !== null) throw forbidden("LEDGER_INVALID", "the genesis entry has no predecessor");
}

/** A full ledger still accepts the entries that shrink it (detailed design §2.6 step 4). */
function enforceCapacity(db: RelayDb, accountId: string, entry: LedgerEntry): void {
  const row = db.connection.prepare("SELECT COUNT(*) AS total FROM ledger_entries WHERE account_id = ?").get(accountId);
  if (Number(row?.total ?? 0) < LIMITS.ledgerEntriesPerAccount) return;
  if (entry.kind === "device.remove" || entry.kind === "vault.set" || entry.signer === "recovery") return;
  throw forbidden("LEDGER_FULL", `this account's ledger already holds ${LIMITS.ledgerEntriesPerAccount} entries`);
}

/** At most 20 appends an hour from one device (detailed design §2.6 step 5). */
function enforceAppendRate(db: RelayDb, accountId: string, deviceId: string, now: number): void {
  const row = db.connection
    .prepare(
      `SELECT COUNT(*) AS total, MIN(relay_appended_at) AS oldest FROM ledger_entries
       WHERE account_id = ? AND signer = ? AND kind <> 'device.remove' AND relay_appended_at > ?`,
    )
    .get(accountId, deviceId, now - HOUR_MS);
  const total = Number(row?.total ?? 0);
  if (total < LIMITS.ledgerAppendsPerDevicePerHour) return;
  const oldest = Number(row?.oldest ?? now);
  throw rateLimited(
    "LEDGER_RATE_LIMITED",
    `a device appends at most ${LIMITS.ledgerAppendsPerDevicePerHour} entries an hour`,
    Math.max(1, oldest + HOUR_MS - now),
  );
}

/**
 * The device state the relay derives from an entry (detailed design §2.6 step 7).
 * The chain stays the record of truth; these rows are the relay's own view.
 */
function applyDerivedState(services: RelayServices, auth: AuthContext, entry: LedgerEntry, now: number): void {
  const db = services.db;
  const connection = db.connection;
  switch (entry.kind) {
    case "genesis": {
      activateDevice(db, auth.accountId, entry.body.device, now);
      connection.prepare("UPDATE accounts SET genesis_device_id = NULL WHERE id = ?").run(auth.accountId);
      connection
        .prepare("UPDATE setup_codes SET used_at = ? WHERE account_id = ? AND purpose = 'activate' AND used_at IS NULL")
        .run(now, auth.accountId);
      return;
    }
    case "device.add": {
      activateDevice(db, auth.accountId, entry.body.device, now);
      return;
    }
    case "device.update": {
      connection
        .prepare(
          "UPDATE devices SET label = COALESCE(?, label), platform = COALESCE(?, platform) WHERE account_id = ? AND device_id = ?",
        )
        .run(entry.body.label ?? null, entry.body.platform ?? null, auth.accountId, entry.body.deviceId);
      return;
    }
    case "device.remove": {
      connection
        .prepare("UPDATE devices SET relay_state = 'blocked' WHERE account_id = ? AND device_id = ?")
        .run(auth.accountId, entry.body.deviceId);
      revokeDeviceSessions(db, { accountId: auth.accountId, deviceId: entry.body.deviceId, now });
      recordAudit(connection, now, {
        kind: "device.blocked",
        outcome: "ok",
        accountId: auth.accountId,
        deviceId: entry.body.deviceId,
      });
      return;
    }
    default:
      return;
  }
}

type LedgerEntryDevice = Extract<LedgerEntry, { kind: "genesis" }>["body"]["device"];

/** `genesis` and `device.add` admit a device: the row becomes `active`, created if it is absent. */
function activateDevice(db: RelayDb, accountId: string, device: LedgerEntryDevice, now: number): void {
  const existing = db.connection
    .prepare("SELECT device_id FROM devices WHERE account_id = ? AND device_id = ?")
    .get(accountId, device.deviceId);
  if (existing === undefined) {
    db.connection
      .prepare(
        `INSERT INTO devices (account_id, device_id, sign_pub, noise_pub, wrap_pub, label, platform, client_version,
                              relay_state, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 'active', ?)`,
      )
      .run(
        accountId,
        device.deviceId,
        device.signPub,
        device.noisePub,
        device.wrapPub ?? "",
        device.label,
        device.platform,
        now,
      );
    return;
  }
  db.connection
    .prepare("UPDATE devices SET relay_state = 'active' WHERE account_id = ? AND device_id = ?")
    .run(accountId, device.deviceId);
}

/**
 * `POST /v1/ledger/acks`: the device states the head it applied. The signature
 * covers `{ account, deviceId, seq, headHash }` (appendix D), and only a higher
 * `seq` replaces what the relay already holds (detailed design §2.6).
 */
function appendAck(request: RelayRequest, services: RelayServices): RelayResponse {
  const auth = requireDevice(services, request, "active");
  const body = validate(AckRequestSchema, request.body, "the ledger acknowledgement");
  const content = { account: auth.accountId, deviceId: auth.deviceId, seq: body.seq, headHash: body.headHash };
  const signPub = deviceSignPub(services.db, auth.accountId, auth.deviceId);
  if (!verifySignature(SIGNING_CONTEXTS.ack, signPub, jcs(content), body.sig)) {
    throw forbidden("LEDGER_INVALID", "the acknowledgement signature is not valid");
  }
  const entry = services.db.connection
    .prepare("SELECT entry_hash FROM ledger_entries WHERE account_id = ? AND seq = ?")
    .get(auth.accountId, body.seq);
  if (entry === undefined) throw forbidden("LEDGER_INVALID", "there is no entry at that seq");
  if (String(entry.entry_hash) !== body.headHash) {
    throw forbidden("LEDGER_INVALID", "headHash must be the entry hash at that seq");
  }
  services.db.tx("immediate", () => {
    services.db.connection
      .prepare(
        `INSERT INTO ledger_acks (account_id, device_id, seq, head_hash, sig, received_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (account_id, device_id) DO UPDATE SET
           seq = excluded.seq, head_hash = excluded.head_hash, sig = excluded.sig, received_at = excluded.received_at
         WHERE excluded.seq > ledger_acks.seq`,
      )
      .run(auth.accountId, auth.deviceId, body.seq, body.headHash, body.sig, services.now());
  });
  return { status: 204 };
}

/** The latest acknowledgement per device, signatures included, for clients to verify (§2.6). */
function listAcks(request: RelayRequest, services: RelayServices): RelayResponse {
  const auth = requireDevice(services, request, "active");
  const rows = services.db.connection
    .prepare("SELECT account_id, device_id, seq, head_hash, sig FROM ledger_acks WHERE account_id = ? ORDER BY device_id")
    .all(auth.accountId);
  const acks: LedgerAck[] = rows.map((row: Record<string, unknown>) => ({
    account: String(row.account_id),
    deviceId: String(row.device_id),
    seq: Number(row.seq),
    headHash: String(row.head_hash),
    sig: String(row.sig),
  }));
  return { status: 200, body: { acks } };
}
