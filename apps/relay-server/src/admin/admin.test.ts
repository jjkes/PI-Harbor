import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  createTestDevice,
  errorOf,
  login,
  registerAccount,
  startTestRelay,
  type TestRelay,
  type TestResponse,
} from "../http/test-harness.js";

/*
 * The self-hosted admin interface. It is the one surface that can disable an
 * account, so the tests care as much about who is refused as about what the
 * pages show: no secret means no surface at all, and a POST from another origin
 * must not act.
 */

const SECRET = "admin-secret-value-1234";

function basic(secret: string): Record<string, string> {
  return { authorization: `Basic ${Buffer.from(`admin:${secret}`).toString("base64")}` };
}

async function adminGet(
  relay: TestRelay,
  path: string,
  headers: Record<string, string> = basic(SECRET),
): Promise<TestResponse> {
  return relay.request(path, { headers });
}

function form(fields: Record<string, string>, extra: Record<string, string> = {}): {
  method: string;
  rawBody: string;
  contentType: string;
  redirect: RequestRedirect;
  headers: Record<string, string>;
} {
  return {
    method: "POST",
    rawBody: new URLSearchParams(fields).toString(),
    contentType: "application/x-www-form-urlencoded",
    redirect: "manual",
    headers: { ...basic(SECRET), ...extra },
  };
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

  it("asks for credentials and refuses the wrong ones", async () => {
    const relay = await startTestRelay({ adminSecret: SECRET, withDbPath: true, openSignup: true });
    try {
      const anonymous = await adminGet(relay, "/admin", {});
      expect(anonymous.status).toBe(401);
      expect(anonymous.headers.get("www-authenticate")).toContain('Basic realm="relay admin"');
      expect(anonymous.headers.get("cache-control")).toBe("no-store");

      const wrong = await adminGet(relay, "/admin", basic("not-the-secret-0000"));
      expect(wrong.status).toBe(401);

      const page = await adminGet(relay, "/admin");
      expect(page.status).toBe(200);
      expect(page.text).toContain("pi-relay.v1");
      expect(page.text).toContain("/admin/accounts");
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
      const issued = await relay.request(
        `/admin/accounts/${accountId}/issue-code`,
        form({ purpose: "activate" }),
      );
      expect(issued.status).toBe(303);
      const location = issued.headers.get("location") ?? "";
      const code = new URLSearchParams(location.slice(location.indexOf("?"))).get("code");
      expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(?:-[0-9A-HJKMNP-TV-Z]{4}){7}$/);

      const activated = await login(relay, credentials, createTestDevice(), {
        setupCode: code ?? "",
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
});
