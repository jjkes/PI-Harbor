import { afterEach, describe, expect, it } from "vitest";
import { createTestDevice, login, openChain, registerAccount, startTestRelay, type TestRelay } from "../http/test-harness.js";
import { createRelayLogger, isSensitiveField, REDACTED, redact, type RelayLogger } from "./log.js";

/*
 * T-RS-16 (detailed design §2.10, §2.12): neither the audit trail nor the logs
 * carry a password, a token, a setup code, an address or a vault body. Both are
 * written by the relay itself, so the assertions run against what it produced
 * for a session that used all of them — not against a hand-built example.
 */

const relays: TestRelay[] = [];

afterEach(async () => {
  for (const relay of relays.splice(0)) await relay.close();
});

/** A logger that keeps every line, so a test can read what the relay wrote. */
function collect(): { logger: RelayLogger; lines: string[] } {
  const lines: string[] = [];
  return { lines, logger: createRelayLogger("debug", (line) => lines.push(line), () => Date.now()) };
}

describe("audit trail (T-RS-16)", () => {
  it("files every action without the value it carried", async () => {
    const capture = collect();
    const relay = await startTestRelay({ openSignup: true, log: capture.logger });
    relays.push(relay);
    const device = createTestDevice();
    const { tokens, credentials } = await registerAccount(relay, device);
    await openChain(relay, device, tokens);
    await login(relay, { email: credentials.email, password: "wrong-password-marker" }, createTestDevice());
    const vaultBody = "VAULT-BODY-MARKER";
    const put = await relay.request("/v1/vaults/vault-aaaaaaaaaaaaaaaa/objects/notes/a.txt", {
      method: "PUT",
      token: tokens.accessToken,
      rawBody: Buffer.from(vaultBody),
      contentType: "application/octet-stream",
      headers: { "if-none-match": "*" },
    });
    expect(put.status).toBe(201);

    const rows = (await relay.db.query("SELECT * FROM audit_events")).rows;
    const audit = JSON.stringify(rows);
    for (const kind of ["device.pending", "auth.login", "auth.login_failed", "ledger.append"]) {
      expect(audit).toContain(kind);
    }
    // The chain entry is filed as a seq and a kind, never as its body.
    expect(audit).toContain("seq 0, genesis");
    for (const secret of [
      credentials.password,
      "wrong-password-marker",
      tokens.accessToken,
      tokens.refreshToken,
      vaultBody,
      "127.0.0.1",
    ]) {
      expect(audit).not.toContain(secret);
    }

    // The log lines of the same session carry none of them either.
    const logged = capture.lines.join("");
    expect(logged).toContain('"event":"request"');
    for (const secret of [credentials.password, "wrong-password-marker", tokens.accessToken, tokens.refreshToken, vaultBody]) {
      expect(logged).not.toContain(secret);
    }
  });

  it("writes one request record per request, with no query value or body", async () => {
    const capture = collect();
    const relay = await startTestRelay({ openSignup: true, log: capture.logger });
    relays.push(relay);
    const device = createTestDevice();
    const { tokens } = await registerAccount(relay, device);
    const page = await relay.request("/v1/ledger?after=0", { token: tokens.accessToken });
    expect(page.status).toBe(200);

    const records = capture.lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    const ledger = records.find((record) => record.event === "request" && record.path === "/v1/ledger");
    expect(ledger).toEqual({
      time: expect.any(String),
      level: "info",
      event: "request",
      requestId: expect.any(String),
      method: "GET",
      path: "/v1/ledger",
      status: 200,
      durationMs: expect.any(Number),
    });
    // No header, no query value, no body: the record has no field for them.
    expect(JSON.stringify(records)).not.toContain("after=0");
    expect(JSON.stringify(records)).not.toContain(tokens.accessToken);
  });
});

describe("audit retention", () => {
  it("drops the rows past the window and keeps the rest (§2.2)", async () => {
    const relay = await startTestRelay({ openSignup: true, env: { RELAY_AUDIT_RETENTION_DAYS: "30" } });
    relays.push(relay);
    const at = Date.parse("2026-01-01T00:00:00.000Z");
    const day = 24 * 60 * 60 * 1000;
    const insert = (kind: string, createdAt: number) =>
      relay.db.query("INSERT INTO audit_events (kind, outcome, created_at) VALUES ($1, 'ok', $2)", [kind, createdAt]);
    await insert("test.old", at - 40 * day);
    await insert("test.stale", at - 31 * day);
    await insert("test.fresh", at - 29 * day);

    expect(await relay.server.sweepAudit()).toBe(2);
    const kinds = (await relay.db.query("SELECT kind FROM audit_events ORDER BY kind")).rows.map((row) => String(row.kind));
    expect(kinds).toEqual(["test.fresh"]);
  });
});

describe("log redaction", () => {
  it("replaces a sensitive field at any depth and keeps the rest", () => {
    expect(
      redact({
        event: "login",
        password: "hunter2",
        nested: { Authorization: "Bearer pra_abc", refreshedToken: "keep-me" },
        list: [{ setupCode: "XXXX-XXXX" }, "plain"],
      }),
    ).toEqual({
      event: "login",
      password: REDACTED,
      nested: { Authorization: REDACTED, refreshedToken: "keep-me" },
      list: [{ setupCode: REDACTED }, "plain"],
    });
    expect(isSensitiveField("Authorization")).toBe(true);
    expect(isSensitiveField("refreshedToken")).toBe(false);
  });

  it("emits one JSON line per record and obeys the level", () => {
    const lines: string[] = [];
    const logger = createRelayLogger("warn", (line) => lines.push(line), () => Date.parse("2026-01-01T00:00:00.000Z"));
    logger.info({ event: "ignored" });
    logger.warn({ event: "kept", accessToken: "pra_secret" });
    expect(lines).toHaveLength(1);
    const record = JSON.parse(lines[0] as string) as Record<string, unknown>;
    expect(record).toMatchObject({ event: "kept", level: "warn", time: "2026-01-01T00:00:00.000Z", accessToken: REDACTED });
    expect(lines[0]).not.toContain("pra_secret");
  });

  it("says nothing at the silent level", () => {
    const lines: string[] = [];
    const logger = createRelayLogger("silent", (line) => lines.push(line));
    logger.info({ event: "a" });
    logger.warn({ event: "b" });
    logger.error({ event: "c" });
    logger.request({ requestId: "r", method: "GET", path: "/", status: 200, durationMs: 1 });
    expect(lines).toEqual([]);
  });
});