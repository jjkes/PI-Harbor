import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RelayDb } from "../db/relay-db.js";
import { openTestDb, type TestDatabase } from "../db/test-support.js";
import { hashSetupCode } from "../http/routes-auth.js";
import { ADMIN_COMMANDS, type AdminContext, type AdminSync, runAdminCommand } from "./commands.js";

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

const opened: { database: TestDatabase; dir: string }[] = [];

afterEach(async () => {
  for (const harness of opened.splice(0)) {
    await harness.database.cleanup();
    rmSync(harness.dir, { recursive: true, force: true });
  }
});

function scratch(): string {
  const base = process.env.PI_SCRATCH_DIR;
  if (base === undefined || base === "") throw new Error("PI_SCRATCH_DIR is not set");
  return base;
}

async function harness(): Promise<Harness> {
  const dir = mkdtempSync(join(scratch(), "ra-"));
  const database = await openTestDb();
  opened.push({ database, dir });
  const sync = { invalidateTrust: vi.fn(), closeLinks: vi.fn(), blockLinks: vi.fn() };
  const context: AdminContext = { db: database.db, now: () => CLOCK, dataDir: dir, sync };
  return { context, sync, db: database.db, dir };
}

/** An account with a device, a session, a chain, a mailbox and vault rows. */
async function seedAccount(context: AdminContext, email = "user@example.com"): Promise<{ accountId: string; deviceId: string }> {
  const accountId = "acc-1";
  const deviceId = "dev-1";
  const db = context.db;
  await db.query(
    "INSERT INTO accounts (id, email, password_hash, status, genesis_device_id, created_at) VALUES ($1, $2, $3, 'active', $4, $5)",
    [accountId, email, "scrypt$1$2$3$salt$hash", deviceId, CLOCK],
  );
  await db.query(
    `INSERT INTO devices (account_id, device_id, sign_pub, noise_pub, wrap_pub, label, platform, relay_state, created_at)
     VALUES ($1, $2, 'sign', 'noise', 'wrap', 'laptop', 'desktop', 'active', $3)`,
    [accountId, deviceId, CLOCK],
  );
  await db.query(
    `INSERT INTO auth_sessions (id, account_id, device_id, family_id, refresh_hash, expires_at)
     VALUES ('sess-1', $1, $2, 'fam-1', 'refresh-1', $3)`,
    [accountId, deviceId, CLOCK + 86_400_000],
  );
  await db.query(
    `INSERT INTO ledger_entries (account_id, seq, entry_hash, kind, signer, body_json, relay_appended_at)
     VALUES ($1, 0, 'hash-0', 'genesis', $2, '{}', $3)`,
    [accountId, deviceId, CLOCK],
  );
  await db.query(
    "INSERT INTO ledger_acks (account_id, device_id, seq, head_hash, sig, received_at) VALUES ($1, $2, 0, 'hash-0', 'sig', $3)",
    [accountId, deviceId, CLOCK],
  );
  await db.query(
    `INSERT INTO pairings (pairing_id, account_id, creator_device_id, state, expires_at, created_at)
     VALUES ('pair-1', $1, $2, 'created', $3, $4)`,
    [accountId, deviceId, CLOCK + 60_000, CLOCK],
  );
  await db.query(
    `INSERT INTO vault_objects (account_id, vault_id, path, etag, size, body, updated_at)
     VALUES ($1, 'vault-1', 'notes/a.txt', 'etag', 4, $2, $3)`,
    [accountId, Buffer.from([0]), CLOCK],
  );
  await db.query(
    `INSERT INTO vault_keys (account_id, vault_id, recipient, wrapper_device_id, wrapped_json, updated_at)
     VALUES ($1, 'vault-1', 'rec-1', $2, '{}', $3)`,
    [accountId, deviceId, CLOCK],
  );
  return { accountId, deviceId };
}

async function count(db: RelayDb, table: string, accountId: string): Promise<number> {
  const row = (await db.query(`SELECT COUNT(*) AS total FROM ${table} WHERE account_id = $1`, [accountId])).rows[0];
  return Number(row?.total ?? 0);
}

async function value(db: RelayDb, sql: string, params: readonly unknown[] = []): Promise<unknown> {
  return (await db.query(sql, params)).rows[0]?.value;
}

/** The setup codes of an account, as the rows they were stored as. */
async function setupCodes(db: RelayDb, accountId: string): Promise<{ purpose: string; code_hash: string }[]> {
  return (
    await db.query("SELECT purpose, code_hash FROM setup_codes WHERE account_id = $1", [accountId])
  ).rows.map((row) => ({ purpose: String(row.purpose), code_hash: String(row.code_hash) }));
}

describe("create-account", () => {
  it("creates an account with no password and one activation code, stored only as a digest", async () => {
    const { context, db } = await harness();
    const result = await runAdminCommand(context, "create-account", ["Ops@Example.com "]);
    expect(result.ok).toBe(true);
    expect(result.lines[0]).toContain("ops@example.com");
    const code = result.lines[1] as string;
    expect(code).toMatch(CODE_PATTERN);

    const account = (await db.query("SELECT id, email, password_hash, status, genesis_device_id FROM accounts")).rows[0];
    expect(account?.email).toBe("ops@example.com");
    expect(account?.password_hash).toBeNull();
    expect(account?.status).toBe("active");
    expect(account?.genesis_device_id).toBeNull();
    // The code is printed once and stored as `sha256(code)`, which is what the
    // login path hashes an incoming code to.
    expect(await setupCodes(db, String(account?.id))).toEqual([{ purpose: "activate", code_hash: hashSetupCode(code) }]);
    expect(await value(db, "SELECT kind AS value FROM audit_events WHERE kind = 'admin.create_account'")).toBe(
      "admin.create_account",
    );
  });

  it("refuses a second account with the same address and an address without @", async () => {
    const { context, db } = await harness();
    expect((await runAdminCommand(context, "create-account", ["dup@example.com"])).ok).toBe(true);
    const again = await runAdminCommand(context, "create-account", ["dup@example.com"]);
    expect(again.ok).toBe(false);
    expect((await runAdminCommand(context, "create-account", ["not-an-address"])).ok).toBe(false);
    expect(await value(db, "SELECT COUNT(*) AS value FROM accounts")).toBe("1");
  });
});

describe("issue-setup-code", () => {
  it("issues a reset code for an existing account and nothing for an unknown one", async () => {
    const { context, db } = await harness();
    const { accountId } = await seedAccount(context);
    const result = await runAdminCommand(context, "issue-setup-code", ["user@example.com"]);
    expect(result.ok).toBe(true);
    expect(await setupCodes(db, accountId)).toEqual([
      { purpose: "reset", code_hash: hashSetupCode(result.lines[1] as string) },
    ]);

    const missing = await runAdminCommand(context, "issue-setup-code", ["nobody@example.com"]);
    expect(missing.ok).toBe(false);
    expect(missing.lines[0]).toContain("nobody@example.com");
  });
});

describe("disable-account", () => {
  it("disables the account, ends its sessions and closes its links", async () => {
    const { context, db, sync } = await harness();
    const { accountId } = await seedAccount(context);
    const result = await runAdminCommand(context, "disable-account", ["user@example.com"]);
    expect(result.ok).toBe(true);
    expect(await value(db, "SELECT status AS value FROM accounts WHERE id = $1", [accountId])).toBe("disabled");
    expect(await value(db, "SELECT COUNT(*) AS value FROM auth_sessions WHERE revoked_at IS NULL")).toBe("0");
    expect(sync.blockLinks).toHaveBeenCalledWith({ accountId }, "RELAY_ACCOUNT_DISABLED");
  });
});

describe("delete-account", () => {
  it("deletes the account and everything that hangs off it, and keeps the audit row", async () => {
    const { context, db, sync } = await harness();
    const { accountId } = await seedAccount(context);
    const result = await runAdminCommand(context, "delete-account", ["user@example.com"]);
    expect(result.ok).toBe(true);
    expect(await value(db, "SELECT COUNT(*) AS value FROM accounts")).toBe("0");
    for (const table of ["devices", "auth_sessions", "ledger_entries", "ledger_acks", "pairings", "vault_objects", "vault_keys"]) {
      expect(await count(db, table, accountId), table).toBe(0);
    }
    expect(await value(db, "SELECT kind AS value FROM audit_events WHERE kind = 'admin.delete'")).toBe("admin.delete");
    expect(sync.invalidateTrust).toHaveBeenCalledWith(accountId);
    expect(sync.closeLinks).toHaveBeenCalledWith(accountId, "the account was deleted");
  });
});

describe("reset-trust", () => {
  it("clears the chain, mailboxes and vault, returns devices to pending, keeps sessions and issues a code", async () => {
    const { context, db, sync } = await harness();
    const { accountId, deviceId } = await seedAccount(context);
    const result = await runAdminCommand(context, "reset-trust", ["user@example.com"]);
    expect(result.ok).toBe(true);
    const code = result.lines[1] as string;
    expect(code).toMatch(CODE_PATTERN);

    for (const table of ["ledger_entries", "ledger_acks", "pairings", "vault_objects", "vault_keys"]) {
      expect(await count(db, table, accountId), table).toBe(0);
    }
    expect(await value(db, "SELECT relay_state AS value FROM devices WHERE device_id = $1", [deviceId])).toBe("pending");
    // The device is not signed out: its session and its refresh token survive, so
    // it reconnects, finds an empty chain and enters `genesis_changed`.
    expect(await value(db, "SELECT COUNT(*) AS value FROM auth_sessions WHERE revoked_at IS NULL")).toBe("1");
    expect(await setupCodes(db, accountId)).toEqual([{ purpose: "activate", code_hash: hashSetupCode(code) }]);
    expect(await value(db, "SELECT kind AS value FROM audit_events WHERE kind = 'admin.reset_trust'")).toBe(
      "admin.reset_trust",
    );
    expect(sync.invalidateTrust).toHaveBeenCalledWith(accountId);
    expect(sync.closeLinks).toHaveBeenCalledWith(accountId, "the account trust was reset");
  });
});

describe("block-device", () => {
  it("blocks the device and revokes its tokens without touching the chain", async () => {
    const { context, db, sync } = await harness();
    const { accountId, deviceId } = await seedAccount(context);
    const result = await runAdminCommand(context, "block-device", [deviceId]);
    expect(result.ok).toBe(true);
    expect(await value(db, "SELECT relay_state AS value FROM devices WHERE device_id = $1", [deviceId])).toBe("blocked");
    expect(await value(db, "SELECT COUNT(*) AS value FROM auth_sessions WHERE revoked_at IS NULL")).toBe("0");
    expect(await count(db, "ledger_entries", accountId)).toBe(1);
    expect(sync.blockLinks).toHaveBeenCalledWith({ accountId, deviceId }, "DEVICE_BLOCKED");
    expect((await runAdminCommand(context, "block-device", ["no-such-device"])).ok).toBe(false);
  });
});

describe("usage", () => {
  it("rejects an unknown command and a missing argument", async () => {
    const { context } = await harness();
    const unknown = await runAdminCommand(context, "drop-database", []);
    expect(unknown.ok).toBe(false);
    expect(unknown.lines.join("\n")).toContain(ADMIN_COMMANDS[0] as string);
    const missing = await runAdminCommand(context, "reset-trust", []);
    expect(missing.ok).toBe(false);
    expect(missing.lines[0]).toContain("reset-trust <email>");
    // PostgreSQL backups belong to the operator's tooling, not the relay CLI.
    expect((await runAdminCommand(context, "backup", [])).ok).toBe(false);
  });
});
