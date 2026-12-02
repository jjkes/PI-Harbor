import { describe, expect, it, vi } from "vitest";
import { RelayHttpError } from "../http/errors.js";
import { hashPassword, verifyPassword, verifyUnknownPassword } from "./password.js";

/*
 * scrypt is fixed at N=2^15, r=8, p=3 (detailed design §2.5), which costs more
 * than a second per evaluation on a slow machine and these cases run several.
 * The assertions are what the test is proving, not the default time budget.
 */
vi.setConfig({ testTimeout: 60_000 });

const PASSWORD = "correct horse battery staple";
/** `scrypt$N$r$p$salt$hash` with a 22-character salt and a 43-character hash. */
const STORED_SHAPE = /^scrypt\$32768\$8\$3\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/;
/** A canonical 22-character salt (16 bytes) and a canonical 43-character hash (32 bytes). */
const GOOD_SALT = "AAAAAAAAAAAAAAAAAAAAAA";
const GOOD_HASH = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

describe("hashPassword", () => {
  it("writes scrypt$N$r$p$salt$hash with a 16-byte salt and a 32-byte hash", async () => {
    const stored = await hashPassword(PASSWORD);
    expect(stored).toMatch(STORED_SHAPE);
  });

  it("salts every hash, so the same password never yields the same value", async () => {
    const first = await hashPassword(PASSWORD);
    const second = await hashPassword(PASSWORD);
    expect(first).not.toBe(second);
    const saltOf = (stored: string) => stored.split("$")[4];
    expect(saltOf(first)).not.toBe(saltOf(second));
  });
});

describe("verifyPassword", () => {
  it("accepts the password it was hashed from and refuses any other", async () => {
    const stored = await hashPassword(PASSWORD);
    await expect(verifyPassword(PASSWORD, stored)).resolves.toBe(true);
    await expect(verifyPassword(`${PASSWORD} `, stored)).resolves.toBe(false);
    await expect(verifyPassword("", stored)).resolves.toBe(false);
  });

  it("returns false instead of throwing for a stored value it cannot parse", async () => {
    const truncatedHash = `scrypt$32768$8$3$${GOOD_SALT}$${GOOD_HASH.slice(0, GOOD_HASH.length - 1)}`;
    const truncatedSalt = `scrypt$32768$8$3$${GOOD_SALT.slice(0, GOOD_SALT.length - 1)}$${GOOD_HASH}`;
    const malformed = [
      "",
      "plain",
      "scrypt$0$8$3$AA$BB",
      `scrypt$32768$8$3$${GOOD_SALT}`,
      `scrypt$32768$8$3$${GOOD_SALT}$`,
      `bcrypt$32768$8$3$${GOOD_SALT}$${GOOD_HASH}`,
      `scrypt$32768.5$8$3$${GOOD_SALT}$${GOOD_HASH}`,
      `scrypt$32768$8$3$${GOOD_SALT}$${GOOD_HASH}=`,
      truncatedHash,
      truncatedSalt,
    ];
    for (const stored of malformed) {
      await expect(verifyPassword(PASSWORD, stored)).resolves.toBe(false);
    }
  });
});

describe("verifyUnknownPassword", () => {
  it("runs one evaluation against a dummy hash and always answers false", async () => {
    await expect(verifyUnknownPassword(PASSWORD)).resolves.toBe(false);
    await expect(verifyUnknownPassword("")).resolves.toBe(false);
  });
});

describe("the shared scrypt concurrency cap", () => {
  it("answers 429 for a caller that cannot get a slot in time, then serves the next call", async () => {
    const options = { concurrency: 1, queueTimeoutMs: 20 };
    // The first call takes the only slot synchronously; the second one queues
    // and its deadline passes while the first is still hashing.
    const running = hashPassword(PASSWORD, options);
    const queued = hashPassword(PASSWORD, options).catch((error: unknown) => error);

    const failure = await queued;
    expect(failure).toBeInstanceOf(RelayHttpError);
    if (!(failure instanceof RelayHttpError)) throw new Error("expected a 429, got a hash");
    expect(failure.status).toBe(429);
    expect(failure.code).toBe("RELAY_RATE_LIMITED");
    expect(failure.retryAfterMs).toBeGreaterThan(0);
    expect(failure.retryAfterSeconds).toBe(1);
    expect(failure.message).not.toContain(PASSWORD);

    // The slot is held by the first call only, and it is released in `finally`,
    // so a later call gets the slot back.
    await expect(running).resolves.toMatch(STORED_SHAPE);
    await expect(hashPassword(PASSWORD, options)).resolves.toMatch(STORED_SHAPE);
  });
});
