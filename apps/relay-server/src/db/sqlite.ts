import { DatabaseSync } from "node:sqlite";

/**
 * The SQLite driver (`node:sqlite`). Only `db/` imports it: repositories
 * expose synchronous methods over domain types and never the driver
 * (detailed design §2.1, §2.3).
 */
export type SqliteConnection = DatabaseSync;

/**
 * `exclusive` is for an operator command running against a database no service
 * holds (detailed design §2.10): it takes the write lock before reading, so a
 * concurrent relay process cannot slip a write between the reads and the writes.
 */
export type TransactionMode = "deferred" | "immediate" | "exclusive";

/**
 * Open the relay database with the connection parameters of detailed design
 * §2.3. `synchronous = NORMAL` is only safe against power loss in WAL mode,
 * so a database that cannot switch to WAL is refused.
 */
export function openConnection(path: string): SqliteConnection {
  const conn = new DatabaseSync(path);
  try {
    const mode = conn.prepare("PRAGMA journal_mode = WAL").get()?.journal_mode;
    if (mode !== "wal") {
      throw new Error(`the relay database cannot use WAL (journal_mode is ${String(mode)})`);
    }
    conn.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;");
  } catch (error) {
    conn.close();
    throw error;
  }
  return conn;
}

/**
 * Run `fn` in one transaction: commit when it returns, roll back and rethrow
 * when it throws. The body must be synchronous, and transactions do not nest
 * because SQLite has no nested `BEGIN`.
 */
export function runInTransaction<T>(conn: SqliteConnection, mode: TransactionMode, fn: () => T): T {
  if (conn.isTransaction) {
    throw new Error("a relay database transaction is already open");
  }
  conn.exec(BEGIN[mode]);
  try {
    const result = fn();
    if (isThenable(result)) {
      throw new TypeError("a relay database transaction body must be synchronous");
    }
    conn.exec("COMMIT");
    return result;
  } catch (error) {
    if (conn.isTransaction) {
      try {
        conn.exec("ROLLBACK");
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], "a relay database transaction failed and could not roll back");
      }
    }
    throw error;
  }
}

function isThenable(value: unknown): boolean {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof Reflect.get(value, "then") === "function"
  );
}

/** One `BEGIN` per mode, so the compiler notices a mode that has no statement. */
const BEGIN: Readonly<Record<TransactionMode, string>> = {
  deferred: "BEGIN DEFERRED",
  immediate: "BEGIN IMMEDIATE",
  exclusive: "BEGIN EXCLUSIVE",
};
