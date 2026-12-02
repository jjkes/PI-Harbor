import { forbidden } from "../http/errors.js";
import type { RelayDb } from "../db/relay-db.js";

/**
 * The signing key the relay holds for one device. A device that has no row here
 * cannot have signed anything the relay will accept (§2.6, §2.9).
 */
export function deviceSignPubOf(db: RelayDb, accountId: string, deviceId: string): string {
  const row = db.connection
    .prepare("SELECT sign_pub FROM devices WHERE account_id = ? AND device_id = ?")
    .get(accountId, deviceId);
  if (row === undefined) throw forbidden("LEDGER_INVALID", "the signing device has no row on this relay");
  return String(row.sign_pub);
}
