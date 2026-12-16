import { resolve } from "node:path";
import Type from "typebox";
import * as Value from "typebox/value";

/** `RELAY_LOG_LEVEL` values. No level prints a redacted field. */
export const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"] as const;
export type RelayLogLevel = (typeof LOG_LEVELS)[number];

export interface RelayListenAddress {
  readonly host: string;
  readonly port: number;
}

/** The relay's validated configuration (detailed design §2.2). */
export interface RelayConfig {
  /**
   * The origin of `RELAY_PUBLIC_URL`. It is the `relayOrigin` that every
   * signed statement binds (design appendix D).
   */
  readonly publicOrigin: string;
  readonly dataDir: string;
  /** `RELAY_DATABASE_URL`: the PostgreSQL connection (postgres:// or postgresql://). */
  readonly databaseUrl: string;
  readonly listen: RelayListenAddress;
  /** Take the client IP from `X-Forwarded-For`. */
  readonly trustProxy: boolean;
  /** Open `POST /v1/auth/register`. */
  readonly openSignup: boolean;
  readonly auditRetentionDays: number;
  readonly vaultMaxObjectBytes: number;
  readonly vaultMaxAccountBytes: number;
  /** Development mode: allows a non-loopback listen address and `http://`. */
  readonly dev: boolean;
  readonly logLevel: RelayLogLevel;
  /** The one operator account allowed to sign in to the admin pages. */
  readonly adminUsername: string;
  /**
   * `RELAY_ADMIN_SECRET`, the administrator password. `null` — the variable
   * unset or empty — leaves the whole admin surface answering 404, so a relay
   * deployed without it is never exposed by accident.
   */
  readonly adminSecret: string | null;
  /** Where the admin pages live: `RELAY_ADMIN_PATH`, `/admin` by default. */
  readonly adminPath: string;
}

/** The configuration was refused; `issues` names every variable at fault. */
export class RelayConfigError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[], options?: ErrorOptions) {
    const list = issues.map((issue) => `\n  - ${issue}`).join("");
    super(`invalid relay configuration${list}`, options);
    this.name = "RelayConfigError";
    this.issues = issues;
  }
}

const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const KIB = 1024;
const MIB = 1024 * KIB;

/**
 * Starting limits the relay enforces (design §15; detailed design §2.14
 * item 9). They are constants rather than variables until the P6 load tests
 * show which ones operators need to tune.
 */
export const LIMITS = {
  devicesPerAccount: 16,
  pendingDevicesPerAccount: 4,
  pendingDeviceTtlMs: 24 * HOUR_MS,
  routesPerDevice: 32,
  routeOpensPerDevicePerMinute: 30,
  routeOpenAnswerTimeoutMs: 15 * SECOND_MS,
  pairingMailboxTtlMs: 5 * MINUTE_MS,
  pairingMailboxesPerAccount: 2,
  ledgerEntriesPerAccount: 1000,
  ledgerEntryMaxBytes: 8 * KIB,
  ledgerAppendsPerDevicePerHour: 20,
  vaultWritesPerAccountPerMinute: 120,
  accessTokenTtlMs: 15 * MINUTE_MS,
  refreshTokenTtlMs: 30 * DAY_MS,
  loginFailuresBeforeBackoff: 5,
  loginBackoffMaxMs: 15 * MINUTE_MS,
  ipLoginFailureWindowMs: 10 * MINUTE_MS,
  ipLoginFailuresBeforeBlock: 30,
  ipBlockMs: 15 * MINUTE_MS,
  unauthenticatedRequestsPerIpPerMinute: 60,
  challengeTtlMs: 60 * SECOND_MS,
  scryptConcurrency: 4,
  httpBodyMaxBytes: 64 * KIB,
} as const;

type RelayEnvName =
  | "RELAY_PUBLIC_URL"
  | "RELAY_DATA_DIR"
  | "RELAY_DATABASE_URL"
  | "RELAY_LISTEN"
  | "RELAY_TRUST_PROXY"
  | "RELAY_OPEN_SIGNUP"
  | "RELAY_AUDIT_RETENTION_DAYS"
  | "RELAY_VAULT_MAX_OBJECT_BYTES"
  | "RELAY_VAULT_MAX_ACCOUNT_BYTES"
  | "RELAY_DEV"
  | "RELAY_LOG_LEVEL"
  | "RELAY_ADMIN_USERNAME"
  | "RELAY_ADMIN_SECRET"
  | "RELAY_ADMIN_PATH";

const FORMATS = {
  text: { schema: Type.String({ minLength: 1 }), rule: "must not be empty" },
  flag: { schema: Type.String({ pattern: "^[01]$" }), rule: "must be 0 or 1" },
  integer: { schema: Type.String({ pattern: "^[0-9]{1,16}$" }), rule: "must be a decimal integer" },
  logLevel: {
    schema: Type.String({ pattern: `^(?:${LOG_LEVELS.join("|")})$` }),
    rule: `must be one of ${LOG_LEVELS.join(", ")}`,
  },
  // The rule never repeats the value: a secret pasted by mistake must not
  // reach the log through a configuration error.
  secret: { schema: Type.String({ minLength: 16, maxLength: 4096 }), rule: "must be at least 16 characters" },
  username: {
    schema: Type.String({ pattern: "^[A-Za-z0-9._@-]{1,64}$" }),
    rule: "must be 1 to 64 characters from [A-Za-z0-9._@-]",
  },
  path: {
    schema: Type.String({ pattern: "^(?:/[A-Za-z0-9._~-]+)+$" }),
    rule: "must be an absolute path of segments from [A-Za-z0-9._~-] and must not end with a slash",
  },
};

interface VariableSpec {
  readonly format: keyof typeof FORMATS;
  /** Used when the variable is unset or empty; no fallback means required. */
  readonly fallback?: string;
  /** Unset or empty is allowed; the feature the variable configures is then off. */
  readonly optional?: boolean;
}

const VARIABLES: { readonly [Name in RelayEnvName]: VariableSpec } = {
  RELAY_DATABASE_URL: { format: "text" },
  RELAY_PUBLIC_URL: { format: "text" },
  RELAY_DATA_DIR: { format: "text", fallback: "/data" },
  RELAY_LISTEN: { format: "text", fallback: "127.0.0.1:8787" },
  RELAY_TRUST_PROXY: { format: "flag", fallback: "0" },
  RELAY_OPEN_SIGNUP: { format: "flag", fallback: "0" },
  RELAY_AUDIT_RETENTION_DAYS: { format: "integer", fallback: "30" },
  RELAY_VAULT_MAX_OBJECT_BYTES: { format: "integer", fallback: String(1 * MIB) },
  RELAY_VAULT_MAX_ACCOUNT_BYTES: { format: "integer", fallback: String(64 * MIB) },
  RELAY_DEV: { format: "flag", fallback: "0" },
  RELAY_LOG_LEVEL: { format: "logLevel", fallback: "info" },
  RELAY_ADMIN_USERNAME: { format: "username", fallback: "admin" },
  RELAY_ADMIN_SECRET: { format: "secret", optional: true },
  RELAY_ADMIN_PATH: { format: "path", fallback: "/admin" },
};

/**
 * Validate the relay's environment once, at start. Every problem is reported
 * together. Issues never repeat a value, so a credential pasted into a URL
 * does not reach the log.
 */
export function loadRelayConfig(env: NodeJS.ProcessEnv = process.env): RelayConfig {
  const issues: string[] = [];
  const read = (name: RelayEnvName) => readVariable(env, name, issues);

  const dev = read("RELAY_DEV") === "1";
  const publicOrigin = parsePublicUrl(read("RELAY_PUBLIC_URL"), dev, issues);
  const listen = parseListen(read("RELAY_LISTEN"), dev, issues);
  const dataDir = read("RELAY_DATA_DIR");
  const databaseUrl = parseDatabaseUrl(read("RELAY_DATABASE_URL"), issues);
  const trustProxy = read("RELAY_TRUST_PROXY") === "1";
  const openSignup = read("RELAY_OPEN_SIGNUP") === "1";
  const auditRetentionDays = parseInteger("RELAY_AUDIT_RETENTION_DAYS", read, 1, 365, issues);
  const vaultMaxObjectBytes = parseInteger("RELAY_VAULT_MAX_OBJECT_BYTES", read, KIB, 16 * MIB, issues);
  const vaultMaxAccountBytes = parseInteger(
    "RELAY_VAULT_MAX_ACCOUNT_BYTES",
    read,
    1,
    Number.MAX_SAFE_INTEGER,
    issues,
  );
  if (
    vaultMaxObjectBytes !== undefined &&
    vaultMaxAccountBytes !== undefined &&
    vaultMaxAccountBytes < vaultMaxObjectBytes
  ) {
    issues.push("RELAY_VAULT_MAX_ACCOUNT_BYTES must not be smaller than RELAY_VAULT_MAX_OBJECT_BYTES");
  }
  const logLevelValue = read("RELAY_LOG_LEVEL");
  const logLevel = LOG_LEVELS.find((level) => level === logLevelValue);
  const adminUsername = read("RELAY_ADMIN_USERNAME");
  const adminSecret = read("RELAY_ADMIN_SECRET");
  const adminPath = read("RELAY_ADMIN_PATH");
  // The admin path is dispatched before the API router, so the two cannot overlap.
  if (adminPath !== undefined && (adminPath === "/v1" || adminPath.startsWith("/v1/"))) {
    issues.push("RELAY_ADMIN_PATH must not start with /v1");
  }

  if (
    issues.length > 0 ||
    publicOrigin === undefined ||
    listen === undefined ||
    dataDir === undefined ||
    databaseUrl === undefined ||
    auditRetentionDays === undefined ||
    vaultMaxObjectBytes === undefined ||
    vaultMaxAccountBytes === undefined ||
    logLevel === undefined ||
    adminUsername === undefined ||
    adminPath === undefined
  ) {
    throw new RelayConfigError(issues);
  }
  return {
    publicOrigin,
    dataDir: resolve(dataDir),
    databaseUrl,
    listen,
    trustProxy,
    openSignup,
    auditRetentionDays,
    vaultMaxObjectBytes,
    vaultMaxAccountBytes,
    dev,
    logLevel,
    adminUsername,
    adminSecret: adminSecret ?? null,
    adminPath,
  };
}

function readVariable(env: NodeJS.ProcessEnv, name: RelayEnvName, issues: string[]): string | undefined {
  const { format, fallback } = VARIABLES[name];
  const raw = env[name];
  const value = raw === undefined || raw === "" ? fallback : raw;
  if (value === undefined) {
    // An optional variable turns its feature off instead of refusing to start.
    if (VARIABLES[name].optional === true) return undefined;
    issues.push(`${name} is required`);
    return undefined;
  }
  if (!Value.Check(FORMATS[format].schema, value)) {
    issues.push(`${name} ${FORMATS[format].rule}`);
    return undefined;
  }
  return value;
}

function parsePublicUrl(value: string | undefined, dev: boolean, issues: string[]): string | undefined {
  if (value === undefined) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    issues.push("RELAY_PUBLIC_URL must be an absolute URL");
    return undefined;
  }
  const before = issues.length;
  if (url.protocol === "http:") {
    if (!dev && !isLoopbackHost(url.hostname)) {
      issues.push("RELAY_PUBLIC_URL must use https:// unless its host is a loopback address or RELAY_DEV=1");
    }
  } else if (url.protocol !== "https:") {
    issues.push("RELAY_PUBLIC_URL must use https://");
  }
  if (url.username !== "" || url.password !== "") {
    issues.push("RELAY_PUBLIC_URL must not contain credentials");
  }
  // Only the origin is signed, so a path would be dropped without notice.
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "") {
    issues.push("RELAY_PUBLIC_URL must be an origin without a path, query or fragment");
  }
  return issues.length === before ? url.origin : undefined;
}

/**
 * `RELAY_DATABASE_URL` is a `postgres://` / `postgresql://` URL with a host
 * and a database name. The issues never repeat the value: a URL may carry a
 * password.
 */
function parseDatabaseUrl(value: string | undefined, issues: string[]): string | undefined {
  if (value === undefined) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    issues.push("RELAY_DATABASE_URL must be an absolute postgres:// or postgresql:// URL");
    return undefined;
  }
  const before = issues.length;
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    issues.push("RELAY_DATABASE_URL must use postgres:// or postgresql://");
  }
  if (url.hostname === "") {
    issues.push("RELAY_DATABASE_URL must name a host");
  }
  if (url.pathname === "" || url.pathname === "/") {
    issues.push("RELAY_DATABASE_URL must name a database");
  }
  return issues.length === before ? value : undefined;
}

const LISTEN_PATTERN = /^(?:\[([0-9A-Fa-f:.]+)\]|([^:[\]]+)):([0-9]{1,5})$/;

function parseListen(value: string | undefined, dev: boolean, issues: string[]): RelayListenAddress | undefined {
  if (value === undefined) return undefined;
  const match = LISTEN_PATTERN.exec(value);
  const host = match?.[1] ?? match?.[2];
  const port = Number(match?.[3]);
  if (host === undefined || !Number.isInteger(port) || port < 1 || port > 65535) {
    issues.push("RELAY_LISTEN must be host:port with a port from 1 to 65535 (an IPv6 host in brackets)");
    return undefined;
  }
  if (!dev && !isLoopbackHost(host)) {
    issues.push("RELAY_LISTEN must be a loopback address unless RELAY_DEV=1");
    return undefined;
  }
  return { host, port };
}

function parseInteger(
  name: RelayEnvName,
  read: (name: RelayEnvName) => string | undefined,
  min: number,
  max: number,
  issues: string[],
): number | undefined {
  const value = read(name);
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    issues.push(`${name} must be an integer from ${min} to ${max}`);
    return undefined;
  }
  return parsed;
}

/** `localhost`, `127.0.0.0/8` or `::1`, with or without IPv6 brackets. */
function isLoopbackHost(host: string): boolean {
  const bare = (host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host).toLowerCase();
  return bare === "localhost" || bare === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(bare);
}

/**
 * `RELAY_DATA_DIR` on its own (detailed design §2.10). `pi-relay-admin` needs the
 * directory and nothing else, so it must not have to satisfy the checks the
 * listener has to satisfy — an operator resetting trust does not care about
 * `RELAY_PUBLIC_URL`. The default is the one `VARIABLES` gives the server.
 */
export function readRelayDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const value = env.RELAY_DATA_DIR?.trim();
  return resolve(value === undefined || value === "" ? "/data" : value);
}

/**
 * `RELAY_DATABASE_URL` on its own, for `pi-relay-admin` (detailed design
 * §2.10): the operator CLI needs the database and the data directory, not the
 * listener configuration.
 */
export function readRelayDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const value = env.RELAY_DATABASE_URL?.trim();
  if (value === undefined || value === "") {
    throw new RelayConfigError(["RELAY_DATABASE_URL is required"]);
  }
  const issues: string[] = [];
  const parsed = parseDatabaseUrl(value, issues);
  if (parsed === undefined) throw new RelayConfigError(issues);
  return parsed;
}
