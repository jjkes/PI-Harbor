import { RelayOriginSchema } from "@pi-harbor/shared/relay";
import type { Static, TSchema } from "typebox";
import * as Value from "typebox/value";
import { invalidResponse, RELAY_CLIENT_ERROR_CODES, RelayError, toRelayError } from "./errors.js";

/** Detailed design §3.6: a single request times out after 15 seconds. */
export const RELAY_REQUEST_TIMEOUT_MS = 15_000;

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface RelayTransportOptions {
  /** The relay's origin; every path is resolved against it (design §2.2). */
  relayOrigin: string;
  /** Injected for tests; defaults to the global `fetch`. */
  fetch?: FetchLike;
  timeoutMs?: number;
  /** The access token to attach to authenticated requests, if any. */
  accessToken?: () => string | null;
  /**
   * Called once after a 401 on an authenticated request. Returning a token
   * retries the request once; returning `null` fails it. The token manager
   * single-flights the refresh behind this hook (detailed design §3.6).
   */
  onUnauthorized?: () => Promise<string | null>;
}

export interface RelayRequest<T extends TSchema> {
  method: "GET" | "PUT" | "POST" | "PATCH" | "DELETE";
  /** Path plus query string, starting with `/`. */
  path: string;
  body?: unknown;
  auth?: boolean;
  response: T;
}

export interface RelayVoidRequest {
  method: "GET" | "PUT" | "POST" | "PATCH" | "DELETE";
  path: string;
  body?: unknown;
  auth?: boolean;
}

/**
 * JSON over HTTP against one relay.
 *
 * Every response is checked against the shared schema before the caller sees
 * it: a body that does not match `pi-relay.v1` becomes
 * `RELAY_BAD_REQUEST` with the `invalid_response` marker instead of flowing
 * into the account state (detailed design §3.6). The transport stays
 * platform-neutral: `fetch` is injected, and no Node module is imported.
 */
export class RelayTransport {
  readonly relayOrigin: string;
  readonly timeoutMs: number;
  private readonly fetchImpl: FetchLike;
  private readonly accessToken: () => string | null;
  private readonly onUnauthorized: (() => Promise<string | null>) | undefined;

  constructor(options: RelayTransportOptions) {
    if (!Value.Check(RelayOriginSchema, options.relayOrigin)) {
      throw new RelayError({
        code: "RELAY_BAD_REQUEST",
        message: "relayOrigin must be an origin such as https://relay.example.com",
      });
    }
    this.relayOrigin = options.relayOrigin;
    this.timeoutMs = options.timeoutMs ?? RELAY_REQUEST_TIMEOUT_MS;
    this.fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.accessToken = options.accessToken ?? (() => null);
    this.onUnauthorized = options.onUnauthorized;
  }

  /** Send a request whose body is validated against `response`. */
  async json<T extends TSchema>(request: RelayRequest<T>): Promise<Static<T>> {
    const { response, body } = await this.exchange(request, 0);
    if (body === null) {
      throw invalidResponse("expected a JSON body", response.status);
    }
    if (!Value.Check(request.response, body)) {
      throw invalidResponse(`path ${request.path}`, response.status);
    }
    return body;
  }

  /** Send a request with no response body (`204`, or a `200` the caller ignores). */
  async void(request: RelayVoidRequest): Promise<void> {
    await this.exchange(request, 0);
  }

  private async exchange(
    request: RelayRequest<TSchema> | RelayVoidRequest,
    attempt: number,
  ): Promise<{ response: Response; body: unknown }> {
    const token = request.auth === true ? this.accessToken() : null;
    const response = await this.send(request, token);
    const body = await readJson(response);

    if (response.status === 401 && request.auth === true && attempt === 0 && this.onUnauthorized !== undefined) {
      const renewed = await this.onUnauthorized();
      if (renewed !== null) return this.exchange(request, 1);
    }
    if (!response.ok) throw toRelayError(response, body);
    return { response, body };
  }

  private async send(request: RelayRequest<TSchema> | RelayVoidRequest, token: string | null): Promise<Response> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (request.body !== undefined) headers["content-type"] = "application/json";
    if (token !== null) headers.authorization = `Bearer ${token}`;

    try {
      return await this.fetchImpl(`${this.relayOrigin}${request.path}`, {
        method: request.method,
        headers,
        ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const timedOut =
        error instanceof DOMException && (error.name === "TimeoutError" || error.name === "AbortError");
      if (timedOut) {
        throw new RelayError({
          code: RELAY_CLIENT_ERROR_CODES.timeout,
          message: `no answer from ${this.relayOrigin} within ${this.timeoutMs} ms`,
          cause: error,
        });
      }
      throw new RelayError({
        code: RELAY_CLIENT_ERROR_CODES.unreachable,
        message: `could not reach ${this.relayOrigin}`,
        cause: error,
      });
    }
  }
}

/** `null` for an empty body or a body that is not JSON; the caller decides. */
async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text.length === 0) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}
