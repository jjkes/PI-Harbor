import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { ipGroup } from "../auth/limiter.js";
import { encodeBase64Url } from "../base64url.js";

/**
 * The admin surface's front door. The HTML form uses an in-memory session
 * cookie; the original HTTP Basic credential remains available for existing
 * operators and automation. Both methods validate the same configured user
 * name and password, and both share the bounded per-IP failure throttle.
 *
 * Session cookies carry a random 256-bit token. Only its SHA-256 digest is
 * retained in memory, sessions expire after eight hours, and a relay restart
 * signs every browser out. No credential or session token reaches the database.
 */

/** Failed attempts inside this window count towards a block. */
const FAILURE_WINDOW_MS = 5 * 60_000;
/** A block starts at this many failures and lasts `BLOCK_MS`. */
const FAILURES_BEFORE_BLOCK = 10;
const BLOCK_MS = 5 * 60_000;
/** Bound on tracked clients; the least recently used entry is evicted past it. */
const DEFAULT_MAX_TRACKED_CLIENTS = 4096;
export const ADMIN_SESSION_TTL_MS = 8 * 60 * 60_000;
const MAX_SESSIONS = 128;
const COOKIE_NAME = "pi_relay_admin";
const SESSION_TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** `Basic <base64>`; the scheme is case-insensitive, the blob is standard base64. */
const BASIC = /^Basic +([A-Za-z0-9+/]+={0,2})$/i;

export type AdminAuthFailure = "credentials" | "throttled";

export interface AdminAuthDenied {
  readonly allowed: false;
  readonly reason: AdminAuthFailure;
  /** Set for `throttled` and becomes the `Retry-After` header. */
  readonly retryAfterMs?: number;
}

export type AdminAuthResult =
  | { readonly allowed: true; readonly method: "basic" | "session" }
  | AdminAuthDenied;

export type AdminLoginResult = { readonly allowed: true; readonly cookie: string } | AdminAuthDenied;

export interface AdminAuth {
  /** Validate a session cookie or a Basic credential; never throws. */
  check(headers: IncomingHttpHeaders, clientIp: string): AdminAuthResult;
  /** Validate a submitted form and return its new session cookie on success. */
  login(username: string, password: string, clientIp: string): AdminLoginResult;
  /** Revoke the presented session and return the cookie that clears it. */
  logout(headers: IncomingHttpHeaders): string;
  /** Tracked clients, for the tests that prove the map is bounded. */
  readonly trackedClients: number;
}

export interface AdminAuthOptions {
  /** `RELAY_ADMIN_USERNAME`; `admin` unless the operator configured another. */
  readonly username: string;
  /** `RELAY_ADMIN_SECRET`, at least 16 characters; `config.ts` enforces the length. */
  readonly secret: string;
  /** The configured admin path, also the session cookie's Path. */
  readonly adminPath: string;
  /** True when the public relay URL uses HTTPS. */
  readonly secureCookie: boolean;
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
  const expectedUsername = digest(options.username);
  const expectedPassword = digest(options.secret);
  const throttle = createThrottle({
    now: options.now,
    maxEntries: options.maxTrackedClients ?? DEFAULT_MAX_TRACKED_CLIENTS,
  });
  /** Digest of the bearer token -> absolute expiry; insertion order is LRU order. */
  const sessions = new Map<string, number>();

  function pruneSessions(at: number): void {
    for (const [key, expiresAt] of sessions) {
      if (expiresAt <= at) sessions.delete(key);
    }
  }

  function cookie(token: string, maxAgeSeconds: number): string {
    const secure = options.secureCookie ? "; Secure" : "";
    return `${COOKIE_NAME}=${token}; Path=${options.adminPath}; Max-Age=${maxAgeSeconds}; HttpOnly; SameSite=Strict${secure}`;
  }

  function denied(client: string): AdminAuthDenied {
    throttle.recordFailure(client);
    const blockedFor = throttle.blockedMs(client);
    return blockedFor > 0
      ? { allowed: false, reason: "throttled", retryAfterMs: blockedFor }
      : { allowed: false, reason: "credentials" };
  }

  return {
    check(headers, clientIp) {
      const token = sessionToken(headers.cookie);
      if (token !== null) {
        const key = digest(token).toString("hex");
        const expiresAt = sessions.get(key);
        if (expiresAt !== undefined && expiresAt > options.now()) {
          sessions.delete(key);
          sessions.set(key, expiresAt);
          return { allowed: true, method: "session" };
        }
        sessions.delete(key);
      }

      const presented = basicCredentials(headers.authorization);
      if (presented === null) return { allowed: false, reason: "credentials" };
      const client = ipGroup(clientIp);
      // A correct credential always works, even from a blocked address: a flood
      // of wrong guesses must never lock the operator out of the relay.
      if (credentialsMatch(presented.username, presented.password, expectedUsername, expectedPassword)) {
        throttle.clear(client);
        return { allowed: true, method: "basic" };
      }
      return denied(client);
    },

    login(username, password, clientIp) {
      const client = ipGroup(clientIp);
      if (!credentialsMatch(username, password, expectedUsername, expectedPassword)) return denied(client);
      throttle.clear(client);
      const at = options.now();
      pruneSessions(at);
      while (sessions.size >= MAX_SESSIONS) {
        const oldest = sessions.keys().next();
        if (oldest.done === true) break;
        sessions.delete(oldest.value);
      }
      const token = encodeBase64Url(randomBytes(32));
      sessions.set(digest(token).toString("hex"), at + ADMIN_SESSION_TTL_MS);
      return { allowed: true, cookie: cookie(token, ADMIN_SESSION_TTL_MS / 1000) };
    },

    logout(headers) {
      const token = sessionToken(headers.cookie);
      if (token !== null) sessions.delete(digest(token).toString("hex"));
      return cookie("", 0);
    },

    get trackedClients() {
      return throttle.size;
    },
  };
}

/** Hash both halves either way, so a wrong user name does not skip the password comparison. */
function credentialsMatch(username: string, password: string, expectedUsername: Buffer, expectedPassword: Buffer): boolean {
  const usernameMatches = timingSafeEqual(digest(username), expectedUsername);
  const passwordMatches = timingSafeEqual(digest(password), expectedPassword);
  return usernameMatches && passwordMatches;
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/** Split a Basic credential at its first colon; the password itself may contain colons. */
function basicCredentials(header: string | undefined): { username: string; password: string } | null {
  if (header === undefined) return null;
  const match = BASIC.exec(header.trim());
  const encoded = match?.[1];
  if (encoded === undefined) return null;
  const decoded = Buffer.from(encoded, "base64").toString("utf8");
  const separator = decoded.indexOf(":");
  if (separator < 0) return null;
  return { username: decoded.slice(0, separator), password: decoded.slice(separator + 1) };
}

/** Read only our own cookie; malformed or foreign cookies do not count as password failures. */
function sessionToken(header: string | undefined): string | null {
  if (header === undefined) return null;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0 || part.slice(0, separator).trim() !== COOKIE_NAME) continue;
    const value = part.slice(separator + 1).trim();
    return SESSION_TOKEN.test(value) ? value : null;
  }
  return null;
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
