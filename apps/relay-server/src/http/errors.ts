import type { RelayErrorBody, RelayErrorCode } from "@pi-harbor/shared/relay";

/** `RelayErrorBody.message` is at most this long in the shared schema. */
const MESSAGE_MAX_LENGTH = 512;

export interface RelayHttpErrorInit {
  readonly status: number;
  readonly code: RelayErrorCode;
  readonly message: string;
  /** Sent as `Retry-After`; only the rate limits set it. */
  readonly retryAfterMs?: number;
  readonly cause?: unknown;
}

/**
 * A failure the handler already knows how to describe (detailed design §2.4).
 * Anything else that escapes a handler is a defect: it becomes an opaque
 * `RELAY_INTERNAL` that carries only the request id.
 */
export class RelayHttpError extends Error {
  readonly status: number;
  readonly code: RelayErrorCode;
  readonly retryAfterMs: number | undefined;

  constructor(init: RelayHttpErrorInit) {
    super(
      init.message.length > MESSAGE_MAX_LENGTH ? init.message.slice(0, MESSAGE_MAX_LENGTH) : init.message,
      init.cause === undefined ? undefined : { cause: init.cause },
    );
    this.name = "RelayHttpError";
    this.status = init.status;
    this.code = init.code;
    this.retryAfterMs = init.retryAfterMs;
  }

  /** The body to write. `requestId` is set only on `RELAY_INTERNAL`. */
  toErrorBody(requestId?: string): RelayErrorBody {
    return requestId === undefined
      ? { code: this.code, message: this.message }
      : { code: this.code, message: this.message, requestId };
  }

  /** `Retry-After` counts whole seconds and never says zero. */
  get retryAfterSeconds(): number | undefined {
    return this.retryAfterMs === undefined ? undefined : Math.max(1, Math.ceil(this.retryAfterMs / 1000));
  }
}

export function isRelayHttpError(value: unknown): value is RelayHttpError {
  return value instanceof RelayHttpError;
}

export function badRequest(message: string): RelayHttpError {
  return new RelayHttpError({ status: 400, code: "RELAY_BAD_REQUEST", message });
}

export function authRequired(message: string): RelayHttpError {
  return new RelayHttpError({ status: 401, code: "RELAY_AUTH_REQUIRED", message });
}

export function setupCodeRequired(message: string): RelayHttpError {
  return new RelayHttpError({ status: 401, code: "RELAY_SETUP_CODE_REQUIRED", message });
}

export function forbidden(code: RelayErrorCode, message: string): RelayHttpError {
  return new RelayHttpError({ status: 403, code, message });
}

export function notFound(message: string): RelayHttpError {
  return new RelayHttpError({ status: 404, code: "RELAY_NOT_FOUND", message });
}

export function rateLimited(code: "RELAY_RATE_LIMITED" | "LEDGER_RATE_LIMITED", message: string, retryAfterMs: number): RelayHttpError {
  return new RelayHttpError({ status: 429, code, message, retryAfterMs });
}
