import { describe, expect, it } from "vitest";
import { decodeBase64Url } from "../base64url.js";
import { LIMITS } from "../config.js";
import { createChallengeStore } from "./challenge.js";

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

describe("createChallengeStore", () => {
  it("issues 32 random bytes as canonical base64url", () => {
    const clock = testClock(1_000);
    const store = createChallengeStore({ now: clock.now });
    const first = store.issue();

    const bytes = decodeBase64Url(first.challenge);
    expect(bytes?.length).toBe(32);
    // The decoder only accepts the canonical spelling, so this also pins padding
    // and non-zero trailing bits.
    expect(decodeBase64Url(first.challenge, 32)).not.toBeNull();
    expect(first.expiresAt).toBe(1_000 + LIMITS.challengeTtlMs);

    const second = store.issue();
    expect(second.challenge).not.toBe(first.challenge);
    expect(store.size).toBe(2);
  });

  it("consumes a challenge once and forgets it", () => {
    const clock = testClock(1_000);
    const store = createChallengeStore({ now: clock.now });
    const issued = store.issue();

    expect(store.consume(issued.challenge)).toBe(true);
    expect(store.consume(issued.challenge)).toBe(false);
    expect(store.consume("never-issued")).toBe(false);
    expect(store.size).toBe(0);
  });

  it("refuses a challenge whose ttl has passed", () => {
    const clock = testClock(1_000);
    const store = createChallengeStore({ now: clock.now, ttlMs: 5_000 });
    const fresh = store.issue();
    const stale = store.issue();

    clock.advance(4_999);
    expect(store.consume(fresh.challenge)).toBe(true);

    clock.advance(1);
    // `stale` is exactly at its deadline, so it no longer counts.
    expect(store.consume(stale.challenge)).toBe(false);
  });

  it("evicts the oldest challenge at maxEntries", () => {
    const clock = testClock(1_000);
    const store = createChallengeStore({ now: clock.now, maxEntries: 2 });
    const oldest = store.issue();
    const middle = store.issue();
    const newest = store.issue();

    expect(store.size).toBe(2);
    expect(store.consume(oldest.challenge)).toBe(false);
    expect(store.consume(middle.challenge)).toBe(true);
    expect(store.consume(newest.challenge)).toBe(true);
  });
});
