import type { RelayLogLevel } from "../config.js";

/*
 * Structured JSON logs (detailed design §2.10): one object per line, metadata
 * only. A field whose name is sensitive is replaced before anything is written,
 * so a call site that passes a request body or an authorization header by
 * accident still cannot leak it. Request bodies, frames and vault contents are
 * never passed in the first place.
 */

/** Field names whose value must never reach a log line (§2.10). */
export const REDACTED_FIELDS = [
  "authorization",
  "cookie",
  "set-cookie",
  "password",
  "oldpassword",
  "newpassword",
  "setupcode",
  "accesstoken",
  "refreshtoken",
  "body",
  "wrapper",
  "wrapped",
] as const;

/** What a redacted field is replaced with. */
export const REDACTED = "[redacted]";

/** One HTTP request: what the operator needs, never a header or a body. */
export interface RequestLog {
  readonly requestId: string;
  readonly method: string;
  readonly path: string;
  readonly status: number;
  readonly durationMs: number;
}

export interface RelayLogger {
  info(record: Readonly<Record<string, unknown>>): void;
  warn(record: Readonly<Record<string, unknown>>): void;
  error(record: Readonly<Record<string, unknown>>): void;
  request(record: RequestLog): void;
}

/** Levels from quietest to loudest; `silent` turns the logger off entirely. */
const LEVEL_ORDER: readonly RelayLogLevel[] = ["trace", "debug", "info", "warn", "error", "fatal"];

/**
 * Replace every sensitive field, at any depth, with `[redacted]`. Arrays keep
 * their shape. Anything that is not an object is returned unchanged.
 */
export function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => redact(entry));
  if (value === null || typeof value !== "object") return value;
  const redacted: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    redacted[key] = isSensitiveField(key) ? REDACTED : redact(entry);
  }
  return redacted;
}

/** `Authorization` and `authorization` are the same field. */
export function isSensitiveField(name: string): boolean {
  return (REDACTED_FIELDS as readonly string[]).includes(name.trim().toLowerCase());
}

/** One JSON line per record, on stdout, in the shape the operator's tooling wants. */
export function createRelayLogger(
  level: RelayLogLevel,
  write: (line: string) => void = (line) => {
    process.stdout.write(line);
  },
  now: () => number = Date.now,
): RelayLogger {
  function emit(at: "info" | "warn" | "error", record: Readonly<Record<string, unknown>>): void {
    if (!writesAt(level, at)) return;
    write(`${JSON.stringify(redact({ time: new Date(now()).toISOString(), level: at, ...record }))}\n`);
  }

  return {
    info: (record) => emit("info", record),
    warn: (record) => emit("warn", record),
    error: (record) => emit("error", record),
    request(record) {
      emit("info", { event: "request", ...record });
    },
  };
}

/** A logger that writes nothing, for a test or an embedding host. */
export const SILENT_LOGGER: RelayLogger = {
  info(): void {},
  warn(): void {},
  error(): void {},
  request(): void {},
};

function writesAt(configured: RelayLogLevel, at: "info" | "warn" | "error"): boolean {
  if (configured === "silent") return false;
  return LEVEL_ORDER.indexOf(at) >= LEVEL_ORDER.indexOf(configured);
}
