import { mkdtempSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openRelayDb } from "../db/relay-db.js";
import {
  createTestDevice,
  login,
  openChain,
  parse,
  registerAccount,
  startTestRelay,
  TEST_PASSWORD,
  type TestRelay,
  type TokenResponse,
} from "../http/test-harness.js";
import { connect } from "../link/test-link.js";
import { runAdminCli } from "./cli.js";
import { ADMIN_SOCKET_FILE } from "./commands.js";
import { ADMIN_SOCKET_MODE } from "./socket.js";

/*
 * T-RS-17 (detailed design §2.10, §2.12): `reset-trust` run through the admin
 * socket of a live relay clears the folded trust cache, closes the account's long
 * connections and returns every device to `pending`; with no relay running the
 * same CLI opens the database itself.
 */

const AT = Date.parse("2026-01-01T00:00:00.000Z");
const relays: TestRelay[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const relay of relays.splice(0)) await relay.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const base = process.env.PI_SCRATCH_DIR;
  if (base === undefined || base === "") throw new Error("PI_SCRATCH_DIR is not set");
  return base;
}

async function relayWithChain(): Promise<{
  relay: TestRelay;
  device: ReturnType<typeof createTestDevice>;
  accountId: string;
  tokens: TokenResponse;
  email: string;
}> {
  const relay = await startTestRelay({ openSignup: true });
  relays.push(relay);
  const device = createTestDevice();
  const { tokens, credentials } = await registerAccount(relay, device);
  await openChain(relay, device, tokens);
  return { relay, device, accountId: tokens.account.accountId, tokens, email: credentials.email };
}

function scalar(relay: TestRelay, sql: string, ...args: (string | number)[]): unknown {
  return relay.db.connection.prepare(sql).get(...args)?.value;
}

describe("admin socket", () => {
  it("is owner-only and answers for a running relay", async () => {
    const { relay } = await relayWithChain();
    const path = join(relay.dataDir, ADMIN_SOCKET_FILE);
    expect(statSync(path).mode & 0o777).toBe(ADMIN_SOCKET_MODE);
  });

  it("reset-trust clears the trust cache, closes links and returns devices to pending (T-RS-17)", async () => {
    const { relay, device, accountId, tokens, email } = await relayWithChain();
    relay.db.connection
      .prepare(
        `INSERT INTO vault_objects (account_id, vault_id, path, etag, size, body, updated_at)
         VALUES (?, 'vault-1', 'a.txt', 'e', 1, x'00', ?)`,
      )
      .run(accountId, AT);
    // Fold the chain once, so the cache really holds something the command must drop.
    expect(relay.trust.state(accountId)).not.toBeNull();
    const link = await connect(relay, device, tokens);

    const result = await runAdminCli({ dataDir: relay.dataDir, command: "reset-trust", args: [email] });
    expect(result.ok).toBe(true);
    // The fresh activation code is printed once, in the display form.
    expect(result.lines[1]).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(?:-[0-9A-HJKMNP-TV-Z]{4}){7}$/);

    // The link closes with 1001 — the relay is not shutting down, the trust is gone.
    const closed = await link.waitClosed();
    expect(closed.code).toBe(1001);

    // The cache no longer holds the old chain: reading it now folds an empty one.
    expect(relay.trust.state(accountId)).toBeNull();
    expect(scalar(relay, "SELECT relay_state AS value FROM devices WHERE device_id = ?", device.deviceId)).toBe("pending");
    expect(scalar(relay, "SELECT COUNT(*) AS value FROM ledger_entries WHERE account_id = ?", accountId)).toBe(0);
    expect(scalar(relay, "SELECT COUNT(*) AS value FROM vault_objects WHERE account_id = ?", accountId)).toBe(0);
    // Tokens and sessions stay: the device is not signed out, it finds a new chain.
    expect(scalar(relay, "SELECT COUNT(*) AS value FROM auth_sessions WHERE revoked_at IS NULL")).toBe(1);
    const page = await relay.request("/v1/ledger", { token: tokens.accessToken });
    expect(page.status).toBe(200);
    expect(parse<{ records: unknown[] }>(page).records).toHaveLength(0);
    // And the operator's action is on the record.
    expect(scalar(relay, "SELECT kind AS value FROM audit_events WHERE kind = 'admin.reset_trust'")).toBe(
      "admin.reset_trust",
    );
  });

  it("block-device closes that device's link on the policy path", async () => {
    const { relay, device, tokens } = await relayWithChain();
    const link = await connect(relay, device, tokens);
    const result = await runAdminCli({ dataDir: relay.dataDir, command: "block-device", args: [device.deviceId] });
    expect(result.ok).toBe(true);
    const closed = await link.waitClosed();
    expect(closed.code).toBe(1008);
    expect(closed.reason).toBe("DEVICE_BLOCKED");
    expect(scalar(relay, "SELECT relay_state AS value FROM devices WHERE device_id = ?", device.deviceId)).toBe("blocked");
  });
});

describe("pi-relay-admin with no relay running", () => {
  it("opens the database itself with an exclusive transaction (T-RS-17)", async () => {
    const dir = mkdtempSync(join(scratch(), "rc-"));
    dirs.push(dir);
    const path = join(dir, "relay.sqlite");
    // A migrated database with no service in front of it: no admin socket exists.
    openRelayDb({ path, backupDir: join(dir, "backups") }).db.close();

    const created = await runAdminCli({ dataDir: dir, command: "create-account", args: ["ops@example.com"] });
    expect(created.ok).toBe(true);
    expect(created.lines[1]).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-/);

    const reopened = openRelayDb({ path, backupDir: join(dir, "backups") });
    try {
      const account = reopened.db.connection.prepare("SELECT id, email FROM accounts").get();
      expect(account?.email).toBe("ops@example.com");
      expect(
        reopened.db.connection.prepare("SELECT COUNT(*) AS total FROM setup_codes WHERE account_id = ?").get(String(account?.id))
          ?.total,
      ).toBe(1);
    } finally {
      reopened.db.close();
    }

    // A command that names nothing real changes nothing and says so.
    const missing = await runAdminCli({ dataDir: dir, command: "reset-trust", args: ["nobody@example.com"] });
    expect(missing.ok).toBe(false);
    expect(missing.lines[0]).toContain("nobody@example.com");
  });
});

describe("create-account activation", () => {
  it("makes the first device that logs in with the code the account's genesis device", async () => {
    const relay = await startTestRelay({ openSignup: false });
    relays.push(relay);
    const created = await runAdminCli({ dataDir: relay.dataDir, command: "create-account", args: ["ops@example.com"] });
    expect(created.ok).toBe(true);
    const device = createTestDevice();
    const response = await login(
      relay,
      { email: "ops@example.com", password: TEST_PASSWORD },
      device,
      // The operator's one-time code, exactly as it was printed.
      { setupCode: created.lines[1] as string },
    );
    expect(response.status).toBe(200);
    const tokens = parse<TokenResponse>(response);
    // Activated, but the chain is still empty: the client's setup is what remains.
    expect(tokens.account.setupPending).toBe(true);
    // The activation login named this device as the one that may open the chain.
    expect(scalar(relay, "SELECT genesis_device_id AS value FROM accounts WHERE id = ?", tokens.account.accountId)).toBe(
      device.deviceId,
    );
    await openChain(relay, device, tokens);
    // Opening the chain uses that one permission up and activates the device.
    expect(scalar(relay, "SELECT genesis_device_id AS value FROM accounts WHERE id = ?", tokens.account.accountId)).toBeNull();
    expect(scalar(relay, "SELECT relay_state AS value FROM devices WHERE device_id = ?", device.deviceId)).toBe("active");
  });
});
