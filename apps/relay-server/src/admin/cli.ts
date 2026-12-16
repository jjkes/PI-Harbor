import { join } from "node:path";
import { openRelayDb } from "../db/relay-db.js";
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
 * same command. Under PostgreSQL the database layer's advisory lock serialises
 * those transactions against the relay's own.
 */

/** A relay that is not running has no cache, no links and no routes to update. */
const NO_SYNC: AdminSync = {
  invalidateTrust(): void {},
  closeLinks(): void {},
  blockLinks(): void {},
};

export interface AdminCliOptions {
  readonly dataDir: string;
  /** `RELAY_DATABASE_URL`: used only when no relay answers on the admin socket. */
  readonly databaseUrl: string;
  readonly command: string;
  readonly args: readonly string[];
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
  const { db } = await openRelayDb({ databaseUrl: options.databaseUrl });
  try {
    const context: AdminContext = {
      db,
      now: options.now ?? Date.now,
      dataDir: options.dataDir,
      sync: NO_SYNC,
    };
    return await runAdminCommand(context, options.command, options.args);
  } finally {
    await db.close();
  }
}
