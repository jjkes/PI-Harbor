import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { MIGRATIONS, type Migration, migrate, SCHEMA_VERSION, SchemaVersionError } from "./migrations.js";
import { openConnection, type SqliteConnection } from "./sqlite.js";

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

/** A later version, as the next release would add it. */
const NEXT: Migration = { version: SCHEMA_VERSION + 1, sql: "ALTER TABLE accounts ADD COLUMN test_note TEXT" };
const WITH_NEXT: readonly Migration[] = [...MIGRATIONS, NEXT];
const NEXT_BACKUP = `pre-migrate-${SCHEMA_VERSION}-${SCHEMA_VERSION + 1}`;

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

interface Fixture {
  readonly conn: SqliteConnection;
  readonly backupDir: string;
}

function fixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "relay-migrate-"));
  const conn = openConnection(join(dir, "relay.sqlite"));
  cleanups.push(() => {
    conn.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { conn, backupDir: join(dir, "backups") };
}

function names(conn: SqliteConnection, type: "table" | "index"): string[] {
  return conn
    .prepare("SELECT name FROM sqlite_master WHERE type = ? AND substr(name, 1, 7) <> 'sqlite_' ORDER BY name")
    .all(type)
    .map((row) => String(row.name));
}

function columns(conn: SqliteConnection, table: string): string[] {
  return conn
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .map((row) => String(row.name));
}

function storedVersion(conn: SqliteConnection): number {
  return Number(conn.prepare("SELECT version FROM schema_version").get()?.version);
}

function addAccount(conn: SqliteConnection, id: string): void {
  conn
    .prepare("INSERT INTO accounts (id, email, status, created_at) VALUES (?, ?, 'active', 0)")
    .run(id, `${id}@example.com`);
}

describe("migrate", () => {
  it("creates every table on an empty database without a backup", () => {
    const { conn, backupDir } = fixture();
    expect(migrate(conn, { backupDir })).toEqual({ from: 0, to: SCHEMA_VERSION });
    expect(names(conn, "table")).toEqual(RELAY_TABLES);
    expect(names(conn, "index")).toEqual(
      expect.arrayContaining(["audit_time", "auth_sessions_family", "ledger_signer_time"]),
    );
    expect(storedVersion(conn)).toBe(SCHEMA_VERSION);
    expect(existsSync(backupDir)).toBe(false);
  });

  it("creates the columns the detailed design adds", () => {
    const { conn, backupDir } = fixture();
    migrate(conn, { backupDir });
    expect(columns(conn, "accounts")).toContain("genesis_device_id");
    expect(columns(conn, "devices")).toEqual(expect.arrayContaining(["client_version", "sharing", "signed_out"]));
    expect(columns(conn, "auth_sessions")).toContain("rotated_at");
    expect(columns(conn, "ledger_entries")).toEqual(expect.arrayContaining(["kind", "signer"]));
    expect(columns(conn, "pairings")).toEqual(expect.arrayContaining(["joiner_device_id", "created_at"]));
  });

  it("enforces the schema's foreign keys and checks", () => {
    const { conn, backupDir } = fixture();
    migrate(conn, { backupDir });
    const device = conn.prepare(
      "INSERT INTO devices (account_id, device_id, sign_pub, noise_pub, wrap_pub, label, platform, relay_state, created_at) VALUES (?, 'd1', 's', 'n', 'w', 'l', 'p', ?, 0)",
    );
    expect(() => device.run("missing", "pending")).toThrow(/FOREIGN KEY/);
    addAccount(conn, "a1");
    expect(() => device.run("a1", "unknown")).toThrow(/CHECK/);
    device.run("a1", "pending");
  });

  it("does nothing when the database is current", () => {
    const { conn, backupDir } = fixture();
    migrate(conn, { backupDir });
    expect(migrate(conn, { backupDir })).toEqual({ from: SCHEMA_VERSION, to: SCHEMA_VERSION });
    expect(existsSync(backupDir)).toBe(false);
  });

  it("refuses a database newer than the code and leaves it untouched", () => {
    const { conn, backupDir } = fixture();
    migrate(conn, { backupDir, migrations: WITH_NEXT });
    expect(() => migrate(conn, { backupDir })).toThrow(SchemaVersionError);
    expect(storedVersion(conn)).toBe(SCHEMA_VERSION + 1);
    expect(columns(conn, "accounts")).toContain("test_note");
    expect(existsSync(backupDir)).toBe(false);
  });

  it("backs the database up before applying a pending version", () => {
    const { conn, backupDir } = fixture();
    migrate(conn, { backupDir });
    addAccount(conn, "a1");
    const backupPath = join(backupDir, `${NEXT_BACKUP}.sqlite`);
    expect(migrate(conn, { backupDir, migrations: WITH_NEXT })).toEqual({
      from: SCHEMA_VERSION,
      to: SCHEMA_VERSION + 1,
      backupPath,
    });
    expect(storedVersion(conn)).toBe(SCHEMA_VERSION + 1);
    expect(columns(conn, "accounts")).toContain("test_note");

    const copy = new DatabaseSync(backupPath, { readOnly: true });
    try {
      expect(storedVersion(copy)).toBe(SCHEMA_VERSION);
      expect(columns(copy, "accounts")).not.toContain("test_note");
      expect(
        copy
          .prepare("SELECT id FROM accounts")
          .all()
          .map((row) => row.id),
      ).toEqual(["a1"]);
    } finally {
      copy.close();
    }
  });

  it("rolls a failed migration back and keeps the first backup when it is retried", () => {
    const { conn, backupDir } = fixture();
    migrate(conn, { backupDir });
    const broken: readonly Migration[] = [
      ...MIGRATIONS,
      { version: SCHEMA_VERSION + 1, sql: "ALTER TABLE accounts ADD COLUMN test_note TEXT; THIS IS NOT SQL;" },
    ];
    expect(() => migrate(conn, { backupDir, migrations: broken })).toThrow();
    expect(storedVersion(conn)).toBe(SCHEMA_VERSION);
    expect(columns(conn, "accounts")).not.toContain("test_note");
    expect(conn.isTransaction).toBe(false);

    const retried = migrate(conn, { backupDir, migrations: WITH_NEXT });
    expect(retried.backupPath).toBe(join(backupDir, `${NEXT_BACKUP}.2.sqlite`));
    expect(existsSync(join(backupDir, `${NEXT_BACKUP}.sqlite`))).toBe(true);
    expect(storedVersion(conn)).toBe(SCHEMA_VERSION + 1);
  });

  it("refuses a database that has tables but no schema version", () => {
    const { conn, backupDir } = fixture();
    conn.exec("CREATE TABLE something_else (id INTEGER)");
    expect(() => migrate(conn, { backupDir })).toThrow(SchemaVersionError);
    expect(names(conn, "table")).toEqual(["something_else"]);
  });

  it("refuses a malformed schema_version table", () => {
    const { conn, backupDir } = fixture();
    migrate(conn, { backupDir });
    conn.exec("INSERT INTO schema_version (version) VALUES (7)");
    expect(() => migrate(conn, { backupDir })).toThrow(/malformed/);
  });

  it("refuses a migration list with a gap", () => {
    const { conn, backupDir } = fixture();
    expect(() => migrate(conn, { backupDir, migrations: [{ version: 2, sql: "SELECT 1" }] })).toThrow(
      /without gaps/,
    );
    expect(names(conn, "table")).toEqual([]);
  });
});
