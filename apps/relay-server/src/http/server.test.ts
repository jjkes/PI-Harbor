import { HealthResponseSchema, InfoResponseSchema, RelayErrorBodySchema } from "@pi-harbor/shared/relay";
import * as Value from "typebox/value";
import { afterEach, describe, expect, it } from "vitest";
import { errorOf, parse, startTestRelay, type TestRelay } from "./test-harness.js";

const relays: TestRelay[] = [];

afterEach(async () => {
  for (const relay of relays.splice(0)) await relay.close();
});

async function start(options: { openSignup?: boolean } = {}): Promise<TestRelay> {
  const relay = await startTestRelay(options);
  relays.push(relay);
  return relay;
}

describe("relay HTTP transport", () => {
  it("serves /v1/info with the protocol, origin and signup flag", async () => {
    const relay = await start();
    const response = await relay.request("/v1/info");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
    const body = parse<unknown>(response);
    expect(Value.Check(InfoResponseSchema, body)).toBe(true);
    expect(body).toEqual({ protocol: "pi-relay.v1", origin: relay.origin, openSignup: false });
  });

  it("serves /v1/health from the database", async () => {
    const relay = await start();
    const response = await relay.request("/v1/health");
    expect(response.status).toBe(200);
    const body = parse<unknown>(response);
    expect(Value.Check(HealthResponseSchema, body)).toBe(true);
  });

  it("answers an unreadable database with 503", async () => {
    const relay = await start();
    // A closed handle is what an unreadable database looks like to the route.
    relay.db.close();
    const response = await relay.request("/v1/health");
    expect(response.status).toBe(503);
    expect(errorOf(response).code).toBe("RELAY_INTERNAL");
  });

  it("answers an unknown route and an unknown method with 404 RELAY_NOT_FOUND", async () => {
    const relay = await start();
    const unknownPath = await relay.request("/v1/nothing-here");
    expect(unknownPath.status).toBe(404);
    expect(errorOf(unknownPath).code).toBe("RELAY_NOT_FOUND");
    expect(Value.Check(RelayErrorBodySchema, errorOf(unknownPath))).toBe(true);

    const unknownMethod = await relay.request("/v1/info", { method: "DELETE" });
    expect(unknownMethod.status).toBe(404);
    expect(errorOf(unknownMethod).code).toBe("RELAY_NOT_FOUND");
  });

  it("refuses a body that is not JSON", async () => {
    const relay = await start();
    const response = await fetch(`${relay.url}/v1/auth/challenge`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });
    expect(response.status).toBe(400);
    expect(((await response.json()) as { code: string }).code).toBe("RELAY_BAD_REQUEST");
  });

  it("refuses a body over 64 KiB with 413", async () => {
    const relay = await start();
    const response = await fetch(`${relay.url}/v1/auth/challenge`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ padding: "x".repeat(70 * 1024) }),
    });
    expect(response.status).toBe(413);
    expect(((await response.json()) as { code: string }).code).toBe("RELAY_BAD_REQUEST");
  });

  it("requires a bearer token for an authenticated route", async () => {
    const relay = await start();
    const missing = await relay.request("/v1/devices");
    expect(missing.status).toBe(401);
    expect(errorOf(missing).code).toBe("RELAY_AUTH_REQUIRED");

    const malformed = await relay.request("/v1/devices", { headers: { authorization: "Basic abc" } });
    expect(malformed.status).toBe(401);
  });

  it("hides an unexpected failure behind RELAY_INTERNAL and the request id", async () => {
    const relay = await start();
    await relay.db.query("DROP TABLE devices CASCADE");
    const response = await relay.request("/v1/devices", { token: "pra_not-a-real-token" });
    expect(response.status).toBe(500);
    const body = errorOf(response);
    expect(body.code).toBe("RELAY_INTERNAL");
    expect(body.requestId).toBe(response.headers.get("x-request-id"));
    expect(body.message).not.toMatch(/postgres|devices|table/i);
  });
});
