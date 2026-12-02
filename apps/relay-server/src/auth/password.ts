import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { decodeBase64Url, encodeBase64Url } from "../base64url.js";
import { LIMITS } from "../config.js";
import { type RelayHttpError, rateLimited } from "../http/errors.js";

/** Salt length of a stored hash (detailed design §2.5). */
const SALT_BYTES = 16;
/** Derived-key length of a stored hash; also the `keylen` scrypt is called with. */
const HASH_BYTES = 32;
/** Scheme tag in front of `scrypt$N$r$p$salt$hash`. */
const SCHEME = "scrypt";
/** How long a call waits for a scrypt slot before it gets 429 (detailed design §2.5). */
const DEFAULT_QUEUE_TIMEOUT_MS = 5000;
/** `Retry-After` reported when the queue deadline is missed. */
const QUEUE_RETRY_AFTER_MS = 1000;
/** Upper bounds accepted when a stored hash names its own parameters. */
const MAX_PARALLELIZATION = 16;
const MAX_BLOCK_SIZE = 32;
/** scrypt needs `128 * N * r` bytes of memory per evaluation. */
const BYTES_PER_SCRYPT_STEP = 128;

/** scrypt parameters, stored with the hash so they can be raised later (detailed design §2.5). */
export const SCRYPT_PARAMS: {
  readonly N: number;
  readonly r: number;
  readonly p: number;
  readonly keylen: number;
  readonly maxmem: number;
} = {
  N: 2 ** 15,
  r: 8,
  p: 3,
  keylen: HASH_BYTES,
  maxmem: 64 * 1024 * 1024,
};

export interface PasswordHasherOptions {
  /** Default `LIMITS.scryptConcurrency` (4). */
  readonly concurrency?: number;
  /** How long a call may wait for a slot; default 5000 ms. Over it -> 429 RELAY_RATE_LIMITED. */
  readonly queueTimeoutMs?: number;
}

interface ResolvedOptions {
  readonly concurrency: number;
  readonly queueTimeoutMs: number;
}

interface ParsedHash {
  readonly params: typeof SCRYPT_PARAMS;
  readonly salt: Uint8Array;
  readonly hash: Uint8Array;
}

/* ------------------------------------------------------------------------- *
 * scrypt
 * ------------------------------------------------------------------------- */

/**
 * One scrypt evaluation on the libuv thread pool. The callback style of
 * `node:crypto` is wrapped by hand so the options object stays typed.
 */
function runScrypt(password: string, salt: Uint8Array, params: typeof SCRYPT_PARAMS): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const options = { N: params.N, r: params.r, p: params.p, maxmem: params.maxmem };
    scrypt(password, salt, params.keylen, options, (error, derivedKey) => {
      if (error !== null) {
        reject(error);
        return;
      }
      resolve(derivedKey);
    });
  });
}

/* ------------------------------------------------------------------------- *
 * Stored value
 * ------------------------------------------------------------------------- */

/** A decimal integer without sign, leading zero or a fractional part. */
function parsePositiveInteger(text: string): number | null {
  if (!/^[1-9][0-9]{0,9}$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : null;
}

/**
 * Parse `scrypt$N$r$p$salt$hash` into what verification needs. Returns `null`
 * for every value this module did not write: wrong part count, unknown scheme,
 * non-integer or out-of-range parameters, non-canonical base64url, wrong salt
 * or hash length. Nothing here can throw, so a corrupt row is a wrong password
 * rather than a defect.
 */
function parseStoredHash(stored: string): ParsedHash | null {
  const fields = stored.split("$");
  if (fields.length !== 6) return null;
  const [scheme = "", nText = "", rText = "", pText = "", saltText = "", hashText = ""] = fields;
  if (scheme !== SCHEME) return null;
  const N = parsePositiveInteger(nText);
  const r = parsePositiveInteger(rText);
  const p = parsePositiveInteger(pText);
  if (N === null || r === null || p === null) return null;
  // N must be a power of two and the whole evaluation must stay inside the
  // memory ceiling, so a doctored row cannot turn into an unbounded allocation.
  if (N < 2 || !Number.isInteger(Math.log2(N))) return null;
  if (r > MAX_BLOCK_SIZE || p > MAX_PARALLELIZATION) return null;
  if (BYTES_PER_SCRYPT_STEP * N * r > SCRYPT_PARAMS.maxmem) return null;
  const salt = decodeBase64Url(saltText, SALT_BYTES);
  const hash = decodeBase64Url(hashText, HASH_BYTES);
  if (salt === null || hash === null) return null;
  const params = { N, r, p, keylen: HASH_BYTES, maxmem: SCRYPT_PARAMS.maxmem };
  return { params, salt, hash };
}

/* ------------------------------------------------------------------------- *
 * Concurrency cap
 * ------------------------------------------------------------------------- */

interface Waiter {
  /** The ceiling this caller asked for. */
  readonly limit: number;
  readonly grant: () => void;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/** The ceilings of the evaluations running right now; one entry per live slot. */
const runningLimits: number[] = [];
const waiters: Waiter[] = [];

/** Never above `LIMITS.scryptConcurrency`, and narrowed by every caller still running. */
function currentLimit(): number {
  let limit: number = LIMITS.scryptConcurrency;
  for (const running of runningLimits) {
    if (running < limit) limit = running;
  }
  return limit;
}

function releaseSlot(limit: number): void {
  const index = runningLimits.indexOf(limit);
  if (index >= 0) runningLimits.splice(index, 1);
  grantWaiters();
}

/** Hand out freed slots in arrival order, never above `currentLimit()`. */
function grantWaiters(): void {
  for (;;) {
    const next = waiters[0];
    if (next === undefined) return;
    if (runningLimits.length >= Math.min(currentLimit(), next.limit)) return;
    waiters.shift();
    if (next.timer !== undefined) {
      clearTimeout(next.timer);
      next.timer = undefined;
    }
    runningLimits.push(next.limit);
    next.grant();
  }
}

/** The queue deadline passed; nothing about the request is echoed back. */
function queueOverflow(): RelayHttpError {
  return rateLimited("RELAY_RATE_LIMITED", "password hashing is busy, retry shortly", QUEUE_RETRY_AFTER_MS);
}

function acquireSlot(limit: number, queueTimeoutMs: number): Promise<void> {
  if (waiters.length === 0 && runningLimits.length < Math.min(currentLimit(), limit)) {
    runningLimits.push(limit);
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const waiter: Waiter = { limit, timer: undefined, grant: () => resolve() };
    waiter.timer = setTimeout(() => {
      const index = waiters.indexOf(waiter);
      if (index < 0) return;
      waiters.splice(index, 1);
      reject(queueOverflow());
    }, queueTimeoutMs);
    waiters.push(waiter);
    grantWaiters();
  });
}

/** Run one scrypt evaluation under the shared cap; the slot is released in `finally`. */
async function withSlot<T>(settings: ResolvedOptions, run: () => Promise<T>): Promise<T> {
  await acquireSlot(settings.concurrency, settings.queueTimeoutMs);
  try {
    return await run();
  } finally {
    releaseSlot(settings.concurrency);
  }
}

function resolveOptions(options: PasswordHasherOptions | undefined): ResolvedOptions {
  const requested = options?.concurrency ?? LIMITS.scryptConcurrency;
  const concurrency = Math.min(LIMITS.scryptConcurrency, Math.max(1, Math.floor(requested)));
  return { concurrency, queueTimeoutMs: options?.queueTimeoutMs ?? DEFAULT_QUEUE_TIMEOUT_MS };
}

/* ------------------------------------------------------------------------- *
 * Public API
 * ------------------------------------------------------------------------- */

/** `scrypt$N$r$p$salt$hash`, salt 16 random bytes, hash 32 bytes, both canonical base64url. */
export async function hashPassword(password: string, options?: PasswordHasherOptions): Promise<string> {
  const settings = resolveOptions(options);
  const salt = randomBytes(SALT_BYTES);
  const derivedKey = await withSlot(settings, () => runScrypt(password, salt, SCRYPT_PARAMS));
  const { N, r, p } = SCRYPT_PARAMS;
  return `${SCHEME}$${N}$${r}$${p}$${encodeBase64Url(salt)}$${encodeBase64Url(derivedKey)}`;
}

/**
 * False for a wrong password and for a malformed stored value; never throws for
 * a bad stored value. The stored parameters are used for the evaluation so a
 * row written with older parameters still verifies; the caller rehashes with
 * `SCRYPT_PARAMS` after a successful login. The queue deadline is the one
 * documented 429, not a password verdict.
 */
export async function verifyPassword(
  password: string,
  stored: string,
  options?: PasswordHasherOptions,
): Promise<boolean> {
  const parsed = parseStoredHash(stored);
  if (parsed === null) return false;
  const settings = resolveOptions(options);
  const derivedKey = await withSlot(settings, () => runScrypt(password, parsed.salt, parsed.params));
  return derivedKey.length === parsed.hash.length && timingSafeEqual(derivedKey, parsed.hash);
}

/** Fixed dummy salt: one known value, so nothing about the password can leak from it. */
const UNKNOWN_SALT = new Uint8Array(SALT_BYTES);
/** Fixed dummy hash: all zero bytes, which scrypt never produces in practice. */
const UNKNOWN_HASH = new Uint8Array(HASH_BYTES);

/**
 * The stand-in used when the account does not exist: one scrypt evaluation with
 * the same parameters against a fixed dummy hash, so the response time matches a
 * real wrong password (detailed design §2.5 step 5). Always resolves false.
 */
export async function verifyUnknownPassword(password: string, options?: PasswordHasherOptions): Promise<false> {
  const settings = resolveOptions(options);
  const derivedKey = await withSlot(settings, () => runScrypt(password, UNKNOWN_SALT, SCRYPT_PARAMS));
  // The comparison is what costs the same as a real check; its result is always
  // false, so it is discarded.
  void timingSafeEqual(derivedKey, UNKNOWN_HASH);
  return false;
}
