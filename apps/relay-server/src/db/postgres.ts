import { AsyncLocalStorage } from "node:async_hooks";
import { type Pool as PgPool, Pool, type PoolClient } from "pg";

/**
 * One database connection or pool. Only `db/` imports `pg`: repositories expose
 * methods over domain types and never the driver (detailed design §2.1, §2.3).
 */
export interface Queryable {
  query<R = Record<string, unknown>>(text: string, params?: readonly unknown[]): Promise<QueryResult<R>>;
}

export interface QueryResult<R> {
  readonly rows: R[];
  readonly rowCount: number | null;
}

export interface RelayDb extends Queryable {
  /**
   * Run `fn` inside one transaction on one connection. Pending calls are
   * serialised the way SQLite's single writer was: every transaction takes the
   * same advisory lock before its first statement and releases it on commit or
   * rollback. Transactions do not nest.
   */
  tx<T>(fn: (client: Queryable) => Promise<T>): Promise<T>;
  /** Idempotent; waits for checked-out connections to finish. */
  close(): Promise<void>;
}

export interface PostgresDbOptions {
  /** `postgres://` / `postgresql://` URL, options included. */
  readonly connectionString: string;
  /** Pool size; defaults to the driver's 10. */
  readonly max?: number;
}

/**
 * Transaction serialisation key: every relay transaction holds this one
 * advisory lock for its lifetime, reproducing the single-writer model the
 * repositories assume (`BEGIN IMMEDIATE` under the previous driver).
 */
const TRANSACTION_LOCK_KEY = 728_211_034;

export function createPostgresDb(options: PostgresDbOptions): RelayDb {
  const pool: PgPool = new Pool({
    connectionString: options.connectionString,
    ...(options.max === undefined ? {} : { max: options.max }),
  });
  // An idle client error (server restart, network drop) must be reported, not
  // crash the process as an unhandled 'error' event.
  pool.on("error", (error) => {
    process.emitWarning(`the relay database pool reported an idle client error: ${String(error)}`);
  });
  const inTransaction = new AsyncLocalStorage<true>();
  let closed = false;

  return {
    query<R>(text: string, params?: readonly unknown[]): Promise<QueryResult<R>> {
      return queryOn(pool, text, params);
    },
    tx<T>(fn: (client: Queryable) => Promise<T>): Promise<T> {
      if (inTransaction.getStore() === true) {
        return Promise.reject(new Error("a relay database transaction is already open"));
      }
      return inTransaction.run(true, async () => {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          await client.query("SELECT pg_advisory_xact_lock($1)", [TRANSACTION_LOCK_KEY]);
          const result = await fn(clientQueryable(client));
          await client.query("COMMIT");
          return result;
        } catch (error) {
          try {
            await client.query("ROLLBACK");
          } catch (rollbackError) {
            throw new AggregateError([error, rollbackError], "a relay database transaction failed and could not roll back");
          }
          throw error;
        } finally {
          client.release();
        }
      });
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await pool.end();
    },
  };
}

async function queryOn<R>(client: Pick<PoolClient, "query"> | PgPool, text: string, params?: readonly unknown[]): Promise<QueryResult<R>> {
  const result =
    params === undefined
      ? await client.query(text)
      : await client.query(text, params as unknown[]);
  return { rows: result.rows as R[], rowCount: result.rowCount };
}

function clientQueryable(client: PoolClient): Queryable {
  return {
    query<R>(text: string, params?: readonly unknown[]): Promise<QueryResult<R>> {
      return queryOn(client, text, params);
    },
  };
}
