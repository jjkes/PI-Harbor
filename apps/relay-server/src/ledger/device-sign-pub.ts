import { forbidden } from "../http/errors.js";
import type { Queryable } from "../db/relay-db.js";

/**
 * The signing key the relay holds for one device. A device that has no row here
 * cannot have signed anything the relay will accept (§2.6, §2.9).
 */
export async function deviceSignPubOf(db: Queryable, accountId: string, deviceId: string): Promise<string> {
  const row = (
    await db.query("SELECT sign_pub FROM devices WHERE account_id = $1 AND device_id = $2", [accountId, deviceId])
  ).rows[0];
  if (row === undefined) throw forbidden("LEDGER_INVALID", "the signing device has no row on this relay");
  return String(row.sign_pub);
}
