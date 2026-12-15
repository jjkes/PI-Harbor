import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { AdminSync } from "../admin/commands.js";
import { createAdminSocket } from "../admin/socket.js";
import { createAdminSurface, type AdminResponse } from "../admin/surface.js";
import { AUDIT_SWEEP_INTERVAL_MS, sweepAuditRetention } from "../audit/events.js";
import { createRelayLogger, type RelayLogger } from "../audit/log.js";
import { type LinkHub, createLinkHub } from "../link/hub.js";
import { createControlCodeMailbox } from "../pairing/control-codes.js";
import { createDirectedPairingMailbox } from "../pairing/directed-pairings.js";
import { createPairingMailbox } from "../pairing/mailbox.js";
import { createChallengeStore } from "../auth/challenge.js";
import { createRateLimiter } from "../auth/limiter.js";
import { LIMITS, type RelayConfig } from "../config.js";
import type { RelayDb } from "../db/relay-db.js";
import { createTrustCache, type TrustCache } from "../ledger/trust-state.js";
import { clientIp, type RelayHandler, type RelayRequest, type RelayResponse, type RelayServices } from "./context.js";
import { isRelayHttpError, RelayHttpError } from "./errors.js";
import { createRouter, type RouteDefinition } from "./router.js";
import { AUTH_ROUTES } from "./routes-auth.js";
import { DEVICE_ROUTES } from "./routes-devices.js";
import { LEDGER_ROUTES } from "./routes-ledger.js";
import { CONTROL_CODE_ROUTES } from "./routes-control-codes.js";
import { DIRECTED_PAIRING_ROUTES } from "./routes-directed-pairings.js";
import { PAIRING_ROUTES } from "./routes-pairing.js";
import { VAULT_ROUTES, sweepIsolatedVaults } from "../vault/routes.js";

/** The routes this relay build serves (detailed design §2.4). */
export const RELAY_ROUTES: readonly RouteDefinition<RelayHandler>[] = [
  ...AUTH_ROUTES,
  ...DEVICE_ROUTES,
  ...LEDGER_ROUTES,
  ...PAIRING_ROUTES,
  ...CONTROL_CODE_ROUTES,
  ...DIRECTED_PAIRING_ROUTES,
  ...VAULT_ROUTES,
];

export interface RelayAddress {
  readonly host: string;
  readonly port: number;
}

export interface RelayServerOptions {
  readonly config: RelayConfig;
  readonly db: RelayDb;
  /** Injected clock; tests advance it by hand, production passes `Date.now`. */
  readonly now?: () => number;
  /** The SQLite file behind `db`, so the admin overview can show its size. */
  readonly dbPath?: string;
  /**
   * The trust-state cache, injectable so a test (or the admin socket) can hold
   * the same instance and invalidate one account. Defaults to a fresh cache.
   */
  readonly trust?: TrustCache;
  /**
   * The structured logger (detailed design §2.10). Defaults to one writing JSON
   * lines at `config.logLevel`; a test injects a collector to inspect them.
   */
  readonly log?: RelayLogger;
}

export interface RelayServer {
  /** `http://host:port` once listening, `config.publicOrigin` before that. */
  readonly url: string;
  listen(): Promise<RelayAddress>;
  /**
   * Runs the isolated-vault sweep once and reports how many vaults went. The
   * daily timer calls it; tests call it directly instead of waiting a day.
   */
  sweepVaults(): number;
  /**
   * Drops audit rows older than `RELAY_AUDIT_RETENTION_DAYS` and reports how many
   * went. The timer calls it on a schedule; tests call it directly (§2.10).
   */
  sweepAudit(): number;
  /** How many requests are being handled right now; shutdown waits for these. */
  pendingRequests(): number;
  /** Idempotent; waits for in-flight requests to finish. */
  close(): Promise<void>;
}

const BODY_TOO_LARGE = 413;

/** How often the pairing mailbox is swept for expiry (detailed design §2.7). */
const PAIRING_SWEEP_INTERVAL_MS = 30_000;
/** How often isolated vaults are collected (detailed design §2.9). */
const VAULT_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;
/**
 * How long shutdown waits for a request that is already running (detailed design
 * §2.11). A request that outlives it is cut off; the sockets are destroyed next.
 */
const SHUTDOWN_GRACE_MS = 10_000;

/** A timer that never keeps the process alive: shutdown waits at most this long. */
function delay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms).unref();
  });
}

/**
 * The relay's HTTP surface (detailed design §2.4): JSON in, JSON out, one
 * `requestId` per request, a 64 KiB body cap, and an error body for every
 * failure. The server owns only transport concerns; every rule lives in a route.
 */
export function createRelayServer(options: RelayServerOptions): RelayServer {
  const now = options.now ?? Date.now;
  // One structured logger per server (detailed design §2.10); a test injects one.
  const log = options.log ?? createRelayLogger(options.config.logLevel, undefined, now);
  /*
   * The link hub comes first: the pairing mailbox pushes its `pairing.event`
   * frames over the device long connection, so it needs a hub to notify.
   */
  const link: LinkHub = createLinkHub({ config: options.config, db: options.db, now });
  const trust = options.trust ?? createTrustCache(options.db);
  const services: RelayServices = {
    config: options.config,
    db: options.db,
    now,
    challenges: createChallengeStore({ now }),
    limiter: createRateLimiter({ now }),
    pairings: createPairingMailbox({
      db: options.db,
      now,
      notify: (accountId, deviceId, frame) => link.notifyDevice(accountId, deviceId, frame),
    }),
    controlCodes: createControlCodeMailbox(options.db, trust, now),
    directedPairings: createDirectedPairingMailbox(options.db, trust, now),
    trust,
    vaultWrites: new Map<string, number[]>(),
  };
  const router = createRouter<RelayHandler>(RELAY_ROUTES);
  /*
   * One set of hooks for both admin surfaces (detailed design §2.10): a command
   * run over the socket and the same action taken on the admin pages must mean
   * the same thing to the trust cache and to live long connections.
   */
  const adminSync: AdminSync = {
    invalidateTrust: (accountId) => {
      services.trust.invalidate(accountId);
    },
    closeLinks: (accountId, reason) => {
      link.closeAccount(accountId, reason);
    },
    blockLinks: (target, code) => {
      link.block(code, target);
    },
  };
  /*
   * `null` when RELAY_ADMIN_SECRET is unset: the admin pages then do not exist
   * at all, and their path falls through to the ordinary 404 (admin/surface.ts).
   */
  const admin = createAdminSurface({
    config: options.config,
    db: options.db,
    now,
    sync: adminSync,
    ...(options.dbPath === undefined ? {} : { dbPath: options.dbPath }),
  });
  /*
   * The admin socket (detailed design §2.10) runs a command in this process, so
   * the trust cache, the links and the routes change with the rows it writes.
   */
  const adminSocket = createAdminSocket({
    dataDir: options.config.dataDir,
    context: {
      db: options.db,
      now,
      dataDir: options.config.dataDir,
      sync: adminSync,
    },
  });
  let address: RelayAddress | null = null;
  let closing: Promise<void> | null = null;
  /*
   * The device long connection shares this listener: `ws` takes over the
   * `upgrade` event, so `/v1/link` never reaches the JSON handler below.
   */
  const server = createServer((request, response) => {
    void handle(request, response);
  });
  link.attach(server);
  /*
   * Requests that are running right now: shutdown lets them finish instead of
   * cutting them off mid-transaction (detailed design §2.11).
   */
  let inFlight = 0;
  let drained: (() => void) | null = null;

  function beginRequest(): void {
    inFlight += 1;
  }

  function endRequest(): void {
    inFlight -= 1;
    if (inFlight === 0 && drained !== null) {
      const resolve = drained;
      drained = null;
      resolve();
    }
  }

  /** Resolves once no request is running; the caller bounds the wait. */
  function whenIdle(): Promise<void> {
    if (inFlight === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      drained = resolve;
    });
  }

  /*
   * The mailbox's own sweeper (detailed design §2.7): every thirty seconds it
   * expires mailboxes, tells both sides, and deletes rows a day past expiry.
   * `unref` keeps the timer from holding the process open; `close()` clears it.
   */
  const pairingSweep = setInterval(() => {
    try {
      services.controlCodes.sweep();
      services.directedPairings.sweep();
      services.pairings.sweep();
    } catch (error) {
      process.emitWarning(`the pairing mailbox sweep failed: ${String(error)}`);
    }
  }, PAIRING_SWEEP_INTERVAL_MS);
  /*
   * The isolated-vault sweep (§2.9): a vault the chain does not point at and
   * nobody wrote to for thirty days is deleted, with a `vault.gc` audit row.
   */
  const vaultSweep = setInterval(() => {
    try {
      sweepIsolatedVaults(services);
    } catch (error) {
      process.emitWarning(`the vault sweep failed: ${String(error)}`);
    }
  }, VAULT_SWEEP_INTERVAL_MS);
  vaultSweep.unref();
  pairingSweep.unref();
  /*
   * Audit retention (§2.10): rows older than `RELAY_AUDIT_RETENTION_DAYS` go on a
   * schedule, so the trail cannot grow without bound.
   */
  const auditSweep = setInterval(() => {
    try {
      sweepAuditRetention(options.db.connection, now(), options.config.auditRetentionDays);
    } catch (error) {
      log.warn({ event: "audit_sweep_failed", error: String(error) });
    }
  }, AUDIT_SWEEP_INTERVAL_MS);
  auditSweep.unref();

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const requestId = randomUUID();
    const startedAt = Date.now();
    // Counted so shutdown can let this request finish instead of cutting it off.
    beginRequest();
    try {
      const url = new URL(request.url ?? "/", "http://relay.invalid");
      if (admin !== null && admin.matches(url.pathname)) {
        const result = await admin.handle({
          method: request.method ?? "GET",
          pathname: url.pathname,
          query: url.searchParams,
          headers: request.headers,
          clientIp: clientIp(options.config, request.headers, request.socket.remoteAddress),
          form: () => readFormBody(request),
        });
        writeAdmin(response, requestId, result);
        return;
      }
      const match = router.match(request.method ?? "GET", url.pathname);
      if (match === null) throw new RelayHttpError({ status: 404, code: "RELAY_NOT_FOUND", message: "no such route" });
      // A vault object arrives as raw bytes with its own cap (§2.4); everything
      // else is one JSON value inside the 64 KiB limit.
      const contentType = String(request.headers["content-type"] ?? "");
      const rawBytes = OCTET_STREAM.test(contentType);
      const body = await readBody(
        request,
        rawBytes ? options.config.vaultMaxObjectBytes : LIMITS.httpBodyMaxBytes,
        rawBytes,
      );
      const context: RelayRequest = {
        method: request.method ?? "GET",
        pathname: url.pathname,
        query: url.searchParams,
        params: match.params,
        headers: request.headers,
        body,
        clientIp: clientIp(options.config, request.headers, request.socket.remoteAddress),
        requestId,
      };
      const result = await match.value(context, services);
      write(response, requestId, result.status, result.body, result.headers);
    } catch (error) {
      writeFailure(response, requestId, error, log);
    } finally {
      endRequest();
      // Metadata only: no header, no query value and no body (detailed design §2.10).
      log.request({
        requestId,
        method: request.method ?? "GET",
        path: (request.url ?? "/").split("?")[0] ?? "/",
        status: response.statusCode,
        durationMs: Date.now() - startedAt,
      });
    }
  }

  return {
    get url(): string {
      if (address === null) return options.config.publicOrigin;
      const host = address.host === "0.0.0.0" || address.host === "::" || address.host === "" ? "127.0.0.1" : address.host;
      return `http://${host.includes(":") ? `[${host}]` : host}:${address.port}`;
    },
    sweepVaults(): number {
      return sweepIsolatedVaults(services);
    },
    sweepAudit(): number {
      return sweepAuditRetention(options.db.connection, now(), options.config.auditRetentionDays);
    },
    pendingRequests(): number {
      return inFlight;
    },
    listen(): Promise<RelayAddress> {
      // The admin socket is bound first: an operator either has both or neither.
      return adminSocket.listen().then(
        () =>
          new Promise<RelayAddress>((resolve, reject) => {
            const onError = (error: Error) => {
              server.off("listening", onListening);
              reject(error);
            };
            const onListening = () => {
              server.off("error", onError);
              const bound = server.address() as AddressInfo | null;
              if (bound === null) {
                reject(new Error("the relay server reports no listening address"));
                return;
              }
              address = { host: options.config.listen.host, port: bound.port };
              resolve(address);
            };
            server.once("error", onError);
            server.once("listening", onListening);
            server.listen({ host: options.config.listen.host, port: options.config.listen.port });
          }),
      );
    },
    close(): Promise<void> {
      if (closing !== null) return closing;
      closing = (async () => {
        // The admin socket goes first: no command may run against a database that
        // is about to close (detailed design §2.10, §2.11).
        await adminSocket.close();
        clearInterval(pairingSweep);
        clearInterval(auditSweep);
        clearInterval(vaultSweep);
        // No new long connection, and every live one closes with 1001 right now;
        // no route is replayed.
        link.stopAccepting();
        link.closeAll();
        const stopped = new Promise<void>((resolve) => {
          server.close(() => {
            resolve();
          });
        });
        // A request that is already running finishes; the wait is bounded.
        const drained = await Promise.race([
          whenIdle().then(() => true),
          delay(SHUTDOWN_GRACE_MS).then(() => false),
        ]);
        if (drained) {
          // Every socket is idle now, so `close()` reaps them and an answer that
          // was just flushed is not cut off mid-write.
          server.closeIdleConnections();
        } else {
          // A request outlived the grace period; it is cut off (detailed design §2.11).
          server.closeAllConnections();
        }
        await stopped;
        // Fold the write-ahead log back into the database file, so the caller can
        // close it — or copy it — without its -wal and -shm companions. A database
        // that is already unusable must not stop the relay from finishing its
        // shutdown; the reason is still reported.
        try {
          options.db.connection.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        } catch (error) {
          process.emitWarning(`the relay could not checkpoint the database: ${String(error)}`);
        }
      })();
      return closing;
    },
  };
}

/** A vault object upload; the only body that is not a JSON value (§2.9). */
const OCTET_STREAM = new RegExp("^application/octet-stream\\b", "i");

/**
 * One request body, read to at most `limit`. Over the cap it is refused without
 * being buffered further. `raw` keeps the bytes as they arrived (a vault
 * object); otherwise the body has to be one JSON value.
 */
async function readBody(
  request: IncomingMessage,
  limit: number,
  raw: boolean,
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buffer.byteLength;
    if (size > limit) {
      // §2.9 gives an oversized vault object its own code; a JSON body is a
      // malformed request instead.
      throw new RelayHttpError({
        status: BODY_TOO_LARGE,
        code: raw ? "VAULT_QUOTA_EXCEEDED" : "RELAY_BAD_REQUEST",
        message: raw
          ? `a vault object is at most ${limit} bytes`
          : `the request body is at most ${limit} bytes`,
      });
    }
    chunks.push(buffer);
  }
  if (size === 0) return undefined;
  if (raw) return Buffer.concat(chunks);
  const text = Buffer.concat(chunks).toString("utf8");
  try {
    return JSON.parse(text);
  } catch {
    throw new RelayHttpError({ status: 400, code: "RELAY_BAD_REQUEST", message: "the request body is not valid JSON" });
  }
}

function write(
  response: ServerResponse,
  requestId: string,
  status: number,
  body: unknown,
  headers?: Readonly<Record<string, string>>,
): void {
  // A vault object is answered as the bytes it was stored as, with its ETag in
  // the headers (§2.9); everything else is JSON.
  const binary = body instanceof Uint8Array;
  response.writeHead(status, {
    "cache-control": "no-store",
    "x-request-id": requestId,
    ...(body === undefined
      ? {}
      : { "content-type": binary ? "application/octet-stream" : "application/json; charset=utf-8" }),
    ...headers,
  });
  if (body === undefined || status === 204) {
    response.end();
    return;
  }
  response.end(binary ? body : JSON.stringify(body));
}

/**
 * A known failure keeps its status, code and (for a rate limit) `Retry-After`.
 * Anything else is a defect: the client gets a request id and nothing else, and
 * the detail goes to the log without tokens, passwords or challenge values
 * (there are none in an HTTP request body worth printing).
 */
function writeFailure(response: ServerResponse, requestId: string, error: unknown, log: RelayLogger): void {
  if (response.headersSent) {
    response.end();
    return;
  }
  if (isRelayHttpError(error)) {
    const retryAfter = error.retryAfterSeconds;
    write(
      response,
      requestId,
      error.status,
      error.status === 500 ? error.toErrorBody(requestId) : error.toErrorBody(),
      retryAfter === undefined ? undefined : { "retry-after": String(retryAfter) },
    );
    return;
  }
  const detail = error instanceof Error ? `${error.name}: ${error.message}` : "not an Error";
  log.error({ event: "request_failed", requestId, detail });
  write(response, requestId, 500, { code: "RELAY_INTERNAL", message: "the relay failed to handle the request", requestId });
}

/** An admin form body is at most this large; the forms carry a few short fields. */
const ADMIN_FORM_MAX_BYTES = 8 * 1024;

/**
 * The `application/x-www-form-urlencoded` body of an admin `POST`. `/v1` keeps
 * its JSON-only reader; only the admin forms parse this way.
 */
async function readFormBody(request: IncomingMessage): Promise<URLSearchParams> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buffer.byteLength;
    if (size > ADMIN_FORM_MAX_BYTES) {
      throw new RelayHttpError({
        status: BODY_TOO_LARGE,
        code: "RELAY_BAD_REQUEST",
        message: `the admin form body is at most ${ADMIN_FORM_MAX_BYTES} bytes`,
      });
    }
    chunks.push(buffer);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

/** An admin response is HTML with its own headers, which carry its security policy. */
function writeAdmin(response: ServerResponse, requestId: string, result: AdminResponse): void {
  response.writeHead(result.status, {
    "cache-control": "no-store",
    "x-request-id": requestId,
    ...(result.body === "" ? {} : { "content-type": "text/html; charset=utf-8" }),
    ...result.headers,
  });
  response.end(result.body);
}
