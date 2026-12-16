import type { Queryable } from "../db/relay-db.js";

/*
 * The audit trail (detailed design §2.10). One row per event, written inside the
 * transaction that performs the change where there is one, so an action and its
 * record cannot disagree. Nothing here ever stores a password, a token, a setup
 * code, an address or a request body: the columns are identifiers, byte counts
 * and an outcome, and `detail` carries a seq or a ledger entry kind.
 */

export type AuditOutcome = "ok" | "refused";

export interface AuditEvent {
  readonly kind: string;
  readonly outcome: AuditOutcome;
  readonly accountId?: string | null;
  readonly deviceId?: string | null;
  readonly peerDeviceId?: string | null;
  readonly routeId?: string | null;
  readonly bytesUp?: number | null;
  readonly bytesDown?: number | null;
  /** A note that is not request data, such as `seq 12, device.add`. */
  readonly detail?: string | null;
}

/** Write one row. `at` is the injected clock, in milliseconds. */
export async function recordAudit(db: Queryable, at: number, event: AuditEvent): Promise<void> {
  await db.query(
    `INSERT INTO audit_events
       (account_id, device_id, kind, peer_device_id, route_id, bytes_up, bytes_down, outcome, detail, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      event.accountId ?? null,
      event.deviceId ?? null,
      event.kind,
      event.peerDeviceId ?? null,
      event.routeId ?? null,
      event.bytesUp ?? null,
      event.bytesDown ?? null,
      event.outcome,
      event.detail ?? null,
      at,
    ],
  );
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** How often expired rows are dropped; the window itself is `RELAY_AUDIT_RETENTION_DAYS`. */
export const AUDIT_SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** Delete the rows older than the retention window and report how many went. */
export async function sweepAuditRetention(db: Queryable, at: number, retentionDays: number): Promise<number> {
  const result = await db.query("DELETE FROM audit_events WHERE created_at < $1", [at - retentionDays * DAY_MS]);
  return result.rowCount ?? 0;
}
