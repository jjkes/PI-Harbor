import { afterEach, describe, expect, it } from "vitest";
import { MIGRATIONS, type Migration, migrate, SCHEMA_VERSION, SchemaVersionError } from "./migrations.js";
import type { Queryable } from "./postgres.js";
import { openEmptyTestDb, type TestPool } from "./test-support.js";

const RELAY_TABLES = [
  "access_tokens",
  "accounts",
  "audit_events",
  "auth_sessions",
  "devices",
  "ledger_acks",
  "ledger_entries",
  "pairings",
  "schema_version",
  "setup_codes",
  "vault_keys",
  "vault_objects",
];

const RELAY_INDEXES = ["audit_time", "auth_sessions_family", "ledger_signer_time"];

/** A later version, as the next release would add it. */
const NEXT: Migration = { version: SCHEMA_VERSION + 1, sql: "ALTER TABLE accounts ADD COLUMN test_note TEXT" };
const WITH_NEXT: readonly Migration[] = [...MIGRATIONS, NEXT];

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture(): Promise<{ db: TestPool["db"] }> {
  const pool = await openEmptyTestDb();
  cleanups.push(() => pool.cleanup());
  return { db: pool.db };
}

async function tables(db: Queryable): Promise<string[]> {
  return (
    await db.query(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' ORDER BY table_name`,
    )
  ).rows.map((row) => String(row.table_name));
}

async function indexes(db: Queryable): Promise<string[]> {
  return (
    await db.query(
      `SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() ORDER BY indexname`,
    )
  ).rows.map((row) => String(row.indexname));
}

async function columns(db: Queryable, table: string): Promise<string[]> {
  return (
    await db.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = $1 ORDER BY ordinal_position`,
      [table],
    )
  ).rows.map((row) => String(row.column_name));
}

async function storedVersion(db: Queryable): Promise<number> {
  const row = (await db.query("SELECT version FROM schema_version")).rows[0];
  return Number(row?.version);
}

async function addAccount(db: Queryable, id: string): Promise<void> {
  await db.query("INSERT INTO accounts (id, email, status, created_at) VALUES ($1, $2, 'active', 0)", [
    id,
    `${id}@example.com`,
  ]);
}

describe("migrate", () => {
  it("creates every table on an empty database", async () => {
    const { db } = await fixture();
    expect(await migrate(db)).toEqual({ from: 0, to: SCHEMA_VERSION });
    expect(await tables(db)).toEqual(RELAY_TABLES);
    expect(await indexes(db)).toEqual(expect.arrayContaining(RELAY_INDEXES));
    expect(await storedVersion(db)).toBe(SCHEMA_VERSION);
  });

  it("creates the columns the detailed design adds", async () => {
    const { db } = await fixture();
    await migrate(db);
    expect(await columns(db, "accounts")).toContain("genesis_device_id");
    expect(await columns(db, "devices")).toEqual(expect.arrayContaining(["client_version", "sharing", "signed_out"]));
    expect(await columns(db, "auth_sessions")).toContain("rotated_at");
    expect(await columns(db, "ledger_entries")).toEqual(expect.arrayContaining(["kind", "signer"]));
    expect(await columns(db, "pairings")).toEqual(expect.arrayContaining(["joiner_device_id", "created_at"]));
    expect(await columns(db, "audit_events")).toContain("detail");
  });

  it("enforces the schema's foreign keys and checks", async () => {
    const { db } = await fixture();
    await migrate(db);
    const insertDevice = (accountId: string, state: string) =>
      db.query(
        `INSERT INTO devices (account_id, device_id, sign_pub, noise_pub, wrap_pub, label, platform, relay_state, created_at)
         VALUES ($1, 'd1', 's', 'n', 'w', 'l', 'p', $2, 0)`,
        [accountId, state],
      );
    await expect(insertDevice("missing", "pending")).rejects.toThrow(/foreign key/i);
    await addAccount(db, "a1");
    await expect(insertDevice("a1", "unknown")).rejects.toThrow(/check constraint/i);
    await insertDevice("a1", "pending");
  });

  it("does nothing when the database is current", async () => {
    const { db } = await fixture();
    await migrate(db);
    expect(await migrate(db)).toEqual({ from: SCHEMA_VERSION, to: SCHEMA_VERSION });
  });

  it("refuses a database newer than the code and leaves it untouched", async () => {
    const { db } = await fixture();
    await migrate(db, { migrations: WITH_NEXT });
    await expect(migrate(db)).rejects.toThrow(SchemaVersionError);
    expect(await storedVersion(db)).toBe(SCHEMA_VERSION + 1);
    expect(await columns(db, "accounts")).toContain("test_note");
  });

  it("rolls a failed migration back and can be retried", async () => {
    const { db } = await fixture();
    await migrate(db);
    const broken: readonly Migration[] = [
      ...MIGRATIONS,
      { version: SCHEMA_VERSION + 1, sql: "ALTER TABLE accounts ADD COLUMN test_note TEXT; THIS IS NOT SQL;" },
    ];
    await expect(migrate(db, { migrations: broken })).rejects.toThrow();
    expect(await storedVersion(db)).toBe(SCHEMA_VERSION);
    expect(await columns(db, "accounts")).not.toContain("test_note");

    expect(await migrate(db, { migrations: WITH_NEXT })).toEqual({
      from: SCHEMA_VERSION,
      to: SCHEMA_VERSION + 1,
    });
    expect(await storedVersion(db)).toBe(SCHEMA_VERSION + 1);
    expect(await columns(db, "accounts")).toContain("test_note");
  });

  it("refuses a database that has tables but no schema version", async () => {
    const { db } = await fixture();
    await db.query("CREATE TABLE something_else (id INTEGER)");
    await expect(migrate(db)).rejects.toThrow(SchemaVersionError);
    expect(await tables(db)).toEqual(["something_else"]);
  });

  it("refuses a malformed schema_version table", async () => {
    const { db } = await fixture();
    await migrate(db);
    await db.query("INSERT INTO schema_version (version) VALUES (7)");
    await expect(migrate(db)).rejects.toThrow(/malformed/);
  });

  it("refuses a migration list with a gap", async () => {
    const { db } = await fixture();
    await expect(migrate(db, { migrations: [{ version: 2, sql: "SELECT 1" }] })).rejects.toThrow(/without gaps/);
    expect(await tables(db)).toEqual([]);
  });
});
