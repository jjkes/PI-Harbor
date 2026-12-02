import { join } from "node:path";
import { openRelayDb } from "../db/relay-db.js";
import { RELAY_BACKUP_DIR, RELAY_DB_FILE } from "../index.js";
import {
  ADMIN_SOCKET_FILE,
  type AdminContext,
  type AdminResult,
  type AdminSync,
  runAdminCommand,
} from "./commands.js";
import { sendAdminCommand } from "./socket.js";

/*
 * The two ways `pi-relay-admin` runs one command (detailed design §2.10): the
 * command goes to the running relay over its admin socket, so the trust cache,
 * the long connections and the routes change with the database; or, only when
 * nothing answers on that socket, the CLI opens the database itself and runs the
 * same command inside `BEGIN EXCLUSIVE`.
 */

/** A relay that is not running has no cache, no links and no routes to update. */
const NO_SYNC: AdminSync = {
  invalidateTrust(): void {},
  closeLinks(): void {},
  blockLinks(): void {},
};

export interface AdminCliOptions {
  readonly dataDir: string;
  readonly command: string;
  readonly args: readonly string[];
  /** The database inside `dataDir`; defaults to the file the server opens. */
  readonly dbFile?: string;
  readonly now?: () => number;
}

/** Run one command against the running relay, or against its database. */
export async function runAdminCli(options: AdminCliOptions): Promise<AdminResult> {
  const remote = await sendAdminCommand(join(options.dataDir, ADMIN_SOCKET_FILE), {
    command: options.command,
    args: options.args,
  });
  if (remote !== null) return remote;
  // `openRelayDb` migrates first, exactly as the server does at startup, so a CLI
  // run after an upgrade leaves the database in the shape the server expects.
  const { db } = openRelayDb({
    path: join(options.dataDir, options.dbFile ?? RELAY_DB_FILE),
    backupDir: join(options.dataDir, RELAY_BACKUP_DIR),
  });
  try {
    const context: AdminContext = {
      db,
      now: options.now ?? Date.now,
      dataDir: options.dataDir,
      sync: NO_SYNC,
      mode: "exclusive",
    };
    return runAdminCommand(context, options.command, options.args);
  } finally {
    db.close();
  }
}
