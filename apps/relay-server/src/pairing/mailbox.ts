/*
 * The pairing mailbox (detailed design §2.7).
 *
 * Pairing is three messages between a trusted device and the device that is
 * joining: `create`, `join`, `accept`. The relay cannot verify `mac1` or
 * `mac2` — it holds neither the pairing code nor the derived key — so it
 * enforces only what it can see: who may speak, in which state, within five
 * minutes, and at most two live mailboxes per account. A wrong `mac1` is the
 * creator's discovery, and it answers with `DELETE`.
 */
import type { LinkFrame, PairingAccept, PairingJoin, PairingState, PairingStatus } from "@pi-harbor/shared/relay";
import { recordAudit } from "../audit/events.js";
import type { AuthContext } from "../auth/tokens.js";
import type { Queryable, RelayDb } from "../db/relay-db.js";
import { isoTimestamp } from "../http/context.js";
import { badRequest, RelayHttpError, rateLimited } from "../http/errors.js";

/** A mailbox lives five minutes from creation (detailed design §2.7). */
const MAILBOX_TTL_MS = 5 * 60 * 1000;
/** A finished mailbox row is deleted a day after its expiry (detailed design §2.7). */
const MAILBOX_RETENTION_MS = 24 * 60 * 60 * 1000;
/** Two live mailboxes per account (detailed design §15). */
const MAX_LIVE_MAILBOXES = 2;
/** How long a client waits before retrying the create that hit the cap. */
const LIVE_CAP_RETRY_MS = 60 * 1000;

/**
 * Delivers one `pairing.event` to a device's live connection (detailed design
 * §2.7). `false` means the device is offline; the mailbox does not queue, because
 * both sides poll `GET /v1/pairings/{id}` after reconnecting.
 */
export type PairingNotifier = (accountId: string, deviceId: string, frame: LinkFrame) => boolean;

export interface PairingMailboxOptions {
  readonly db: RelayDb;
  readonly now: () => number;
  readonly notify: PairingNotifier;
}

export interface PairingMailbox {
  create(auth: AuthContext, pairingId: string): Promise<PairingStatus>;
  join(auth: AuthContext, pairingId: string, join: PairingJoin): Promise<PairingStatus>;
  accept(auth: AuthContext, pairingId: string, accept: PairingAccept): Promise<PairingStatus>;
  read(auth: AuthContext, pairingId: string): Promise<PairingStatus>;
  /** The creator gives up (or rejects a bad `mac1`); the joiner is told. */
  close(auth: AuthContext, pairingId: string): Promise<PairingStatus>;
  /** One sweeper pass: expire, tell both sides, delete day-old rows. Returns expired rows. */
  sweep(): Promise<number>;
}

interface MailboxRow {
  readonly pairingId: string;
  readonly accountId: string;
  readonly creatorDeviceId: string;
  readonly joinerDeviceId: string | null;
  readonly state: PairingState;
  readonly join: PairingJoin | null;
  readonly accept: PairingAccept | null;
  readonly expiresAt: number;
}

interface DeviceRow {
  readonly label: string;
  readonly platform: string;
  readonly signPub: string;
  readonly noisePub: string;
  readonly wrapPub: string;
  readonly relayState: string;
}

const SELECT_MAILBOX = `SELECT pairing_id, account_id, creator_device_id, joiner_device_id, state,
       join_json, accept_json, expires_at
  FROM pairings WHERE pairing_id = $1`;

const SELECT_DEVICE = `SELECT label, platform, sign_pub, noise_pub, wrap_pub, relay_state
  FROM devices WHERE account_id = $1 AND device_id = $2`;

/** Mailboxes a sweep may expire: still live now, past their deadline. */
const SELECT_EXPIRED = `SELECT pairing_id, account_id, creator_device_id, joiner_device_id, state
  FROM pairings WHERE state IN ('created','joined') AND expires_at <= $1`;

/**
 * The pairing mailbox over the relay database. Every method is a transaction
 * body: the HTTP layer decides authentication, this module decides the state
 * machine.
 */
export function createPairingMailbox(options: PairingMailboxOptions): PairingMailbox {
  const { db, now, notify } = options;

  /**
   * A mailbox that is gone, foreign, or past its deadline is one answer: 404
   * `PAIRING_EXPIRED`. The code is what the client turns into its `expired`
   * state (§3.8); `RELAY_NOT_FOUND` would read as "no such endpoint".
   */
  function pairingExpired(): RelayHttpError {
    return new RelayHttpError({
      status: 404,
      code: "PAIRING_EXPIRED",
      message: "this pairing mailbox is not open",
    });
  }

  function toStatus(row: MailboxRow): PairingStatus {
    return {
      pairingId: row.pairingId,
      state: row.state,
      expiresAt: isoTimestamp(row.expiresAt),
      ...(row.join === null ? {} : { join: row.join }),
      ...(row.accept === null ? {} : { accept: row.accept }),
    };
  }

  async function readRow(q: Queryable, pairingId: string): Promise<MailboxRow | null> {
    const stored = (await q.query(SELECT_MAILBOX, [pairingId])).rows[0];
    if (stored === undefined) return null;
    const state = String(stored.state);
    if (!isPairingState(state)) throw new Error(`the relay database holds an unknown mailbox state: ${state}`);
    const join = stored.join_json === null ? null : (JSON.parse(String(stored.join_json)) as PairingJoin);
    const accept = stored.accept_json === null ? null : (JSON.parse(String(stored.accept_json)) as PairingAccept);
    return {
      pairingId: String(stored.pairing_id),
      accountId: String(stored.account_id),
      creatorDeviceId: String(stored.creator_device_id),
      joinerDeviceId:
        stored.joiner_device_id === null || stored.joiner_device_id === undefined
          ? null
          : String(stored.joiner_device_id),
      state,
      join,
      accept,
      expiresAt: Number(stored.expires_at),
    };
  }

  async function liveRow(
    q: Queryable,
    auth: AuthContext,
    pairingId: string,
    expected: readonly PairingState[],
  ): Promise<MailboxRow> {
    const row = await readRow(q, pairingId);
    if (row === null || row.accountId !== auth.accountId) throw pairingExpired();
    if (!expected.includes(row.state)) throw pairingExpired();
    if (row.expiresAt <= now()) throw pairingExpired();
    return row;
  }

  return {
    create(auth, pairingId) {
      return db.tx(async (q) => {
        const at = now();
        // An id that already exists is the client reusing a code or racing its
        // own retry: one answer, and the design names it PAIRING_EXPIRED.
        if ((await q.query("SELECT 1 AS hit FROM pairings WHERE pairing_id = $1", [pairingId])).rows[0] !== undefined) {
          throw new RelayHttpError({
            status: 409,
            code: "PAIRING_EXPIRED",
            message: "this pairing id is already in use",
          });
        }
        const countRow = (
          await q.query(
            "SELECT COUNT(*) AS n FROM pairings WHERE account_id = $1 AND state IN ('created','joined') AND expires_at > $2",
            [auth.accountId, at],
          )
        ).rows[0];
        const live = Number(countRow?.n ?? 0);
        if (live >= MAX_LIVE_MAILBOXES) {
          throw rateLimited("RELAY_RATE_LIMITED", "two pairing mailboxes are already open for this account", LIVE_CAP_RETRY_MS);
        }
        const expiresAt = at + MAILBOX_TTL_MS;
        await q.query(
          `INSERT INTO pairings (pairing_id, account_id, creator_device_id, state, expires_at, created_at)
           VALUES ($1, $2, $3, 'created', $4, $5)`,
          [pairingId, auth.accountId, auth.deviceId, expiresAt, at],
        );
        await recordAudit(q, at, {
          kind: "pairing.created",
          outcome: "ok",
          accountId: auth.accountId,
          deviceId: auth.deviceId,
        });
        const created = await readRow(q, pairingId);
        if (created === null) throw new Error("the pairing mailbox vanished inside its own transaction");
        return toStatus(created);
      });
    },

    join(auth, pairingId, join) {
      return db.tx(async (q) => {
        const at = now();
        // Only a device the ledger has not admitted yet may join; anything else
        // gets the same 404, so a probe cannot learn whether the id exists.
        if (auth.relayState !== "pending") throw pairingExpired();
        const row = await liveRow(q, auth, pairingId, ["created"]);
        const device = (await q.query(SELECT_DEVICE, [auth.accountId, auth.deviceId])).rows[0];
        if (device === undefined) throw pairingExpired();
        const stored = toDeviceRow(device);
        if (join.descriptor.deviceId !== auth.deviceId) {
          throw badRequest("the descriptor belongs to another device");
        }
        if (!descriptorMatches(join.descriptor, stored)) {
          throw badRequest("the descriptor does not match this device");
        }
        await q.query(
          "UPDATE pairings SET state = 'joined', joiner_device_id = $1, join_json = $2 WHERE pairing_id = $3 AND state = 'created'",
          [auth.deviceId, JSON.stringify(join), pairingId],
        );
        await recordAudit(q, at, {
          kind: "pairing.joined",
          outcome: "ok",
          accountId: auth.accountId,
          deviceId: auth.deviceId,
          peerDeviceId: row.creatorDeviceId,
        });
        notify(auth.accountId, row.creatorDeviceId, {
          type: "pairing.event",
          pairingId,
          event: "joined",
        });
        const joined = await readRow(q, pairingId);
        if (joined === null) throw new Error("the pairing mailbox vanished inside its own transaction");
        return toStatus(joined);
      });
    },

    accept(auth, pairingId, accept) {
      return db.tx(async (q) => {
        const at = now();
        const row = await liveRow(q, auth, pairingId, ["joined"]);
        // Only the creator accepts; the joiner reads the same state with GET.
        if (row.creatorDeviceId !== auth.deviceId) throw pairingExpired();
        if (row.joinerDeviceId === null) throw pairingExpired();
        const head = (
          await q.query("SELECT 1 AS hit FROM ledger_entries WHERE account_id = $1 AND entry_hash = $2", [
            auth.accountId,
            accept.headHash,
          ])
        ).rows[0];
        if (head === undefined) {
          throw new RelayHttpError({
            status: 409,
            code: "LEDGER_CONFLICT",
            message: "the head the creator names is not on this account's chain",
          });
        }
        const admitted = (
          await q.query(
            `SELECT 1 AS hit FROM ledger_entries
              WHERE account_id = $1 AND kind = 'device.add'
                AND (body_json::jsonb #>> '{body,device,deviceId}') = $2`,
            [auth.accountId, row.joinerDeviceId],
          )
        ).rows[0];
        if (admitted === undefined) {
          throw new RelayHttpError({
            status: 409,
            code: "LEDGER_CONFLICT",
            message: "the ledger does not admit the joining device yet",
          });
        }
        await q.query("UPDATE pairings SET state = 'accepted', accept_json = $1 WHERE pairing_id = $2 AND state = 'joined'", [
          JSON.stringify(accept),
          pairingId,
        ]);
        await recordAudit(q, at, {
          kind: "pairing.accepted",
          outcome: "ok",
          accountId: auth.accountId,
          deviceId: auth.deviceId,
          peerDeviceId: row.joinerDeviceId,
        });
        notify(auth.accountId, row.joinerDeviceId, {
          type: "pairing.event",
          pairingId,
          event: "accepted",
        });
        const accepted = await readRow(q, pairingId);
        if (accepted === null) throw new Error("the pairing mailbox vanished inside its own transaction");
        return toStatus(accepted);
      });
    },

    async read(auth, pairingId) {
      const row = await readRow(db, pairingId);
      if (row === null || row.accountId !== auth.accountId) throw pairingExpired();
      // Both ends may poll; any third device of the account may not.
      if (row.creatorDeviceId !== auth.deviceId && row.joinerDeviceId !== auth.deviceId) throw pairingExpired();
      return toStatus(row);
    },

    close(auth, pairingId) {
      return db.tx(async (q) => {
        const at = now();
        const row = await readRow(q, pairingId);
        if (row === null || row.accountId !== auth.accountId || row.creatorDeviceId !== auth.deviceId) {
          throw pairingExpired();
        }
        const closedResult = await q.query(
          "UPDATE pairings SET state = 'closed' WHERE pairing_id = $1 AND state IN ('created','joined')",
          [pairingId],
        );
        const changed = (closedResult.rowCount ?? 0) > 0;
        if (changed) {
          await recordAudit(q, at, {
            kind: "pairing.closed",
            outcome: "ok",
            accountId: auth.accountId,
            deviceId: auth.deviceId,
            peerDeviceId: row.joinerDeviceId,
          });
          if (row.joinerDeviceId !== null) {
            notify(auth.accountId, row.joinerDeviceId, {
              type: "pairing.event",
              pairingId,
              event: "closed",
            });
          }
        }
        const closed = await readRow(q, pairingId);
        if (closed === null) throw new Error("the pairing mailbox vanished inside its own transaction");
        // Already finished is not an error: the creator's retry must be safe.
        return toStatus(closed);
      });
    },

    sweep() {
      return db.tx(async (q) => {
        const at = now();
        let expired = 0;
        const stale = (await q.query(SELECT_EXPIRED, [at])).rows;
        for (const stored of stale) {
          const expiredResult = await q.query(
            "UPDATE pairings SET state = 'expired' WHERE pairing_id = $1 AND state IN ('created','joined')",
            [String(stored.pairing_id)],
          );
          if ((expiredResult.rowCount ?? 0) === 0) continue;
          expired += 1;
          const accountId = String(stored.account_id);
          const creator = String(stored.creator_device_id);
          const joiner =
            stored.joiner_device_id === null || stored.joiner_device_id === undefined
              ? null
              : String(stored.joiner_device_id);
          await recordAudit(q, at, {
            kind: "pairing.expired",
            outcome: "ok",
            accountId,
            deviceId: creator,
            peerDeviceId: joiner,
          });
          notify(accountId, creator, { type: "pairing.event", pairingId: String(stored.pairing_id), event: "closed" });
          if (joiner !== null) {
            notify(accountId, joiner, { type: "pairing.event", pairingId: String(stored.pairing_id), event: "closed" });
          }
        }
        await q.query("DELETE FROM pairings WHERE expires_at <= $1", [at - MAILBOX_RETENTION_MS]);
        return expired;
      });
    },
  };
}

function toDeviceRow(row: Record<string, unknown>): DeviceRow {
  return {
    label: String(row.label),
    platform: String(row.platform),
    signPub: String(row.sign_pub),
    noisePub: String(row.noise_pub),
    wrapPub: row.wrap_pub === null || row.wrap_pub === undefined ? "" : String(row.wrap_pub),
    relayState: String(row.relay_state),
  };
}

/**
 * The descriptor and the device row must describe the same key material: the
 * row was written at login from the same descriptor, so a difference means the
 * joining client is not the device that authenticated.
 */
function descriptorMatches(descriptor: PairingJoin["descriptor"], device: DeviceRow): boolean {
  return (
    descriptor.label === device.label &&
    descriptor.platform === device.platform &&
    descriptor.signPub === device.signPub &&
    descriptor.noisePub === device.noisePub &&
    (descriptor.wrapPub ?? "") === device.wrapPub
  );
}

const PAIRING_STATES: readonly string[] = ["created", "joined", "accepted", "closed", "expired"];

function isPairingState(value: string): value is PairingState {
  return PAIRING_STATES.includes(value);
}
