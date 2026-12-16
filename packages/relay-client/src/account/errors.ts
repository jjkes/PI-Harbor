import { type RelayErrorBody, RelayErrorBodySchema, RELAY_ERROR_CODES, type RelayErrorCode } from "@pi-harbor/shared/relay";
import * as Value from "typebox/value";

/**
 * Client-side failures. They are deliberately namespaced so they can never be
 * confused with a code the relay sent (detailed design §2.4): the relay's
 * `{ code, message }` is passed through untouched.
 */
export const RELAY_CLIENT_ERROR_CODES = {
  /** The request never produced an HTTP response. */
  unreachable: "RELAY_CLIENT_UNREACHABLE",
  /** The request exceeded the per-request timeout. */
  timeout: "RELAY_CLIENT_TIMEOUT",
  /** The account client does not implement this part of the design yet. */
  unsupported: "RELAY_CLIENT_UNSUPPORTED",
} as const;
export type RelayClientErrorCode = (typeof RELAY_CLIENT_ERROR_CODES)[keyof typeof RELAY_CLIENT_ERROR_CODES];

/**
 * Why a body did not match the shared schema. Main logs this marker so a relay
 * that drifted from `packages/shared/src/relay/http.ts` is diagnosable without
 * guessing from a generic `RELAY_BAD_REQUEST`.
 */
export type RelayErrorMarker = "invalid_request" | "invalid_response";

export interface RelayErrorInit {
  code: string;
  message: string;
  httpStatus?: number | undefined;
  retryAfterMs?: number | undefined;
  requestId?: string | undefined;
  marker?: RelayErrorMarker | undefined;
  /** The fold's failure reason, for `LEDGER_INVALID` (detailed design §3.4). */
  reason?: string | undefined;
  cause?: unknown;
}

const KNOWN_CODES: ReadonlySet<string> = new Set(RELAY_ERROR_CODES);

/** Narrow a code the relay sent to the `pi-relay.v1` set. */
export function isRelayErrorCode(code: string): code is RelayErrorCode {
  return KNOWN_CODES.has(code);
}

/**
 * A relay failure, or a client-side failure expressed in the same shape.
 * `message` is the relay's own text (or a client description) and is never
 * rewritten: the UI maps `code` to localized copy (detailed design §7.7).
 */
export class RelayError extends Error {
  readonly code: string;
  readonly httpStatus: number | undefined;
  readonly retryAfterMs: number | undefined;
  readonly requestId: string | undefined;
  readonly marker: RelayErrorMarker | undefined;
  readonly reason: string | undefined;
  /** True when `code` is one of the relay's `pi-relay.v1` codes. */
  readonly fromRelay: boolean;

  constructor(init: RelayErrorInit) {
    super(init.message, init.cause === undefined ? undefined : { cause: init.cause });
    this.name = "RelayError";
    this.code = init.code;
    this.httpStatus = init.httpStatus;
    this.retryAfterMs = init.retryAfterMs;
    this.requestId = init.requestId;
    this.marker = init.marker;
    this.reason = init.reason;
    this.fromRelay = isRelayErrorCode(init.code);
  }
}

/** True for anything the account client throws as a relay or client failure. */
export function isRelayError(value: unknown): value is RelayError {
  return value instanceof RelayError;
}

/**
 * An operation that the current account state does not allow, for example
 * `completeGenesis()` after the ledger already has a genesis entry.
 */
export class AccountStateError extends Error {
  readonly state: string;
  readonly operation: string;

  constructor(operation: string, state: string) {
    super(`${operation} is not available in state ${state}`);
    this.name = "AccountStateError";
    this.operation = operation;
    this.state = state;
  }
}

/** The longest diagnostic detail the UI shows; longer server text is clipped. */
const MAX_ERROR_DETAIL_CHARS = 240;

/**
 * One diagnostic line for the "details" line shown under the localized copy.
 *
 * A relay origin is reduced to `<url>` so the build-time relay address never
 * reaches the UI, and whitespace is collapsed so a multi-line diagnostic cannot
 * break the layout. Tokens and secrets are never part of a RelayError.
 */
export function relayErrorDetail(error: unknown): string | null {
  const clip = (value: string): string => {
    const line = value.replace(/\s+/g, " ").replace(/https?:\/\/\S+/gi, "<url>").trim();
    return line.length > MAX_ERROR_DETAIL_CHARS ? `${line.slice(0, MAX_ERROR_DETAIL_CHARS - 3)}...` : line;
  };
  if (error instanceof RelayError) {
    const parts: string[] = [error.code];
    if (error.httpStatus !== undefined) parts.push(`HTTP ${error.httpStatus}`);
    if (error.reason !== undefined) parts.push(error.reason);
    if (error.message.length > 0) parts.push(error.message);
    const cause: unknown = error.cause;
    if (cause instanceof Error && cause.message.length > 0) {
      parts.push(`cause: ${cause.name}: ${cause.message}`);
    } else if (typeof cause === "string" && cause.length > 0) {
      parts.push(`cause: ${cause}`);
    }
    if (error.requestId !== undefined) parts.push(`request ${error.requestId}`);
    const line = clip(parts.join(" · "));
    return line.length > 0 ? line : null;
  }
  if (error instanceof AccountStateError) return clip(error.message);
  if (error instanceof Error) return clip(`${error.name}: ${error.message}`);
  if (error === null || error === undefined) return null;
  const line = clip(String(error));
  return line.length > 0 ? line : null;
}

/**
 * `Retry-After` in delta-seconds (RFC 9110 §10.2.3). The HTTP-date form is not
 * produced by the relay, so an unparsable value is reported as absent.
 */
export function retryAfterMsOf(response: Pick<Response, "headers">): number | undefined {
  const raw = response.headers.get("retry-after");
  if (raw === null) return undefined;
  const seconds = Number(raw.trim());
  if (!Number.isFinite(seconds) || seconds < 0) return undefined;
  return Math.round(seconds * 1000);
}

/**
 * Map a failed response plus its already-parsed body to a `RelayError`. A body
 * that matches `RelayErrorBodySchema` is kept verbatim; anything else is a
 * malformed response and carries the `invalid_response` marker.
 */
export function toRelayError(response: Pick<Response, "status" | "headers">, body: unknown): RelayError {
  const retryAfterMs = retryAfterMsOf(response);
  if (Value.Check(RelayErrorBodySchema, body)) {
    const failure: RelayErrorBody = body;
    return new RelayError({
      code: failure.code,
      message: failure.message,
      httpStatus: response.status,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      ...(failure.requestId === undefined ? {} : { requestId: failure.requestId }),
    });
  }
  return new RelayError({
    code: "RELAY_BAD_REQUEST",
    message: `relay answered HTTP ${response.status} without a readable error body`,
    httpStatus: response.status,
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    marker: "invalid_response",
  });
}

/** A request body the account client built that does not match the contract. */
export function invalidRequest(detail: string): RelayError {
  return new RelayError({ code: "RELAY_BAD_REQUEST", message: detail, marker: "invalid_request" });
}

/** A response body that does not match the shared schema. */
export function invalidResponse(detail: string, httpStatus: number): RelayError {
  return new RelayError({
    code: "RELAY_BAD_REQUEST",
    message: `relay response does not match the pi-relay.v1 schema: ${detail}`,
    httpStatus,
    marker: "invalid_response",
  });
}
