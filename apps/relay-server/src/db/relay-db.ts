import { type MigrationResult, migrate } from "./migrations.js";
import { openConnection, runInTransaction, type SqliteConnection, type TransactionMode } from "./sqlite.js";

/**
 * The relay's database (detailed design §2.3). The services that own each
 * table add their repository here; like `tx`, a repository exposes
 * synchronous methods over domain types and never the driver.
 */
export interface RelayDb {
  tx<T>(mode: TransactionMode, fn: () => T): T;
  /**
   * The driver connection, for the modules that own their SQL directly
   * (detailed design §2.3). A repository narrows this behind synchronous
   * methods over domain types; outside `db/` only the account and ledger
   * services use it, together with `tx` for their transaction boundaries.
   */
  readonly connection: SqliteConnection;
  /** Idempotent. */
  close(): void;
}

export interface OpenRelayDbOptions {
  readonly path: string;
  readonly backupDir: string;
}

export interface OpenedRelayDb {
  readonly db: RelayDb;
  readonly migration: MigrationResult;
}

/** Open the database and apply pending migrations; the connection is closed again when that fails. */
export function openRelayDb(options: OpenRelayDbOptions): OpenedRelayDb {
  const conn = openConnection(options.path);
  let migration: MigrationResult;
  try {
    migration = migrate(conn, { backupDir: options.backupDir });
  } catch (error) {
    conn.close();
    throw error;
  }
  let open = true;
  const db: RelayDb = {
    connection: conn,
    tx: (mode, fn) => runInTransaction(conn, mode, fn),
    close: () => {
      if (!open) return;
      open = false;
      conn.close();
    },
  };
  return { db, migration };
}
