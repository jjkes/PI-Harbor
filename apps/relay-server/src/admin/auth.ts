import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { ipGroup } from "../auth/limiter.js";

/**
 * The admin surface's front door: HTTP Basic authentication against
 * `sha256(RELAY_ADMIN_SECRET)` plus a bounded per-IP failure throttle. Nothing
 * here touches the database or the HTML, so a request that is refused never
 * reaches a page, an action or a query.
 *
 * The secret is compared as a digest and only through `timingSafeEqual`, so the
 * comparison takes the same time whatever prefix a probe guesses. Only the
 * password half of the `Authorization` header is read; the user name is
 * ignored, so `curl -u admin:$RELAY_ADMIN_SECRET` and `curl -u :$RELAY_ADMIN_SECRET`
 * both work.
 */

/** Failed attempts inside this window count towards a block. */
const FAILURE_WINDOW_MS = 5 * 60_000;
/** A block starts at this many failures and lasts `BLOCK_MS`. */
const FAILURES_BEFORE_BLOCK = 10;
const BLOCK_MS = 5 * 60_000;
/** Bound on tracked clients; the least recently used entry is evicted past it. */
const DEFAULT_MAX_TRACKED_CLIENTS = 4096;

/** `Basic <base64>`; the scheme is case-insensitive, the blob is standard base64. */
const BASIC = /^Basic +([A-Za-z0-9+/]+={0,2})$/i;

export type AdminAuthFailure = "credentials" | "throttled";

export type AdminAuthResult =
  | { readonly allowed: true }
  /** `retryAfterMs` is set for `throttled` and becomes the `Retry-After` header. */
  | { readonly allowed: false; readonly reason: AdminAuthFailure; readonly retryAfterMs?: number };

export interface AdminAuth {
  /** `allowed` or the refusal to write instead; never throws. */
  check(headers: IncomingHttpHeaders, clientIp: string): AdminAuthResult;
  /** Tracked clients, for the tests that prove the map is bounded. */
  readonly trackedClients: number;
}

export interface AdminAuthOptions {
  /** `RELAY_ADMIN_SECRET`, at least 16 characters; `config.ts` enforces the length. */
  readonly secret: string;
  /** Injected clock in milliseconds. */
  readonly now: () => number;
  /** Default 4096. */
  readonly maxTrackedClients?: number;
}

interface ThrottleEntry {
  /** Failure instants inside the current window, oldest first. */
  failures: number[];
  /** Instant the block lifts; 0 while the client is not blocked. */
  blockedUntil: number;
}

interface AdminThrottle {
  blockedMs(client: string): number;
  recordFailure(client: string): void;
  clear(client: string): void;
  readonly size: number;
}

export function createAdminAuth(options: AdminAuthOptions): AdminAuth {
  const expected = digest(options.secret);
  const throttle = createThrottle({
    now: options.now,
    maxEntries: options.maxTrackedClients ?? DEFAULT_MAX_TRACKED_CLIENTS,
  });
  return {
    check(headers, clientIp) {
      const client = ipGroup(clientIp);
      // A correct secret always works, even from a blocked address: a flood of
      // wrong guesses must never lock the operator out of the relay.
      if (matches(headers.authorization, expected)) {
        throttle.clear(client);
        return { allowed: true };
      }
      throttle.recordFailure(client);
      const blockedFor = throttle.blockedMs(client);
      return blockedFor > 0
        ? { allowed: false, reason: "throttled", retryAfterMs: blockedFor }
        : { allowed: false, reason: "credentials" };
    },
    get trackedClients() {
      return throttle.size;
    },
  };
}

/** One SHA-256 per request either way, so a missing header costs what a wrong one does. */
function matches(header: string | undefined, expected: Buffer): boolean {
  const presented = passwordOf(header);
  const candidate = digest(presented ?? "");
  return timingSafeEqual(candidate, expected);
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/**
 * The password half of a Basic credential. The user name is ignored and the
 * colon is only a separator, so a secret that contains one still works.
 */
function passwordOf(header: string | undefined): string | null {
  if (header === undefined) return null;
  const match = BASIC.exec(header.trim());
  const encoded = match?.[1];
  if (encoded === undefined) return null;
  const decoded = Buffer.from(encoded, "base64").toString("utf8");
  const separator = decoded.indexOf(":");
  if (separator < 0) return null;
  const password = decoded.slice(separator + 1);
  return password === "" ? null : password;
}

/**
 * The per-client failure throttle: `FAILURES_BEFORE_BLOCK` failures inside the
 * window block the client for `BLOCK_MS`. State is memory only, so a restart
 * lifts every block, and the map is bounded so one abusive client cannot grow
 * it. A block that is still running is never extended.
 */
function createThrottle(options: { now: () => number; maxEntries: number }): AdminThrottle {
  const entries = new Map<string, ThrottleEntry>();
  const maxEntries = Math.max(1, Math.floor(options.maxEntries));

  function touch(client: string, entry: ThrottleEntry): ThrottleEntry {
    entries.delete(client);
    entries.set(client, entry);
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next();
      if (oldest.done === true) break;
      entries.delete(oldest.value);
    }
    return entry;
  }

  function entryFor(client: string): ThrottleEntry {
    return touch(client, entries.get(client) ?? { failures: [], blockedUntil: 0 });
  }

  return {
    blockedMs(client) {
      const entry = entries.get(client);
      if (entry === undefined) return 0;
      const remaining = entry.blockedUntil - options.now();
      return remaining > 0 ? remaining : 0;
    },
    recordFailure(client) {
      const instant = options.now();
      const entry = entryFor(client);
      if (entry.blockedUntil > instant) return;
      entry.failures = entry.failures.filter((at) => instant - at < FAILURE_WINDOW_MS);
      entry.failures.push(instant);
      if (entry.failures.length >= FAILURES_BEFORE_BLOCK) {
        entry.blockedUntil = instant + BLOCK_MS;
        entry.failures = [];
      }
    },
    clear(client) {
      entries.delete(client);
    },
    get size() {
      return entries.size;
    },
  };
}
