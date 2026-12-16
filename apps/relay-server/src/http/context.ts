import type { IncomingHttpHeaders } from "node:http";
import type { LedgerHead, RelayDeviceState } from "@pi-harbor/shared/relay";
import type { ChallengeStore } from "../auth/challenge.js";
import type { RateLimiter } from "../auth/limiter.js";
import { type AuthContext, verifyAccessToken } from "../auth/tokens.js";
import type { RelayConfig } from "../config.js";
import type { Queryable, RelayDb } from "../db/relay-db.js";
import type { TrustCache } from "../ledger/trust-state.js";
import type { ControlCodeMailbox } from "../pairing/control-codes.js";
import type { DirectedPairingMailbox } from "../pairing/directed-pairings.js";
import type { PairingMailbox } from "../pairing/mailbox.js";
import { authRequired, forbidden } from "./errors.js";
import type { RouteParams } from "./router.js";

/**
 * One HTTP request as a route sees it (detailed design §2.4). The server decides
 * `clientIp` (honouring `RELAY_TRUST_PROXY`) and `requestId` before any route
 * runs, so a handler never reads the socket and never invents an id.
 */
export interface RelayRequest {
  readonly method: string;
  readonly pathname: string;
  readonly query: URLSearchParams;
  readonly params: RouteParams;
  readonly headers: IncomingHttpHeaders;
  /** The parsed JSON body, or `undefined` when the request had none. */
  readonly body: unknown;
  readonly clientIp: string;
  readonly requestId: string;
}

export interface RelayResponse {
  readonly status: number;
  /** JSON-encoded; `undefined` writes an empty body. */
  readonly body?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
}

/** What every handler gets: the database, the clock and the in-memory state. */
export interface RelayServices {
  readonly config: RelayConfig;
  readonly db: RelayDb;
  readonly now: () => number;
  readonly challenges: ChallengeStore;
  readonly limiter: RateLimiter;
  /**
   * The pairing mailbox (detailed design §2.7). Push events ride the device
   * long connection, so the mailbox is built after the link hub and holds a
   * notifier instead of the hub itself.
   */
  readonly pairings: PairingMailbox;
  readonly controlCodes: ControlCodeMailbox;
  /**
   * The directed pairing inbox (account and devices design 2026-12-15 §§5-6):
   * short-lived, account-scoped, and readable only by the two devices it names.
   */
  readonly directedPairings: DirectedPairingMailbox;
  /**
   * The folded trust chain, per account (detailed design §2.6 step 6). Every
   * append is checked against it before it is written, and the recovery key in
   * force comes from it.
   */
  readonly trust: TrustCache;
  /**
   * Timestamps of recent vault writes per account (§2.9): at most 120 a minute.
   * In memory on purpose — a relay restart resetting the window is harmless.
   */
  readonly vaultWrites: Map<string, number[]>;
}

export type RelayHandler = (request: RelayRequest, services: RelayServices) => Promise<RelayResponse> | RelayResponse;

/** `active` requires a device the trust chain has admitted (detailed design §2.4). */
export type TrustRequirement = "any" | "active";

const BEARER = /^Bearer +([A-Za-z0-9._~+/-]+=*)$/;

/**
 * The caller's device, or the failure the client must see. `blocked` and
 * `disabled` are 403 because the client has to say why; everything else about
 * a token is 401 and one message, so a probe learns nothing.
 */
export async function requireDevice(
  services: RelayServices,
  request: RelayRequest,
  trust: TrustRequirement = "any",
): Promise<AuthContext> {
  const token = bearerToken(request.headers.authorization);
  if (token === null) throw authRequired("a bearer access token is required");
  const result = await verifyAccessToken(services.db, token, services.now());
  if (!result.ok) {
    if (result.reason === "device_blocked") throw forbidden("DEVICE_BLOCKED", "this device was removed from the account");
    if (result.reason === "account_disabled") throw forbidden("RELAY_ACCOUNT_DISABLED", "this account is disabled");
    throw authRequired("the access token is not valid");
  }
  if (trust === "active" && result.auth.relayState !== "active") {
    throw forbidden("DEVICE_PENDING", "this device is not trusted yet");
  }
  await markSeen(services, result.auth);
  return result.auth;
}

function bearerToken(header: string | undefined): string | null {
  if (header === undefined) return null;
  const match = BEARER.exec(header.trim());
  return match?.[1] ?? null;
}

/**
 * `last_seen_at` is the fallback the presence view uses when no long connection
 * reported a state (detailed design §2.3); an authenticated request is the
 * cheapest honest signal, so every one of them refreshes it.
 */
async function markSeen(services: RelayServices, auth: AuthContext): Promise<void> {
  await services.db.query("UPDATE devices SET last_seen_at = $1 WHERE account_id = $2 AND device_id = $3", [
    services.now(),
    auth.accountId,
    auth.deviceId,
  ]);
}

/**
 * The client IP for rate limiting (detailed design §2.5). `X-Forwarded-For` is
 * read only when the operator declared a trusting proxy; the first entry is the
 * client the proxy saw. The value is used in memory only and never persisted.
 */
export function clientIp(config: RelayConfig, headers: IncomingHttpHeaders, remoteAddress: string | undefined): string {
  if (config.trustProxy) {
    const forwarded = headers["x-forwarded-for"];
    const value = Array.isArray(forwarded) ? forwarded[0] : forwarded;
    const first = value?.split(",")[0]?.trim();
    if (first !== undefined && first !== "") return first;
  }
  return remoteAddress ?? "unknown";
}

/** The one time spelling the relay writes: `Date.prototype.toISOString`. */
export function isoTimestamp(ms: number): string {
  return new Date(ms).toISOString();
}

/**
 * The chain head, or `null` before genesis (detailed design §2.4). It answers
 * "has this account written its trust root yet", which login, refresh and the
 * ledger endpoints all ask.
 */
export async function ledgerHead(db: Queryable, accountId: string): Promise<LedgerHead | null> {
  const row = (
    await db.query("SELECT seq, entry_hash FROM ledger_entries WHERE account_id = $1 ORDER BY seq DESC LIMIT 1", [
      accountId,
    ])
  ).rows[0];
  return row === undefined ? null : { seq: Number(row.seq), headHash: String(row.entry_hash) };
}

/**
 * `RelayDeviceSchema` and `TokenResponseSchema` build `relayState` from a mapped
 * array of literals, so TypeBox's static type collapses that one field to `never`
 * although the schema itself validates `pending`, `active` and `blocked`. This is
 * the single conversion for it; the route tests re-check real responses against
 * the schema, so the schema stays the authority.
 */
export function wireRelayState(state: RelayDeviceState): never {
  return state as never;
}
