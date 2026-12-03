import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { runInTransaction, type SqliteConnection } from "./sqlite.js";

/** One schema version. Versions are numbered 1, 2, 3, ... and never edited once released. */
export interface Migration {
  readonly version: number;
  readonly sql: string;
}

export interface MigrationResult {
  readonly from: number;
  readonly to: number;
  /** The copy taken before migrating; absent when nothing ran or the database was empty. */
  readonly backupPath?: string;
}

export interface MigrateOptions {
  /** Where `pre-migrate-<from>-<to>.sqlite` copies are written. */
  readonly backupDir: string;
  /** The versions to apply; tests pass a longer list to exercise an upgrade. */
  readonly migrations?: readonly Migration[];
}

/** The database is newer than this code, is not a relay database, or has a malformed version. */
export class SchemaVersionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SchemaVersionError";
  }
}

/**
 * Version 1: design §6.5 plus the columns detailed design §2.3 adds for
 * genesis protection, refresh replay detection, rate counting and the
 * presence fallback. Times are integer milliseconds.
 */
const SCHEMA_V1 = `
CREATE TABLE schema_version (version INTEGER NOT NULL);
CREATE TABLE accounts (
  id TEXT PRIMARY KEY,                    -- base64url of 16 bytes
  email TEXT NOT NULL UNIQUE,             -- trimmed and lower-cased
  password_hash TEXT,                     -- scrypt$N$r$p$salt$hash; NULL until activated
  status TEXT NOT NULL CHECK (status IN ('active','disabled')),
  genesis_device_id TEXT,                 -- the only device that may append genesis
  created_at INTEGER NOT NULL);
CREATE TABLE setup_codes (
  code_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL CHECK (purpose IN ('activate','reset')),
  expires_at INTEGER NOT NULL, used_at INTEGER);
CREATE TABLE devices (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  sign_pub TEXT NOT NULL, noise_pub TEXT NOT NULL, wrap_pub TEXT NOT NULL,
  label TEXT NOT NULL, platform TEXT NOT NULL,
  client_version TEXT,
  relay_state TEXT NOT NULL CHECK (relay_state IN ('pending','active','blocked')),
  sharing INTEGER NOT NULL DEFAULT 0,     -- last reported sharing state
  signed_out INTEGER NOT NULL DEFAULT 0,  -- last reported sign-out state
  created_at INTEGER NOT NULL, last_seen_at INTEGER,
  PRIMARY KEY (account_id, device_id));
CREATE TABLE auth_sessions (              -- one row per refresh token; a token family shares family_id
  id TEXT PRIMARY KEY, account_id TEXT NOT NULL, device_id TEXT NOT NULL,
  family_id TEXT NOT NULL, refresh_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  rotated_at INTEGER,                     -- rotated; using it again is a replay
  revoked_at INTEGER,
  FOREIGN KEY (account_id, device_id) REFERENCES devices(account_id, device_id) ON DELETE CASCADE);
CREATE INDEX auth_sessions_family ON auth_sessions(family_id);
CREATE TABLE access_tokens (
  token_hash TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES auth_sessions(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL);
CREATE TABLE ledger_entries (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL, entry_hash TEXT NOT NULL,
  kind TEXT NOT NULL, signer TEXT NOT NULL,  -- for rate counting
  body_json TEXT NOT NULL,                   -- the whole entry, with sig and cosig
  relay_appended_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, seq), UNIQUE (account_id, entry_hash));
CREATE INDEX ledger_signer_time ON ledger_entries(account_id, signer, relay_appended_at);
CREATE TABLE ledger_acks (
  account_id TEXT NOT NULL, device_id TEXT NOT NULL,
  seq INTEGER NOT NULL, head_hash TEXT NOT NULL, sig TEXT NOT NULL, received_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, device_id));
CREATE TABLE pairings (
  pairing_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  creator_device_id TEXT NOT NULL,
  joiner_device_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('created','joined','accepted','closed','expired')),
  join_json TEXT, accept_json TEXT, expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL);
CREATE TABLE vault_objects (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  vault_id TEXT NOT NULL, path TEXT NOT NULL, etag TEXT NOT NULL,
  size INTEGER NOT NULL, body BLOB NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, vault_id, path));
CREATE TABLE vault_keys (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  vault_id TEXT NOT NULL, recipient TEXT NOT NULL,
  wrapper_device_id TEXT NOT NULL, wrapped_json TEXT NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, vault_id, recipient));
CREATE TABLE audit_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT, device_id TEXT, kind TEXT NOT NULL, peer_device_id TEXT, route_id TEXT,
  bytes_up INTEGER, bytes_down INTEGER, outcome TEXT, created_at INTEGER NOT NULL);
CREATE INDEX audit_time ON audit_events(created_at);
`;

/**
 * Version 2: one free-text note per audit row. `ledger.append` uses it for the
 * seq and the entry kind, which §2.10 asks for and the event kind alone cannot
 * carry; it never holds a value taken from a request.
 */
const MIGRATION_2 = "ALTER TABLE audit_events ADD COLUMN detail TEXT;";

export const MIGRATIONS: readonly Migration[] = [
  { version: 1, sql: SCHEMA_V1 },
  { version: 2, sql: MIGRATION_2 },
];

/** The schema version this code writes. */
export const SCHEMA_VERSION = latestVersion(MIGRATIONS);

/**
 * Bring the database to the latest version this code knows (detailed design
 * §2.3). Pending versions run in one transaction, after a `VACUUM INTO`
 * backup. A database newer than the code is refused untouched, so an older
 * relay cannot write over a newer schema.
 */
export function migrate(conn: SqliteConnection, options: MigrateOptions): MigrationResult {
  const migrations = options.migrations ?? MIGRATIONS;
  const to = latestVersion(migrations);
  const from = readSchemaVersion(conn);
  if (from > to) {
    throw new SchemaVersionError(
      `the relay database is at schema version ${from}, newer than version ${to} of this relay`,
    );
  }
  if (from === to) return { from, to };
  // `VACUUM INTO` cannot run inside a transaction, so the copy comes first.
  // An empty database holds nothing to keep.
  const backupPath = from === 0 ? undefined : backup(conn, options.backupDir, from, to);
  runInTransaction(conn, "immediate", () => {
    // Another process may have migrated between the read above and this lock.
    const current = readSchemaVersion(conn);
    if (current !== from) {
      throw new SchemaVersionError(
        `the relay database moved from schema version ${from} to ${current} during migration`,
      );
    }
    for (const migration of migrations) {
      if (migration.version > from) conn.exec(migration.sql);
    }
    conn.exec("DELETE FROM schema_version");
    conn.prepare("INSERT INTO schema_version (version) VALUES (?)").run(to);
  });
  return backupPath === undefined ? { from, to } : { from, to, backupPath };
}

function latestVersion(migrations: readonly Migration[]): number {
  if (migrations.length === 0) throw new Error("the relay has no migrations");
  migrations.forEach((migration, index) => {
    if (migration.version !== index + 1) {
      throw new Error(
        `relay migrations must be numbered 1, 2, 3, ... without gaps (version ${migration.version} at position ${index + 1})`,
      );
    }
  });
  return migrations.length;
}

/** 0 for an empty database. */
function readSchemaVersion(conn: SqliteConnection): number {
  const tables = conn
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND substr(name, 1, 7) <> 'sqlite_'")
    .all()
    .map((row) => String(row.name));
  if (!tables.includes("schema_version")) {
    if (tables.length > 0) {
      throw new SchemaVersionError("the database has tables but no schema_version; it is not a relay database");
    }
    return 0;
  }
  const rows = conn.prepare("SELECT version FROM schema_version").all();
  const version = rows.length === 1 ? rows[0]?.version : undefined;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
    throw new SchemaVersionError("the relay database schema_version table is malformed");
  }
  return version;
}

function backup(conn: SqliteConnection, dir: string, from: number, to: number): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const base = `pre-migrate-${from}-${to}`;
  let path = join(dir, `${base}.sqlite`);
  // A retried migration keeps the first copy: `VACUUM INTO` refuses an existing file.
  for (let attempt = 2; existsSync(path); attempt += 1) {
    path = join(dir, `${base}.${attempt}.sqlite`);
  }
  conn.prepare("VACUUM INTO ?").run(path);
  return path;
}
