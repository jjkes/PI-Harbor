import { describe, expect, it } from "vitest";
import { LIMITS } from "../config.js";
import { RelayHttpError } from "../http/errors.js";
import { createRateLimiter, ipGroup, type LoginAttemptKey } from "./limiter.js";

const PAIR: LoginAttemptKey = { account: "acct-1", ip: "192.0.2.10" };
const IPV4 = "198.51.100.7";

/** A hand-advanced clock: tests never sleep. */
function testClock(start: number): { now: () => number; advance: (ms: number) => void } {
  let instant = start;
  return {
    now: () => instant,
    advance(ms: number) {
      instant += ms;
    },
  };
}

/** Run `check` and return the 429 it must throw. */
function rateLimitFrom(run: () => void): RelayHttpError {
  try {
    run();
  } catch (error) {
    if (error instanceof RelayHttpError) return error;
    throw error;
  }
  throw new Error("expected a 429");
}

describe("the (account, ip) login backoff", () => {
  it("leaves the first five failures undelayed", () => {
    const clock = testClock(1_000_000);
    const limiter = createRateLimiter({ now: clock.now });
    for (let failure = 1; failure <= LIMITS.loginFailuresBeforeBackoff; failure += 1) {
      limiter.recordLoginFailure(PAIR);
      expect(() => limiter.checkLogin(PAIR)).not.toThrow();
    }
  });

  it("delays the attempt after the sixth failure by one second", () => {
    const clock = testClock(1_000_000);
    const limiter = createRateLimiter({ now: clock.now });
    for (let failure = 1; failure <= LIMITS.loginFailuresBeforeBackoff; failure += 1) {
      limiter.recordLoginFailure(PAIR);
    }
    limiter.recordLoginFailure(PAIR);

    const blocked = rateLimitFrom(() => limiter.checkLogin(PAIR));
    expect(blocked.status).toBe(429);
    expect(blocked.code).toBe("RELAY_RATE_LIMITED");
    expect(blocked.retryAfterMs).toBe(1_000);
    expect(blocked.retryAfterSeconds).toBe(1);
    expect(blocked.message).not.toContain(PAIR.account);

    clock.advance(999);
    expect(() => limiter.checkLogin(PAIR)).toThrow();
    clock.advance(1);
    expect(() => limiter.checkLogin(PAIR)).not.toThrow();
  });

  it("doubles the delay for the seventh and eighth failures", () => {
    const clock = testClock(1_000_000);
    const limiter = createRateLimiter({ now: clock.now });
    for (let failure = 1; failure <= 6; failure += 1) limiter.recordLoginFailure(PAIR);

    clock.advance(1_000);
    limiter.recordLoginFailure(PAIR);
    expect(rateLimitFrom(() => limiter.checkLogin(PAIR)).retryAfterMs).toBe(2_000);

    clock.advance(2_000);
    limiter.recordLoginFailure(PAIR);
    expect(rateLimitFrom(() => limiter.checkLogin(PAIR)).retryAfterMs).toBe(4_000);
  });

  it("caps the delay at fifteen minutes", () => {
    const clock = testClock(1_000_000);
    const limiter = createRateLimiter({ now: clock.now });
    // Twenty failures stay below the per-IP threshold, so this measures the
    // pair backoff alone: 1000 * 2 ** 14 exceeds the cap.
    for (let failure = 1; failure <= 20; failure += 1) limiter.recordLoginFailure(PAIR);

    const blocked = rateLimitFrom(() => limiter.checkLogin(PAIR));
    expect(blocked.retryAfterMs).toBe(LIMITS.loginBackoffMaxMs);
    expect(blocked.retryAfterSeconds).toBe(900);
  });

  it("clears the pair on a successful login", () => {
    const clock = testClock(1_000_000);
    const limiter = createRateLimiter({ now: clock.now });
    for (let failure = 1; failure <= 6; failure += 1) limiter.recordLoginFailure(PAIR);
    expect(() => limiter.checkLogin(PAIR)).toThrow();

    limiter.recordLoginSuccess(PAIR);
    expect(() => limiter.checkLogin(PAIR)).not.toThrow();
  });
});

describe("the per-IP failure window", () => {
  it("blocks the address after thirty failures in ten minutes and lifts after fifteen", () => {
    const clock = testClock(1_000_000);
    const limiter = createRateLimiter({ now: clock.now });
    // One failure per second keeps all thirty inside the ten-minute window and
    // leaves the block starting at the moment of the last failure.
    for (let failure = 1; failure <= LIMITS.ipLoginFailuresBeforeBlock; failure += 1) {
      if (failure > 1) clock.advance(1_000);
      limiter.recordLoginFailure({ account: `acct-${failure}`, ip: IPV4 });
    }

    const otherAccount: LoginAttemptKey = { account: "brand-new-account", ip: IPV4 };
    const blocked = rateLimitFrom(() => limiter.checkLogin(otherAccount));
    expect(blocked.status).toBe(429);
    expect(blocked.code).toBe("RELAY_RATE_LIMITED");
    expect(blocked.retryAfterMs).toBe(LIMITS.ipBlockMs);

    clock.advance(LIMITS.ipBlockMs - 1);
    expect(() => limiter.checkLogin(otherAccount)).toThrow();
    clock.advance(1);
    expect(() => limiter.checkLogin(otherAccount)).not.toThrow();
  });

  it("starts a fresh window once the old failures have aged out", () => {
    const clock = testClock(1_000_000);
    const limiter = createRateLimiter({ now: clock.now });
    for (let failure = 1; failure < LIMITS.ipLoginFailuresBeforeBlock; failure += 1) {
      limiter.recordLoginFailure({ account: `acct-${failure}`, ip: IPV4 });
    }

    clock.advance(LIMITS.ipLoginFailureWindowMs);
    limiter.recordLoginFailure({ account: "late", ip: IPV4 });

    expect(() => limiter.checkLogin({ account: "unrelated", ip: IPV4 })).not.toThrow();
  });
});

describe("ipGroup", () => {
  it("gives every address of one /64 the same bucket", () => {
    expect(ipGroup("2001:db8:0:1::1")).toBe(ipGroup("2001:db8:0:1:ffff::aa"));
    expect(ipGroup("2001:db8:0:1::1")).toBe(ipGroup("[2001:db8:0:1::1]"));
    expect(ipGroup("2001:DB8:0:1::1")).toBe(ipGroup("2001:db8:0:1::1"));
  });

  it("separates different /64s", () => {
    expect(ipGroup("2001:db8:0:1::1")).not.toBe(ipGroup("2001:db8:0:2::1"));
  });

  it("keeps IPv4 and IPv4-mapped addresses whole", () => {
    expect(ipGroup("192.0.2.5")).toBe("192.0.2.5");
    expect(ipGroup("::ffff:192.0.2.5")).toBe("192.0.2.5");
    expect(ipGroup("[::ffff:192.0.2.5]")).toBe("192.0.2.5");
  });

  it("shares one failure counter across a /64", () => {
    const clock = testClock(1_000_000);
    const limiter = createRateLimiter({ now: clock.now });
    for (let failure = 1; failure <= LIMITS.ipLoginFailuresBeforeBlock; failure += 1) {
      const ip = failure % 2 === 0 ? "2001:db8:0:1::1" : "2001:db8:0:1::2";
      limiter.recordLoginFailure({ account: `v6-${failure}`, ip });
    }

    expect(() => limiter.checkLogin({ account: "v6-new", ip: "2001:db8:0:1::99" })).toThrow();
    expect(() => limiter.checkLogin({ account: "v6-new", ip: "2001:db8:0:2::1" })).not.toThrow();
  });
});

describe("checkUnauthenticated", () => {
  it("allows sixty requests a minute per address and then waits for the window to roll", () => {
    const clock = testClock(1_000_000);
    const limiter = createRateLimiter({ now: clock.now });
    const budget = LIMITS.unauthenticatedRequestsPerIpPerMinute;
    for (let request = 1; request <= budget; request += 1) {
      limiter.checkUnauthenticated("203.0.113.9");
    }

    const blocked = rateLimitFrom(() => limiter.checkUnauthenticated("203.0.113.9"));
    expect(blocked.status).toBe(429);
    expect(blocked.code).toBe("RELAY_RATE_LIMITED");
    expect(blocked.retryAfterMs).toBe(60_000);

    clock.advance(59_000);
    expect(() => limiter.checkUnauthenticated("203.0.113.9")).toThrow();
    clock.advance(1_000);
    expect(() => limiter.checkUnauthenticated("203.0.113.9")).not.toThrow();
    // Another client keeps its own budget.
    expect(() => limiter.checkUnauthenticated("203.0.113.10")).not.toThrow();
  });
});

describe("the entry bound", () => {
  it("never holds more than maxEntries keys", () => {
    const clock = testClock(1_000_000);
    const limiter = createRateLimiter({ now: clock.now, maxEntries: 2 });
    for (let index = 0; index < 10; index += 1) {
      limiter.recordLoginFailure({ account: `acct-${index}`, ip: `10.0.0.${index}` });
      limiter.checkUnauthenticated(`10.0.0.${index}`);
      expect(limiter.size).toBeLessThanOrEqual(2);
    }
  });
});
