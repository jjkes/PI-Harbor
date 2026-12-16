import { randomBytes } from "node:crypto";
import { Client } from "pg";
import { type OpenedRelayDb, openRelayDb } from "./relay-db.js";
import { createPostgresDb, type RelayDb } from "./postgres.js";

/*
 * PostgreSQL test support: one schema per test context, created in the test
 * database and addressed through `search_path`, so parallel test files never
 * see each other's rows.
 *
 * `RELAY_TEST_DATABASE_URL` selects the database; without it the tests use a
 * local `relay_test` database as the current operating-system user. The role
 * needs CREATE on that database (owner or superuser).
 */
export const TEST_DATABASE_URL = process.env.RELAY_TEST_DATABASE_URL ?? "postgres://127.0.0.1:5432/relay_test";

let schemaCounter = 0;

export interface TestSchema {
  readonly schema: string;
  /** A connection whose `search_path` is this schema: pass it to `openRelayDb`. */
  readonly databaseUrl: string;
  /** The base database URL without any `search_path` option. */
  readonly adminUrl: string;
  drop(): Promise<void>;
}

export async function createTestSchema(databaseUrl: string = TEST_DATABASE_URL): Promise<TestSchema> {
  schemaCounter += 1;
  const schema = `relay_test_${process.pid}_${schemaCounter}_${randomBytes(4).toString("hex")}`;
  const admin = new Client({ connectionString: databaseUrl });
  await admin.connect();
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
  } finally {
    await admin.end();
  }
  const url = new URL(databaseUrl);
  url.searchParams.set("options", `-c search_path=${schema}`);
  return {
    schema,
    databaseUrl: url.toString(),
    adminUrl: databaseUrl,
    async drop(): Promise<void> {
      const cleanup = new Client({ connectionString: databaseUrl });
      await cleanup.connect();
      try {
        await cleanup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      } finally {
        await cleanup.end();
      }
    },
  };
}

export interface TestDatabase extends OpenedRelayDb {
  readonly schema: string;
  readonly databaseUrl: string;
  cleanup(): Promise<void>;
}

/** A migrated relay schema; `cleanup` closes the pool and drops the schema. */
export async function openTestDb(databaseUrl: string = TEST_DATABASE_URL): Promise<TestDatabase> {
  const testSchema = await createTestSchema(databaseUrl);
  try {
    const opened = await openRelayDb({ databaseUrl: testSchema.databaseUrl });
    return {
      ...opened,
      schema: testSchema.schema,
      databaseUrl: testSchema.databaseUrl,
      async cleanup(): Promise<void> {
        await opened.db.close();
        await testSchema.drop();
      },
    };
  } catch (error) {
    await testSchema.drop().catch(() => undefined);
    throw error;
  }
}

export interface TestPool {
  readonly db: RelayDb;
  readonly schema: string;
  readonly databaseUrl: string;
  cleanup(): Promise<void>;
}

/** An unmigrated connection on a fresh schema, for migration and driver tests. */
export async function openEmptyTestDb(databaseUrl: string = TEST_DATABASE_URL): Promise<TestPool> {
  const testSchema = await createTestSchema(databaseUrl);
  const db = createPostgresDb({ connectionString: testSchema.databaseUrl });
  return {
    db,
    schema: testSchema.schema,
    databaseUrl: testSchema.databaseUrl,
    async cleanup(): Promise<void> {
      await db.close().catch(() => undefined);
      await testSchema.drop();
    },
  };
}
