import { LIMITS } from "../config.js";
import { type RelayHttpError, rateLimited } from "../http/errors.js";

/** The rolling window of the unauthenticated request budget, one minute by definition. */
const UNAUTHENTICATED_WINDOW_MS = 60_000;
/** Bound on held keys; the least recently used entry is evicted past this. */
const DEFAULT_MAX_ENTRIES = 100_000;
/** `HH:HH:HH:HH` prefixes of an IPv6 address that share one client bucket. */
const IPV6_GROUP_COUNT = 4;
/** IPv4 addresses reported on a dual-stack socket carry this prefix. */
const IPV4_MAPPED_PREFIX = "::ffff:";
/** Separates the entry kind from the group and the account in a map key. */
const KEY_SEPARATOR = "\u0000";

export interface LoginAttemptKey {
  /** The account id, or the normalized email when the account is unknown. */
  readonly account: string;
  /** A raw client IP address (v4 or v6, possibly with brackets). */
  readonly ip: string;
}

export interface RateLimiter {
  /** Throws RelayHttpError 429 RELAY_RATE_LIMITED when the pair is in backoff, or the IP is blocked. */
  checkLogin(key: LoginAttemptKey): void;
  /** Counts one failed login: advances the (account, ip) backoff and the per-IP failure window. */
  recordLoginFailure(key: LoginAttemptKey): void;
  /** Clears the (account, ip) backoff counter. Does not clear the per-IP failure window. */
  recordLoginSuccess(key: LoginAttemptKey): void;
  /** Throws RelayHttpError 429 RELAY_RATE_LIMITED above LIMITS.unauthenticatedRequestsPerIpPerMinute per IP per rolling minute. */
  checkUnauthenticated(ip: string): void;
  /** For tests: number of held keys. */
  readonly size: number;
}

export interface RateLimiterOptions {
  /** Injected clock in milliseconds (tests advance it by hand). */
  readonly now: () => number;
  /** Default 100_000; least-recently-used entry is evicted at the cap. */
  readonly maxEntries?: number;
}

interface LoginPairEntry {
  readonly kind: "login-pair";
  /** Failures counted for this (account, ip) pair since the last success. */
  failures: number;
  /** Earliest instant the next attempt may run; 0 while the pair is not delayed. */
  allowAt: number;
}

interface IpFailuresEntry {
  readonly kind: "ip-failures";
  /** Failure instants inside the current window, oldest first. */
  failures: number[];
  /** Instant the block lifts; 0 while the group is not blocked. */
  blockedUntil: number;
}

interface UnauthenticatedEntry {
  readonly kind: "unauthenticated";
  /** Request instants inside the rolling minute, oldest first. */
  requests: number[];
}

type Entry = LoginPairEntry | IpFailuresEntry | UnauthenticatedEntry;

/**
 * First `LIMITS.loginFailuresBeforeBackoff` failures never delay. Then the wait
 * owed by the next attempt is `1000 * 2 ** (failures - 6)` ms: 1 s after the
 * 6th failure, 2 s after the 7th, 4 s after the 8th, ... capped at
 * `LIMITS.loginBackoffMaxMs` (15 min).
 */
function loginBackoffMs(failures: number): number {
  if (failures <= LIMITS.loginFailuresBeforeBackoff) return 0;
  const doublings = failures - LIMITS.loginFailuresBeforeBackoff - 1;
  return Math.min(LIMITS.loginBackoffMaxMs, 1000 * 2 ** doublings);
}

/** One message for the backoff and the block alike, so the two are indistinguishable. */
function loginRateLimited(retryAfterMs: number): RelayHttpError {
  return rateLimited("RELAY_RATE_LIMITED", "too many login attempts, retry later", retryAfterMs);
}

/**
 * Group IPv6 clients by /64 so one subscriber cannot rotate addresses; IPv4 and IPv4-mapped addresses keep the whole address.
 *
 * The result is an opaque bucket name, not an address to print: `2001:db8:0:0::/64`
 * for IPv6, the address itself for IPv4. The relay never logs it (detailed
 * design §2.5).
 */
export function ipGroup(ip: string): string {
  const bare = normalizeAddress(ip);
  const groups = expandIpv6(bare);
  if (groups === null) return bare;
  return `${groups.slice(0, IPV6_GROUP_COUNT).join(":")}::/64`;
}

/** Strip IPv6 brackets, the IPv4-mapped prefix and case, so one client is one string. */
function normalizeAddress(ip: string): string {
  let bare = ip.trim();
  if (bare.startsWith("[") && bare.endsWith("]")) bare = bare.slice(1, -1);
  bare = bare.toLowerCase();
  return bare.startsWith(IPV4_MAPPED_PREFIX) ? bare.slice(IPV4_MAPPED_PREFIX.length) : bare;
}

/**
 * The eight 16-bit groups of an IPv6 address, or `null` when the text is not
 * one. Hand-rolled so the module needs nothing beyond `node:crypto`'s
 * neighbourhood; the input comes from the socket or `X-Forwarded-For`, so it is
 * only ever grouped, never trusted.
 */
function expandIpv6(address: string): string[] | null {
  if (!address.includes(":")) return null;
  const halves = address.split("::");
  if (halves.length > 2) return null;
  const head = splitHextets(halves[0] ?? "");
  const tail = halves.length === 2 ? splitHextets(halves[1] ?? "") : [];
  if (head === null || tail === null) return null;
  const written = head.length + tail.length;
  if (halves.length === 1) return written === 8 ? head : null;
  if (written > 7) return null;
  return [...head, ...new Array<string>(8 - written).fill("0"), ...tail];
}

/** Hextets without leading zeros, or `null` for anything that is not one. */
function splitHextets(part: string): string[] | null {
  if (part === "") return [];
  const groups = part.split(":");
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
  }
  return groups.map((group) => Number.parseInt(group, 16).toString(16));
}

/**
 * The login backoff, the per-IP failure window and the unauthenticated request
 * budget (detailed design §2.5). All state is memory only, so a restart clears
 * every block; the bound keeps one abusive client from growing the map.
 */
export function createRateLimiter(options: RateLimiterOptions): RateLimiter {
  const now = options.now;
  const maxEntries = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_MAX_ENTRIES));
  /** Least recently used first; `touch` moves an entry to the end. */
  const entries = new Map<string, Entry>();

  function touch(key: string, entry: Entry): void {
    entries.delete(key);
    entries.set(key, entry);
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next();
      if (oldest.done === true) break;
      entries.delete(oldest.value);
    }
  }

  function loginPairOf(key: string): LoginPairEntry | undefined {
    const entry = entries.get(key);
    if (entry === undefined || entry.kind !== "login-pair") return undefined;
    touch(key, entry);
    return entry;
  }

  function ipFailuresOf(key: string): IpFailuresEntry | undefined {
    const entry = entries.get(key);
    if (entry === undefined || entry.kind !== "ip-failures") return undefined;
    touch(key, entry);
    return entry;
  }

  function unauthenticatedOf(key: string): UnauthenticatedEntry | undefined {
    const entry = entries.get(key);
    if (entry === undefined || entry.kind !== "unauthenticated") return undefined;
    touch(key, entry);
    return entry;
  }

  function loginPairFor(key: string): LoginPairEntry {
    const existing = loginPairOf(key);
    if (existing !== undefined) return existing;
    const created: LoginPairEntry = { kind: "login-pair", failures: 0, allowAt: 0 };
    touch(key, created);
    return created;
  }

  function ipFailuresFor(key: string): IpFailuresEntry {
    const existing = ipFailuresOf(key);
    if (existing !== undefined) return existing;
    const created: IpFailuresEntry = { kind: "ip-failures", failures: [], blockedUntil: 0 };
    touch(key, created);
    return created;
  }

  function unauthenticatedFor(key: string): UnauthenticatedEntry {
    const existing = unauthenticatedOf(key);
    if (existing !== undefined) return existing;
    const created: UnauthenticatedEntry = { kind: "unauthenticated", requests: [] };
    touch(key, created);
    return created;
  }

  return {
    checkLogin(key) {
      const instant = now();
      const blocked = ipFailuresOf(`${KEY_SEPARATOR}ip${KEY_SEPARATOR}${ipGroup(key.ip)}`);
      if (blocked !== undefined && blocked.blockedUntil > instant) {
        throw loginRateLimited(blocked.blockedUntil - instant);
      }
      const pair = loginPairOf(loginPairKey(key));
      if (pair !== undefined && pair.allowAt > instant) {
        throw loginRateLimited(pair.allowAt - instant);
      }
    },

    recordLoginFailure(key) {
      const instant = now();
      const pair = loginPairFor(loginPairKey(key));
      pair.failures += 1;
      pair.allowAt = instant + loginBackoffMs(pair.failures);

      const state = ipFailuresFor(`${KEY_SEPARATOR}ip${KEY_SEPARATOR}${ipGroup(key.ip)}`);
      // A block that is still running is never extended; its failures were
      // dropped when it started, so counting restarts once it lifts.
      if (state.blockedUntil > instant) return;
      state.failures = state.failures.filter((at) => instant - at < LIMITS.ipLoginFailureWindowMs);
      state.failures.push(instant);
      if (state.failures.length >= LIMITS.ipLoginFailuresBeforeBlock) {
        state.blockedUntil = instant + LIMITS.ipBlockMs;
        state.failures = [];
      }
    },

    recordLoginSuccess(key) {
      entries.delete(loginPairKey(key));
    },

    checkUnauthenticated(ip) {
      const instant = now();
      const state = unauthenticatedFor(`${KEY_SEPARATOR}unauth${KEY_SEPARATOR}${ipGroup(ip)}`);
      state.requests = state.requests.filter((at) => instant - at < UNAUTHENTICATED_WINDOW_MS);
      if (state.requests.length >= LIMITS.unauthenticatedRequestsPerIpPerMinute) {
        const oldest = state.requests[0] ?? instant;
        const retryAfterMs = Math.max(1, UNAUTHENTICATED_WINDOW_MS - (instant - oldest));
        throw rateLimited(
          "RELAY_RATE_LIMITED",
          "too many unauthenticated requests, retry later",
          retryAfterMs,
        );
      }
      state.requests.push(instant);
    },

    get size() {
      return entries.size;
    },
  };
}

/** The `(account, ip)` pair is keyed by the IP bucket, so a /64 shares one counter. */
function loginPairKey(key: LoginAttemptKey): string {
  return `${KEY_SEPARATOR}login${KEY_SEPARATOR}${ipGroup(key.ip)}${KEY_SEPARATOR}${key.account}`;
}
