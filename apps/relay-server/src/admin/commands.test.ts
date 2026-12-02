import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openRelayDb, type RelayDb } from "../db/relay-db.js";
import { hashSetupCode } from "../http/routes-auth.js";
import {
  ADMIN_COMMANDS,
  type AdminContext,
  type AdminSync,
  backupRelay,
  runAdminCommand,
} from "./commands.js";

/*
 * The admin commands of detailed design §2.10, exercised against a real database
 * with no service in front of them — exactly the path `pi-relay-admin` takes when
 * the relay is stopped. Every assertion is on rows, never on the operator's view.
 */

const CLOCK = Date.parse("2026-01-01T00:00:00.000Z");
const CODE_PATTERN = /^[0-9A-HJKMNP-TV-Z]{4}(?:-[0-9A-HJKMNP-TV-Z]{4}){7}$/;

interface Harness {
  readonly context: AdminContext;
  readonly sync: { [K in keyof AdminSync]: ReturnType<typeof vi.fn> };
  readonly db: RelayDb;
  readonly dir: string;
}

const opened: Harness[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const harness of opened.splice(0)) harness.db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const base = process.env.PI_SCRATCH_DIR;
  if (base === undefined || base === "") throw new Error("PI_SCRATCH_DIR is not set");
  return base;
}

function harness(): Harness {
  const dir = mkdtempSync(join(scratch(), "ra-"));
  dirs.push(dir);
  const { db } = openRelayDb({ path: join(dir, "relay.sqlite"), backupDir: join(dir, "backups") });
  const sync = { invalidateTrust: vi.fn(), closeLinks: vi.fn(), blockLinks: vi.fn() };
  const context: AdminContext = { db, now: () => CLOCK, dataDir: dir, sync };
  const made = { context, sync, db, dir };
  opened.push(made);
  return made;
}

/** An account with a device, a session, a chain, a mailbox and vault rows. */
function seedAccount(context: AdminContext, email = "user@example.com"): { accountId: string; deviceId: string } {
  const accountId = "acc-1";
  const deviceId = "dev-1";
  const connection = context.db.connection;
  connection
    .prepare("INSERT INTO accounts (id, email, password_hash, status, genesis_device_id, created_at) VALUES (?, ?, ?, 'active', ?, ?)")
    .run(accountId, email, "scrypt$1$2$3$salt$hash", deviceId, CLOCK);
  connection
    .prepare(
      `INSERT INTO devices (account_id, device_id, sign_pub, noise_pub, wrap_pub, label, platform, relay_state, created_at)
       VALUES (?, ?, 'sign', 'noise', 'wrap', 'laptop', 'desktop', 'active', ?)`,
    )
    .run(accountId, deviceId, CLOCK);
  connection
    .prepare(
      `INSERT INTO auth_sessions (id, account_id, device_id, family_id, refresh_hash, expires_at)
       VALUES ('sess-1', ?, ?, 'fam-1', 'refresh-1', ?)`,
    )
    .run(accountId, deviceId, CLOCK + 86_400_000);
  connection
    .prepare(
      `INSERT INTO ledger_entries (account_id, seq, entry_hash, kind, signer, body_json, relay_appended_at)
       VALUES (?, 0, 'hash-0', 'genesis', ?, '{}', ?)`,
    )
    .run(accountId, deviceId, CLOCK);
  connection
    .prepare("INSERT INTO ledger_acks (account_id, device_id, seq, head_hash, sig, received_at) VALUES (?, ?, 0, 'hash-0', 'sig', ?)")
    .run(accountId, deviceId, CLOCK);
  connection
    .prepare(
      `INSERT INTO pairings (pairing_id, account_id, creator_device_id, state, expires_at, created_at)
       VALUES ('pair-1', ?, ?, 'created', ?, ?)`,
    )
    .run(accountId, deviceId, CLOCK + 60_000, CLOCK);
  connection
    .prepare(
      `INSERT INTO vault_objects (account_id, vault_id, path, etag, size, body, updated_at)
       VALUES (?, 'vault-1', 'notes/a.txt', 'etag', 4, x'00', ?)`,
    )
    .run(accountId, CLOCK);
  connection
    .prepare(
      `INSERT INTO vault_keys (account_id, vault_id, recipient, wrapper_device_id, wrapped_json, updated_at)
       VALUES (?, 'vault-1', 'rec-1', ?, '{}', ?)`,
    )
    .run(accountId, deviceId, CLOCK);
  return { accountId, deviceId };
}

function count(db: RelayDb, table: string, accountId: string): number {
  const row = db.connection.prepare(`SELECT COUNT(*) AS total FROM ${table} WHERE account_id = ?`).get(accountId);
  return Number(row?.total ?? 0);
}

function column(db: RelayDb, sql: string, ...args: (string | number)[]): unknown {
  return db.connection.prepare(sql).get(...args)?.value;
}

/** The one setup code of an account, as the row it was stored as. */
function setupCodes(db: RelayDb, accountId: string): { purpose: string; code_hash: string }[] {
  return db.connection
    .prepare("SELECT purpose, code_hash FROM setup_codes WHERE account_id = ?")
    .all(accountId)
    .map((row) => ({ purpose: String(row.purpose), code_hash: String(row.code_hash) }));
}

describe("create-account", () => {
  it("creates an account with no password and one activation code, stored only as a digest", () => {
    const { context, db } = harness();
    const result = runAdminCommand(context, "create-account", ["Ops@Example.com "]);
    expect(result.ok).toBe(true);
    expect(result.lines[0]).toContain("ops@example.com");
    const code = result.lines[1] as string;
    expect(code).toMatch(CODE_PATTERN);

    const account = db.connection.prepare("SELECT id, email, password_hash, status, genesis_device_id FROM accounts").get();
    expect(account?.email).toBe("ops@example.com");
    expect(account?.password_hash).toBeNull();
    expect(account?.status).toBe("active");
    expect(account?.genesis_device_id).toBeNull();
    // The code is printed once and stored as `sha256(code)`, which is what the
    // login path hashes an incoming code to.
    expect(setupCodes(db, String(account?.id))).toEqual([{ purpose: "activate", code_hash: hashSetupCode(code) }]);
    expect(column(db, "SELECT kind AS value FROM audit_events WHERE kind = 'admin.create_account'")).toBe(
      "admin.create_account",
    );
  });

  it("refuses a second account with the same address and an address without @", () => {
    const { context, db } = harness();
    expect(runAdminCommand(context, "create-account", ["dup@example.com"]).ok).toBe(true);
    const again = runAdminCommand(context, "create-account", ["dup@example.com"]);
    expect(again.ok).toBe(false);
    expect(runAdminCommand(context, "create-account", ["not-an-address"]).ok).toBe(false);
    expect(column(db, "SELECT COUNT(*) AS value FROM accounts")).toBe(1);
  });
});

describe("issue-setup-code", () => {
  it("issues a reset code for an existing account and nothing for an unknown one", () => {
    const { context, db } = harness();
    const { accountId } = seedAccount(context);
    const result = runAdminCommand(context, "issue-setup-code", ["user@example.com"]);
    expect(result.ok).toBe(true);
    expect(setupCodes(db, accountId)).toEqual([{ purpose: "reset", code_hash: hashSetupCode(result.lines[1] as string) }]);

    const missing = runAdminCommand(context, "issue-setup-code", ["nobody@example.com"]);
    expect(missing.ok).toBe(false);
    expect(missing.lines[0]).toContain("nobody@example.com");
  });
});

describe("disable-account", () => {
  it("disables the account, ends its sessions and closes its links", () => {
    const { context, db, sync } = harness();
    const { accountId } = seedAccount(context);
    const result = runAdminCommand(context, "disable-account", ["user@example.com"]);
    expect(result.ok).toBe(true);
    expect(column(db, "SELECT status AS value FROM accounts WHERE id = ?", accountId)).toBe("disabled");
    expect(column(db, "SELECT COUNT(*) AS value FROM auth_sessions WHERE revoked_at IS NULL")).toBe(0);
    expect(sync.blockLinks).toHaveBeenCalledWith({ accountId }, "RELAY_ACCOUNT_DISABLED");
  });
});

describe("delete-account", () => {
  it("deletes the account and everything that hangs off it, and keeps the audit row", () => {
    const { context, db, sync } = harness();
    const { accountId } = seedAccount(context);
    const result = runAdminCommand(context, "delete-account", ["user@example.com"]);
    expect(result.ok).toBe(true);
    expect(column(db, "SELECT COUNT(*) AS value FROM accounts")).toBe(0);
    for (const table of ["devices", "auth_sessions", "ledger_entries", "ledger_acks", "pairings", "vault_objects", "vault_keys"]) {
      expect(count(db, table, accountId), table).toBe(0);
    }
    expect(column(db, "SELECT kind AS value FROM audit_events WHERE kind = 'admin.delete'")).toBe("admin.delete");
    expect(sync.invalidateTrust).toHaveBeenCalledWith(accountId);
    expect(sync.closeLinks).toHaveBeenCalledWith(accountId, "the account was deleted");
  });
});

describe("reset-trust", () => {
  it("clears the chain, mailboxes and vault, returns devices to pending, keeps sessions and issues a code", () => {
    const { context, db, sync } = harness();
    const { accountId, deviceId } = seedAccount(context);
    const result = runAdminCommand(context, "reset-trust", ["user@example.com"]);
    expect(result.ok).toBe(true);
    const code = result.lines[1] as string;
    expect(code).toMatch(CODE_PATTERN);

    for (const table of ["ledger_entries", "ledger_acks", "pairings", "vault_objects", "vault_keys"]) {
      expect(count(db, table, accountId), table).toBe(0);
    }
    expect(column(db, "SELECT relay_state AS value FROM devices WHERE device_id = ?", deviceId)).toBe("pending");
    // The device is not signed out: its session and its refresh token survive, so
    // it reconnects, finds an empty chain and enters `genesis_changed`.
    expect(column(db, "SELECT COUNT(*) AS value FROM auth_sessions WHERE revoked_at IS NULL")).toBe(1);
    expect(setupCodes(db, accountId)).toEqual([{ purpose: "activate", code_hash: hashSetupCode(code) }]);
    expect(column(db, "SELECT kind AS value FROM audit_events WHERE kind = 'admin.reset_trust'")).toBe(
      "admin.reset_trust",
    );
    expect(sync.invalidateTrust).toHaveBeenCalledWith(accountId);
    expect(sync.closeLinks).toHaveBeenCalledWith(accountId, "the account trust was reset");
  });
});

describe("block-device", () => {
  it("blocks the device and revokes its tokens without touching the chain", () => {
    const { context, db, sync } = harness();
    const { accountId, deviceId } = seedAccount(context);
    const result = runAdminCommand(context, "block-device", [deviceId]);
    expect(result.ok).toBe(true);
    expect(column(db, "SELECT relay_state AS value FROM devices WHERE device_id = ?", deviceId)).toBe("blocked");
    expect(column(db, "SELECT COUNT(*) AS value FROM auth_sessions WHERE revoked_at IS NULL")).toBe(0);
    expect(count(db, "ledger_entries", accountId)).toBe(1);
    expect(sync.blockLinks).toHaveBeenCalledWith({ accountId, deviceId }, "DEVICE_BLOCKED");
    expect(runAdminCommand(context, "block-device", ["no-such-device"]).ok).toBe(false);
  });
});

describe("backup", () => {
  it("writes a usable copy and keeps the newest seven", () => {
    const { context, db, dir } = harness();
    // Nine runs an hour apart: the two oldest copies are dropped.
    for (let index = 0; index < 9; index += 1) {
      backupRelay({ db, dataDir: dir, now: () => CLOCK + index * 3_600_000 });
    }
    const copies = readdirSync(join(dir, "backups")).filter((name) => name.endsWith(".sqlite"));
    expect(copies).toHaveLength(7);
    const newest = copies.sort().at(-1) as string;
    expect(statSync(join(dir, "backups", newest)).size).toBeGreaterThan(0);
  });

  it("writes the copy where the operator's data directory says", () => {
    const { context, dir } = harness();
    const result = runAdminCommand(context, "backup", []);
    expect(result.ok).toBe(true);
    expect(result.lines[0]).toContain(join(dir, "backups"));
  });
});

describe("usage", () => {
  it("rejects an unknown command and a missing argument", () => {
    const { context } = harness();
    const unknown = runAdminCommand(context, "drop-database", []);
    expect(unknown.ok).toBe(false);
    expect(unknown.lines.join("\n")).toContain(ADMIN_COMMANDS[0] as string);
    const missing = runAdminCommand(context, "reset-trust", []);
    expect(missing.ok).toBe(false);
    expect(missing.lines[0]).toContain("reset-trust <email>");
  });
});
