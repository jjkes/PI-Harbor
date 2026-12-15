import { randomBytes } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createTestDevice,
  errorOf,
  login,
  openChain,
  registerAccount,
  startTestRelay,
  TEST_PASSWORD,
  type TestRelay,
  type TestResponse,
} from "../http/test-harness.js";
import { connect } from "../link/test-link.js";

/*
 * The self-hosted admin interface. It is the one surface that can disable an
 * account, so the tests care as much about who is refused as about what the
 * pages show: no secret means no surface at all, and a POST from another origin
 * must not act.
 */

const SECRET = "admin-secret-value-1234";

function basic(secret: string, username = "admin"): Record<string, string> {
  return { authorization: `Basic ${Buffer.from(`${username}:${secret}`).toString("base64")}` };
}

async function adminGet(
  relay: TestRelay,
  path: string,
  headers: Record<string, string> = basic(SECRET),
): Promise<TestResponse> {
  return relay.request(path, { headers });
}

interface FormOptions {
  method: string;
  rawBody: string;
  contentType: string;
  redirect: RequestRedirect;
  headers: Record<string, string>;
}

function formWithHeaders(fields: Record<string, string>, headers: Record<string, string>): FormOptions {
  return {
    method: "POST",
    rawBody: new URLSearchParams(fields).toString(),
    contentType: "application/x-www-form-urlencoded",
    redirect: "manual",
    headers,
  };
}

function form(fields: Record<string, string>, extra: Record<string, string> = {}): FormOptions {
  return formWithHeaders(fields, { ...basic(SECRET), ...extra });
}

function sessionCookie(response: TestResponse): string {
  const cookie = response.headers.get("set-cookie") ?? "";
  expect(cookie).toContain("pi_relay_admin=");
  return cookie.split(";", 1)[0] ?? "";
}

async function signIn(relay: TestRelay, username = "admin", adminPath = "/admin"): Promise<string> {
  const response = await relay.request(
    `${adminPath}/login`,
    formWithHeaders({ username, password: SECRET }, {}),
  );
  expect(response.status).toBe(303);
  expect(response.headers.get("location")).toBe(adminPath);
  return sessionCookie(response);
}

/** Follow the one-time handoff and read the displayed code; the URL carries only an opaque id. */
async function codeOf(
  relay: TestRelay,
  response: TestResponse,
  headers: Record<string, string> = basic(SECRET),
): Promise<string> {
  const location = response.headers.get("location") ?? "";
  const at = location.indexOf("?");
  expect(at).toBeGreaterThanOrEqual(0);
  const parameters = new URLSearchParams(location.slice(at));
  expect(parameters.get("code")).toBeNull();
  expect(parameters.get("issued")).not.toBeNull();
  const page = await adminGet(relay, location, headers);
  expect(page.status).toBe(200);
  const match = /<span class="code">([0-9A-HJKMNP-TV-Z-]+)<\/span>/.exec(page.text);
  if (match?.[1] === undefined) throw new Error("the issued code was not displayed");
  return match[1];
}

/** One column of one row, so an assertion names the column it reads. */
function scalar(relay: TestRelay, sql: string, ...args: (string | number)[]): unknown {
  return relay.db.connection.prepare(sql).get(...args)?.value;
}

describe("the admin interface", () => {
  it("does not exist when no secret is configured", async () => {
    const relay = await startTestRelay();
    try {
      const page = await adminGet(relay, "/admin");
      expect(page.status).toBe(404);
      expect(page.text).not.toContain("<form");
    } finally {
      await relay.close();
    }
  });

  it("shows the login form and refuses the wrong credentials", async () => {
    const relay = await startTestRelay({ adminSecret: SECRET, withDbPath: true, openSignup: true });
    try {
      const anonymous = await adminGet(relay, "/admin", {});
      expect(anonymous.status).toBe(401);
      expect(anonymous.headers.get("www-authenticate")).toBeNull();
      expect(anonymous.headers.get("cache-control")).toBe("no-store");
      expect(anonymous.text).toContain('action="/admin/login"');
      expect(anonymous.text).toContain('name="username"');
      expect(anonymous.text).toContain('type="password"');

      const wrong = await adminGet(relay, "/admin", basic("not-the-secret-0000"));
      expect(wrong.status).toBe(401);
      expect(wrong.headers.get("www-authenticate")).toContain('Basic realm="relay admin"');
      const wrongForm = await relay.request(
        "/admin/login",
        formWithHeaders({ username: "admin", password: "not-the-secret-0000" }, {}),
      );
      expect(wrongForm.status).toBe(401);
      expect(wrongForm.text).toContain("管理员账号或密码错误");

      const page = await adminGet(relay, "/admin");
      expect(page.status).toBe(200);
      expect(page.text).toContain("pi-relay.v1");
      expect(page.text).toContain("/admin/accounts");
    } finally {
      await relay.close();
    }
  });

  it("renders the console shell with active navigation and no client script", async () => {
    const relay = await startTestRelay({ adminSecret: SECRET });
    try {
      const login = await adminGet(relay, "/admin", {});
      expect(login.text).toContain('class="login-card"');
      expect(login.text).not.toContain('aria-label="管理导航"');
      expect(login.text).not.toContain("<script");

      const overview = await adminGet(relay, "/admin");
      expect(overview.text).toContain('class="topbar"');
      expect(overview.text).toContain(
        '<a class="nav-link" href="/admin" aria-current="page">概览</a>',
      );
      expect(overview.text).toContain("prefers-color-scheme: dark");
      expect(overview.text).not.toContain("<script");

      const accounts = await adminGet(relay, "/admin/accounts");
      expect(accounts.text).toContain(
        '<a class="nav-link" href="/admin/accounts" aria-current="page">账号</a>',
      );
    } finally {
      await relay.close();
    }
  });

  it("accepts loopback origin aliases only in development", async () => {
    const development = await startTestRelay({ adminSecret: SECRET });
    try {
      const alias = await development.request(
        "/admin/login",
        formWithHeaders({ username: "admin", password: SECRET }, { origin: "http://localhost:8787" }),
      );
      expect(alias.status).toBe(303);
      const wrongPort = await development.request(
        "/admin/login",
        formWithHeaders({ username: "admin", password: SECRET }, { origin: "http://localhost:9999" }),
      );
      expect(wrongPort.status).toBe(403);
      const nullOrigin = await development.request(
        "/admin/login",
        formWithHeaders({ username: "admin", password: SECRET }, { origin: "null", host: "localhost:8787" }),
      );
      expect(nullOrigin.status).toBe(303);
    } finally {
      await development.close();
    }

    const production = await startTestRelay({ adminSecret: SECRET, env: { RELAY_DEV: "0" } });
    try {
      const alias = await production.request(
        "/admin/login",
        formWithHeaders({ username: "admin", password: SECRET }, { origin: "http://localhost:8787" }),
      );
      expect(alias.status).toBe(403);
      const nullOrigin = await production.request(
        "/admin/login",
        formWithHeaders({ username: "admin", password: SECRET }, { origin: "null", host: "localhost:8787" }),
      );
      expect(nullOrigin.status).toBe(403);
      const configured = await production.request(
        "/admin/login",
        formWithHeaders({ username: "admin", password: SECRET }, { origin: "http://127.0.0.1:8787" }),
      );
      expect(configured.status).toBe(303);
    } finally {
      await production.close();
    }
  });

  it("signs in with the configured account, expires the session and logs out", async () => {
    const relay = await startTestRelay({
      adminSecret: SECRET,
      adminUsername: "operator",
      adminPath: "/ops",
      env: { RELAY_PUBLIC_URL: "https://relay.example.com" },
    });
    try {
      const loginPage = await adminGet(relay, "/ops/login", {});
      expect(loginPage.status).toBe(200);
      expect(loginPage.text).toContain('action="/ops/login"');
      expect(loginPage.text).toContain('value="operator"');

      const wrongUsername = await relay.request(
        "/ops/login",
        formWithHeaders({ username: "admin", password: SECRET }, {}),
      );
      expect(wrongUsername.status).toBe(401);
      expect(wrongUsername.headers.get("set-cookie")).toBeNull();
      const crossSite = await relay.request(
        "/ops/login",
        formWithHeaders({ username: "operator", password: SECRET }, { origin: "https://evil.example" }),
      );
      expect(crossSite.status).toBe(403);

      const connected = await relay.request(
        "/ops/login",
        formWithHeaders(
          { username: "operator", password: SECRET },
          // The configured public origin is authoritative even though this test
          // connects to an ephemeral 127.0.0.1 listener with a different Host.
          { origin: "https://relay.example.com" },
        ),
      );
      expect(connected.status).toBe(303);
      expect(connected.headers.get("location")).toBe("/ops");
      const setCookie = connected.headers.get("set-cookie") ?? "";
      expect(setCookie).toContain("Path=/ops");
      expect(setCookie).toContain("Max-Age=28800");
      expect(setCookie).toContain("HttpOnly");
      expect(setCookie).toContain("SameSite=Strict");
      expect(setCookie).toContain("Secure");
      expect(setCookie).not.toContain("Domain=");
      const cookie = sessionCookie(connected);
      const page = await adminGet(relay, "/ops", { cookie });
      expect(page.status).toBe(200);
      expect(page.text).toContain('action="/ops/logout"');

      relay.advance(8 * 60 * 60 * 1000 + 1);
      expect((await adminGet(relay, "/ops", { cookie })).status).toBe(401);
      const renewed = await signIn(relay, "operator", "/ops");
      const loggedOut = await relay.request("/ops/logout", formWithHeaders({}, { cookie: renewed }));
      expect(loggedOut.status).toBe(303);
      expect(loggedOut.headers.get("location")).toBe("/ops/login");
      expect(loggedOut.headers.get("set-cookie")).toContain("Max-Age=0");
      expect((await adminGet(relay, "/ops", { cookie: renewed })).status).toBe(401);

      // Basic remains compatible, but it now validates the same user name.
      expect((await adminGet(relay, "/ops", basic(SECRET))).status).toBe(401);
      expect((await adminGet(relay, "/ops", basic(SECRET, "operator"))).status).toBe(200);
    } finally {
      await relay.close();
    }
  });

  it("throttles failed form logins without locking out the correct credential", async () => {
    const relay = await startTestRelay({ adminSecret: SECRET });
    try {
      for (let attempt = 1; attempt <= 10; attempt += 1) {
        const response = await relay.request(
          "/admin/login",
          formWithHeaders({ username: "admin", password: "wrong-admin-password" }, {}),
        );
        expect(response.status).toBe(attempt < 10 ? 401 : 429);
        if (attempt === 10) expect(response.headers.get("retry-after")).toBe("300");
      }
      const connected = await relay.request(
        "/admin/login",
        formWithHeaders({ username: "admin", password: SECRET }, {}),
      );
      expect(connected.status).toBe(303);
    } finally {
      await relay.close();
    }
  });

  it("counts what the overview says it counts", async () => {
    const relay = await startTestRelay({ adminSecret: SECRET, openSignup: true });
    try {
      await registerAccount(relay, createTestDevice());
      const page = await adminGet(relay, "/admin");
      expect(page.status).toBe(200);
      // One account, one active device, no ledger entries yet.
      expect(page.text).toMatch(/账号[\s\S]{0,80}>1</);
    } finally {
      await relay.close();
    }
  });

  it("disabling an account stops its logins, and enabling restores them", async () => {
    const relay = await startTestRelay({ adminSecret: SECRET, openSignup: true });
    try {
      const device = createTestDevice();
      const { credentials, tokens } = await registerAccount(relay, device);
      const accountId = tokens.account.accountId;

      const disabled = await relay.request(`/admin/accounts/${accountId}/disable`, form({}));
      expect(disabled.status).toBe(303);

      const refused = await login(relay, credentials, device);
      expect(refused.status).toBe(403);
      expect(errorOf(refused).code).toBe("RELAY_ACCOUNT_DISABLED");

      const enabled = await relay.request(`/admin/accounts/${accountId}/enable`, form({}));
      expect(enabled.status).toBe(303);

      const allowed = await login(relay, credentials, device);
      expect(allowed.status).toBe(200);
    } finally {
      await relay.close();
    }
  });

  it("issues an activation code that the account can actually use", async () => {
    const relay = await startTestRelay({ adminSecret: SECRET, openSignup: true });
    try {
      const device = createTestDevice();
      const { credentials, tokens } = await registerAccount(relay, device);
      const accountId = tokens.account.accountId;

      // A fresh account with no password yet, then a code issued by the admin.
      relay.db.connection
        .prepare("UPDATE accounts SET password_hash = NULL WHERE id = ?")
        .run(accountId);
      const cookie = await signIn(relay);
      const issued = await relay.request(
        `/admin/accounts/${accountId}/issue-code`,
        formWithHeaders({ purpose: "activate" }, { cookie }),
      );
      expect(issued.status).toBe(303);
      const code = await codeOf(relay, issued, { cookie });
      expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(?:-[0-9A-HJKMNP-TV-Z]{4}){7}$/);

      const activated = await login(relay, credentials, createTestDevice(), {
        setupCode: code,
      });
      expect(activated.status).toBe(200);

      // The page never shows the code again, and never shows the hash.
      const page = await adminGet(relay, `/admin/accounts/${accountId}`);
      expect(page.status).toBe(200);
      expect(page.text).not.toContain(code ?? "unreachable");
      expect(page.text).not.toContain("password_hash");
    } finally {
      await relay.close();
    }
  });

  it("escapes what an account put in its own email", async () => {
    const relay = await startTestRelay({ adminSecret: SECRET, openSignup: true });
    try {
      const device = createTestDevice();
      const { tokens } = await registerAccount(relay, device, {
        email: `evil-${randomBytes(4).toString("hex")}@example.com`,
      });
      // The label is free text and reaches the page, so it carries the payload.
      relay.db.connection
        .prepare("UPDATE devices SET label = ? WHERE account_id = ? AND device_id = ?")
        .run(`<script>alert(1)</script>`, tokens.account.accountId, device.deviceId);
      const page = await adminGet(relay, `/admin/accounts/${tokens.account.accountId}`);
      expect(page.status).toBe(200);
      expect(page.text).not.toContain("<script>");
      expect(page.text).toContain("&lt;script&gt;");
    } finally {
      await relay.close();
    }
  });

  it("refuses a state change asked for by another origin", async () => {
    const relay = await startTestRelay({ adminSecret: SECRET, openSignup: true });
    try {
      const device = createTestDevice();
      const { tokens } = await registerAccount(relay, device);
      const accountId = tokens.account.accountId;

      const crossSite = await relay.request(
        `/admin/accounts/${accountId}/disable`,
        form({}, { origin: "https://evil.example" }),
      );
      expect(crossSite.status).toBe(403);

      const status = relay.db.connection
        .prepare("SELECT status FROM accounts WHERE id = ?")
        .get(accountId);
      expect(String(status?.status)).toBe("active");
    } finally {
      await relay.close();
    }
  });

  it("clears a pending device and refuses an active one", async () => {
    const relay = await startTestRelay({ adminSecret: SECRET, openSignup: true });
    try {
      const ownerDevice = createTestDevice();
      const owner = await registerAccount(relay, ownerDevice);
      const accountId = owner.tokens.account.accountId;

      // A second device that only ever logs in is recorded as pending.
      const pending = createTestDevice({ label: "Pending phone" });
      const pendingLogin = await login(relay, owner.credentials, pending);
      expect(pendingLogin.status).toBe(200);

      const cleared = await relay.request(
        `/admin/accounts/${accountId}/devices/${pending.deviceId}/clear`,
        form({}),
      );
      expect(cleared.status).toBe(303);
      const remaining = relay.db.connection
        .prepare("SELECT COUNT(*) AS n FROM devices WHERE account_id = ? AND device_id = ?")
        .get(accountId, pending.deviceId);
      expect(Number(remaining?.n)).toBe(0);

      // The relay turns a device `active` once the chain has its genesis entry;
      // that flow belongs to the ledger tests, so the state is set here.
      relay.db.connection
        .prepare("UPDATE devices SET relay_state = 'active' WHERE account_id = ? AND device_id = ?")
        .run(accountId, ownerDevice.deviceId);
      const ownerDeviceId = ownerDevice.deviceId;
      const refused = await relay.request(
        `/admin/accounts/${accountId}/devices/${ownerDeviceId}/clear`,
        form({}),
      );
      expect(refused.status).toBe(303);
      const stillThere = relay.db.connection
        .prepare("SELECT relay_state FROM devices WHERE account_id = ? AND device_id = ?")
        .get(accountId, ownerDeviceId);
      expect(String(stillThere?.relay_state)).toBe("active");
    } finally {
      await relay.close();
    }
  });

  it("creates an account, and the code it shows is what activates the first device", async () => {
    const relay = await startTestRelay({ adminSecret: SECRET });
    try {
      const email = `ops-${randomBytes(4).toString("hex")}@example.com`;
      const cookie = await signIn(relay);
      const created = await relay.request("/admin/accounts", formWithHeaders({ email }, { cookie }));
      expect(created.status).toBe(303);
      expect(created.headers.get("location")).toContain("/admin/accounts/");
      const code = await codeOf(relay, created, { cookie });
      expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(?:-[0-9A-HJKMNP-TV-Z]{4}){7}$/);
      // Revisiting the same URL, or forging a code query, cannot show it again.
      const location = created.headers.get("location") ?? "";
      const revisited = await adminGet(relay, location, { cookie });
      expect(revisited.status).toBe(200);
      expect(revisited.text).not.toContain(code);
      const forged = await adminGet(relay, `${location.slice(0, location.indexOf("?"))}?code=${code}`, { cookie });
      expect(forged.text).not.toContain(code);

      // A console-made account has no password, and the code is stored hashed.
      const account = relay.db.connection
        .prepare("SELECT id, password_hash FROM accounts WHERE email = ?")
        .get(email);
      expect(account?.password_hash).toBeNull();
      const stored = relay.db.connection
        .prepare("SELECT code_hash FROM setup_codes WHERE account_id = ?")
        .get(String(account?.id));
      expect(String(stored?.code_hash)).not.toContain(code ?? "unreachable");

      // Exactly what the operator hands over: the first login with it sets the password.
      const device = createTestDevice();
      const activated = await login(relay, { email, password: TEST_PASSWORD }, device, {
        setupCode: code ?? "",
      });
      expect(activated.status).toBe(200);
    } finally {
      await relay.close();
    }
  });

  it("resets the trust chain and closes the account's long connection", async () => {
    const relay = await startTestRelay({ adminSecret: SECRET, openSignup: true });
    try {
      const device = createTestDevice();
      const { tokens } = await registerAccount(relay, device);
      await openChain(relay, device, tokens);
      const accountId = tokens.account.accountId;
      // Fold the chain once, so the cache holds something the action must drop.
      expect(relay.trust.state(accountId)).not.toBeNull();
      const link = await connect(relay, device, tokens);

      const reset = await relay.request(`/admin/accounts/${accountId}/reset-trust`, form({}));
      expect(reset.status).toBe(303);
      // The fresh activation code is shown once, on the page the browser lands on.
      expect(await codeOf(relay, reset)).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-/);

      // The link ends the way `reset-trust` always ends it, not like a shutdown.
      const closed = await link.waitClosed();
      expect(closed.code).toBe(1001);
      expect(relay.trust.state(accountId)).toBeNull();
      expect(
        scalar(relay, "SELECT relay_state AS value FROM devices WHERE device_id = ?", device.deviceId),
      ).toBe("pending");
      expect(scalar(relay, "SELECT COUNT(*) AS value FROM ledger_entries WHERE account_id = ?", accountId)).toBe(0);
    } finally {
      await relay.close();
    }
  });

  it("blocks a device and closes that device's link on the policy path", async () => {
    const relay = await startTestRelay({ adminSecret: SECRET, openSignup: true });
    try {
      const device = createTestDevice();
      const { tokens } = await registerAccount(relay, device);
      await openChain(relay, device, tokens);
      const accountId = tokens.account.accountId;
      const link = await connect(relay, device, tokens);

      const blocked = await relay.request(
        `/admin/accounts/${accountId}/devices/${device.deviceId}/block`,
        form({}),
      );
      expect(blocked.status).toBe(303);

      const closed = await link.waitClosed();
      expect(closed.code).toBe(1008);
      expect(closed.reason).toBe("DEVICE_BLOCKED");
      expect(
        scalar(relay, "SELECT relay_state AS value FROM devices WHERE device_id = ?", device.deviceId),
      ).toBe("blocked");
      // Blocking revokes the device's sessions, so its access token is dead too.
      const after = await relay.request("/v1/devices", { token: tokens.accessToken });
      expect(after.status).toBe(401);
    } finally {
      await relay.close();
    }
  });

  it("deletes an account only after its address is typed back", async () => {
    const relay = await startTestRelay({ adminSecret: SECRET, openSignup: true });
    try {
      const device = createTestDevice();
      const { tokens, credentials } = await registerAccount(relay, device);
      await openChain(relay, device, tokens);
      const accountId = tokens.account.accountId;
      relay.db.connection
        .prepare(
          `INSERT INTO vault_objects (account_id, vault_id, path, etag, size, body, updated_at)
           VALUES (?, 'vault-1', 'a.txt', 'e', 1, x'00', ?)`,
        )
        .run(accountId, Date.parse("2026-01-01T00:00:00.000Z"));

      // The first POST only asks: the address has to be typed back.
      const asked = await relay.request(`/admin/accounts/${accountId}/delete`, form({}));
      expect(asked.status).toBe(200);
      expect(asked.text).toContain(credentials.email);
      expect(scalar(relay, "SELECT COUNT(*) AS value FROM accounts WHERE id = ?", accountId)).toBe(1);

      const wrong = await relay.request(
        `/admin/accounts/${accountId}/delete`,
        form({ confirm: "someone-else@example.com" }),
      );
      expect(wrong.status).toBe(200);
      expect(wrong.text).toContain("不一致");
      expect(scalar(relay, "SELECT COUNT(*) AS value FROM accounts WHERE id = ?", accountId)).toBe(1);

      const deleted = await relay.request(
        `/admin/accounts/${accountId}/delete`,
        form({ confirm: credentials.email }),
      );
      expect(deleted.status).toBe(303);
      expect(deleted.headers.get("location")).toContain("/admin/accounts?");
      expect(scalar(relay, "SELECT COUNT(*) AS value FROM accounts WHERE id = ?", accountId)).toBe(0);
      expect(scalar(relay, "SELECT COUNT(*) AS value FROM devices WHERE account_id = ?", accountId)).toBe(0);
      expect(scalar(relay, "SELECT COUNT(*) AS value FROM vault_objects WHERE account_id = ?", accountId)).toBe(0);
      // The deletion is still on the record after the account is gone.
      expect(scalar(relay, "SELECT COUNT(*) AS value FROM audit_events WHERE kind = 'admin.delete'")).toBe(1);
    } finally {
      await relay.close();
    }
  });

  it("writes an online backup where the CLI would", async () => {
    const relay = await startTestRelay({ adminSecret: SECRET, openSignup: true });
    try {
      await registerAccount(relay, createTestDevice());
      const backup = await relay.request("/admin/backup", form({}));
      expect(backup.status).toBe(303);
      expect(decodeURIComponent(backup.headers.get("location") ?? "")).toContain("已备份到");
      const copies = readdirSync(join(relay.dataDir, "backups")).filter((name) => name.endsWith(".sqlite"));
      expect(copies).toHaveLength(1);
      expect(statSync(join(relay.dataDir, "backups", copies[0] as string)).size).toBeGreaterThan(0);
    } finally {
      await relay.close();
    }
  });

  it("offers every action on the page it belongs to", async () => {
    const relay = await startTestRelay({ adminSecret: SECRET, openSignup: true });
    try {
      const device = createTestDevice();
      const { tokens } = await registerAccount(relay, device);
      await openChain(relay, device, tokens);
      const accountId = tokens.account.accountId;

      const overview = await adminGet(relay, "/admin");
      expect(overview.text).toContain('action="/admin/backup"');

      // The list page carries the form that makes an account; `create-account` has
      // no other way in without a shell on the host.
      const accounts = await adminGet(relay, "/admin/accounts");
      expect(accounts.text).toContain("<h2>新建账号</h2>");
      expect(accounts.text).toContain('name="email"');

      // The detail page carries the chain reset, the delete confirmation and —
      // for a device the chain admits — the one-way block.
      const account = await adminGet(relay, `/admin/accounts/${accountId}`);
      expect(account.text).toContain("手动生成激活码");
      expect(account.text).toContain(`/admin/accounts/${accountId}/issue-code`);
      expect(account.text).toContain(`/admin/accounts/${accountId}/reset-trust`);
      expect(account.text).toContain(`/admin/accounts/${accountId}/delete`);
      expect(account.text).toContain(`/admin/accounts/${accountId}/devices/${device.deviceId}/block`);
    } finally {
      await relay.close();
    }
  });
});
