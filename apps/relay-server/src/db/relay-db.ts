import { type MigrationResult, migrate } from "./migrations.js";
import { createPostgresDb, type RelayDb } from "./postgres.js";

export type { RelayDb, Queryable, QueryResult } from "./postgres.js";

export interface OpenRelayDbOptions {
  /** `RELAY_DATABASE_URL`: the PostgreSQL database connection. */
  readonly databaseUrl: string;
}

export interface OpenedRelayDb {
  readonly db: RelayDb;
  readonly migration: MigrationResult;
}

/** Open the database and apply pending migrations; the pool is closed again when that fails. */
export async function openRelayDb(options: OpenRelayDbOptions): Promise<OpenedRelayDb> {
  const db = createPostgresDb({ connectionString: options.databaseUrl });
  let migration: MigrationResult;
  try {
    migration = await migrate(db);
  } catch (error) {
    await db.close().catch(() => undefined);
    throw error;
  }
  return { db, migration };
}
