import { InfoResponseSchema } from "@pi-harbor/shared/relay";
import { describe, expect, it } from "vitest";
import { empty, json } from "../../test/account-harness.js";
import { isRelayError, RelayError } from "./errors.js";
import { RelayTransport } from "./transport.js";

const ORIGIN = "https://relay.test";

async function failureOf(promise: Promise<unknown>): Promise<RelayError> {
  try {
    await promise;
  } catch (error) {
    if (isRelayError(error)) return error;
    throw error;
  }
  throw new Error("expected the request to fail");
}

describe("RelayTransport", () => {
  it("rejects a response that does not match the shared schema", async () => {
    const transport = new RelayTransport({
      relayOrigin: ORIGIN,
      fetch: async () => json(200, { protocol: "pi-relay.v2", origin: ORIGIN, openSignup: false }),
    });
    const error = await failureOf(transport.json({ method: "GET", path: "/v1/info", response: InfoResponseSchema }));
    expect(error.code).toBe("RELAY_BAD_REQUEST");
    expect(error.marker).toBe("invalid_response");
    expect(error.httpStatus).toBe(200);
  });

  it("rejects a success body that is not JSON", async () => {
    const transport = new RelayTransport({
      relayOrigin: ORIGIN,
      fetch: async () => new Response("not json", { status: 200, headers: { "content-type": "text/plain" } }),
    });
    const error = await failureOf(transport.json({ method: "GET", path: "/v1/info", response: InfoResponseSchema }));
    expect(error.marker).toBe("invalid_response");
  });

  it("passes the relay's error body through untouched", async () => {
    const transport = new RelayTransport({
      relayOrigin: ORIGIN,
      fetch: async () =>
        json(409, { code: "LEDGER_CONFLICT", message: "the head moved", requestId: "req_1" }, { "retry-after": "2" }),
    });
    const error = await failureOf(transport.json({ method: "GET", path: "/v1/info", response: InfoResponseSchema }));
    expect(error.code).toBe("LEDGER_CONFLICT");
    expect(error.message).toBe("the head moved");
    expect(error.httpStatus).toBe(409);
    expect(error.requestId).toBe("req_1");
    expect(error.retryAfterMs).toBe(2000);
    expect(error.marker).toBeUndefined();
    expect(error.fromRelay).toBe(true);
  });

  it("treats an unreadable error body as a malformed response", async () => {
    const transport = new RelayTransport({
      relayOrigin: ORIGIN,
      fetch: async () => new Response("<html>bad gateway</html>", { status: 502 }),
    });
    const error = await failureOf(transport.json({ method: "GET", path: "/v1/info", response: InfoResponseSchema }));
    expect(error.code).toBe("RELAY_BAD_REQUEST");
    expect(error.marker).toBe("invalid_response");
    expect(error.httpStatus).toBe(502);
  });

  it("injects the bearer token only on authenticated requests", async () => {
    const seen: (string | undefined)[] = [];
    const transport = new RelayTransport({
      relayOrigin: ORIGIN,
      accessToken: () => "pra_token",
      fetch: async (_input, init) => {
        seen.push((init?.headers as Record<string, string> | undefined)?.authorization);
        return empty(204);
      },
    });
    await transport.void({ method: "POST", path: "/v1/auth/logout" });
    await transport.void({ method: "POST", path: "/v1/auth/logout", auth: true });
    expect(seen).toEqual([undefined, "Bearer pra_token"]);
  });

  it("retries once with the renewed token after a 401", async () => {
    let calls = 0;
    let renewals = 0;
    let current = "pra_stale";
    const transport = new RelayTransport({
      relayOrigin: ORIGIN,
      accessToken: () => current,
      onUnauthorized: async () => {
        renewals += 1;
        current = "pra_fresh";
        return current;
      },
      fetch: async (_input, init) => {
        calls += 1;
        const token = (init?.headers as Record<string, string>).authorization;
        return token === "Bearer pra_fresh" ? empty(204) : json(401, { code: "RELAY_AUTH_REQUIRED", message: "no" });
      },
    });
    await transport.void({ method: "POST", path: "/v1/auth/logout", auth: true });
    expect(renewals).toBe(1);
    expect(calls).toBe(2);
  });

  it("reports a timeout instead of hanging", async () => {
    const transport = new RelayTransport({
      relayOrigin: ORIGIN,
      timeoutMs: 5,
      fetch: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("The operation timed out.", "TimeoutError"));
          });
        }),
    });
    const error = await failureOf(transport.void({ method: "GET", path: "/v1/info" }));
    expect(error.code).toBe("RELAY_CLIENT_TIMEOUT");
  });
});
