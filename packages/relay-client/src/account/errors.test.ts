import { describe, expect, it } from "vitest";
import { AccountStateError, RELAY_CLIENT_ERROR_CODES, RelayError, relayErrorDetail } from "./errors.js";

describe("relayErrorDetail", () => {
  it("formats the code, status, message and request id of a relay error", () => {
    const error = new RelayError({
      code: "RELAY_BAD_REQUEST",
      message: "relay answered HTTP 502 without a readable error body",
      httpStatus: 502,
      requestId: "req-1",
    });
    expect(relayErrorDetail(error)).toBe(
      "RELAY_BAD_REQUEST · HTTP 502 · relay answered HTTP 502 without a readable error body · request req-1",
    );
  });

  it("reduces the relay origin to <url> and keeps the underlying cause", () => {
    const error = new RelayError({
      code: RELAY_CLIENT_ERROR_CODES.unreachable,
      message: "could not reach https://relay.example.com",
      cause: new TypeError("Network request failed"),
    });
    const detail = relayErrorDetail(error);
    expect(detail).toBe(
      "RELAY_CLIENT_UNREACHABLE · could not reach <url> · cause: TypeError: Network request failed",
    );
    expect(detail).not.toContain("relay.example.com");
  });

  it("describes account state errors and plain errors, and answers null for nothing", () => {
    expect(relayErrorDetail(new AccountStateError("signIn", "signedOut"))).toBe(
      "signIn is not available in state signedOut",
    );
    expect(relayErrorDetail(new Error("boom"))).toBe("Error: boom");
    expect(relayErrorDetail(null)).toBeNull();
    expect(relayErrorDetail(undefined)).toBeNull();
  });

  it("collapses whitespace and clips a runaway message", () => {
    const detail = relayErrorDetail(new Error(`first line\nsecond line ${"x".repeat(400)}`));
    expect(detail).not.toBeNull();
    expect(detail).not.toContain("\n");
    expect(detail?.length).toBeLessThanOrEqual(240);
    expect(detail?.endsWith("...")).toBe(true);
  });
});
