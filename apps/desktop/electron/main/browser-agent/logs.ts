/**
 * Browser console and network logs on disk (ADR 0353 section 7.3).
 *
 * The point of writing them out is cost, not durability: a page can emit
 * thousands of lines, and inlining them in every tool result is the most
 * expensive thing the browser tool can do. The agent reads a path, a count, and
 * a preview, then uses its own `Read`/`Grep` tools against the file.
 *
 * One message per line, with tabs and newlines escaped, so `Grep` semantics stay
 * line-based even for multi-line stack traces.
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { join } from "node:path";

export type ConsoleLevel = "log" | "info" | "warn" | "error" | "debug";

export type ConsoleMessage = {
  type: string;
  text: string;
  timestamp: number;
};

export type NetworkLogEntry = {
  method: string;
  url: string;
  status?: number;
  mimeType?: string;
  size?: number;
  durationMs?: number;
  failed?: string;
  type?: string;
};

export type ConsoleLogPage = {
  path: string;
  totalLines: number;
  preview: string[];
  since: number;
  lines: string[];
  rotated: boolean;
};

export type NetworkLogPage = {
  path: string;
  totalLines: number;
  preview: NetworkLogEntry[];
  since: number;
  entries: NetworkLogEntry[];
  rotated: boolean;
};

export type BrowserLogOptions = {
  /** Console log rotation threshold, in bytes. */
  consoleMaxBytes?: number;
  /** Network log rotation threshold, in bytes. */
  networkMaxBytes?: number;
  /** Bounds for one page of results. */
  maxPageLines?: number;
};

const DEFAULT_OPTIONS: Required<BrowserLogOptions> = {
  consoleMaxBytes: 2 * 1024 * 1024,
  networkMaxBytes: 4 * 1024 * 1024,
  maxPageLines: 200,
};

const PREVIEW_LINES = 3;

/** Escape the separators so one message never spans two lines. */
export function escapeLogField(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\t/g, "\\t").replace(/\r?\n/g, "\\n");
}

/**
 * `<seq>\t<timestamp>\t<level>\t<text>`. The sequence is the cursor the model
 * passes back as `since`, so it must be stable across rotation.
 */
export function formatConsoleLine(
  sequence: number,
  message: ConsoleMessage,
): string {
  const level = normalizeLevel(message.type);
  return `${sequence}\t${message.timestamp}\t${level}\t${escapeLogField(message.text)}`;
}

export function normalizeLevel(type: string): ConsoleLevel {
  switch (type.trim().toLowerCase()) {
    case "warn":
    case "warning":
      return "warn";
    case "error":
    case "assert":
      return "error";
    case "info":
      return "info";
    case "debug":
    case "verbose":
      return "debug";
    default:
      return "log";
  }
}

/** The lines worth showing when the model has not asked for anything yet. */
export function previewConsoleLines(lines: readonly string[]): string[] {
  const interesting = lines.filter((line) => {
    const parts = line.split("\t");
    return parts[2] === "error" || parts[2] === "warn";
  });
  const source = interesting.length > 0 ? interesting : lines;
  return source.slice(-PREVIEW_LINES);
}

/** Requests worth surfacing: failures first, then slow, then the tail. */
export function previewNetworkEntries(
  entries: readonly NetworkLogEntry[],
): NetworkLogEntry[] {
  const failing = entries.filter(
    (entry) =>
      entry.failed !== undefined ||
      (typeof entry.status === "number" && entry.status >= 400),
  );
  if (failing.length > 0) return failing.slice(-PREVIEW_LINES);
  const slow = entries.filter(
    (entry) => typeof entry.durationMs === "number" && entry.durationMs > 1500,
  );
  if (slow.length > 0) return slow.slice(-PREVIEW_LINES);
  return entries.slice(-PREVIEW_LINES);
}

/** One append-only log with a single rotated predecessor. */
class RotatingLog {
  private readonly current: string;
  private readonly previous: string;
  private readonly maxBytes: number;
  /** Next sequence number; `-1` means "read the retained line count first". */
  private next = -1;

  constructor(directory: string, name: string, maxBytes: number) {
    this.current = join(directory, name);
    this.previous = `${this.current}.1`;
    this.maxBytes = maxBytes;
  }

  get path(): string {
    return this.current;
  }

  /**
   * The sequence for the next appended line. Seeded from the retained lines so
   * a restarted session keeps a monotonic cursor instead of reusing numbers the
   * model already saw.
   */
  sequence(): number {
    if (this.next < 0) this.next = this.readLines().lines.length;
    const value = this.next + 1;
    this.next = value;
    return value;
  }

  append(line: string): void {
    try {
      mkdirSync(join(this.current, ".."), { recursive: true });
      const size = existsSync(this.current) ? statSync(this.current).size : 0;
      if (size > 0 && size + line.length + 1 > this.maxBytes) {
        // One generation only: the predecessor is replaced, not accumulated.
        if (existsSync(this.previous)) rmSync(this.previous, { force: true });
        if (existsSync(this.current)) renameSync(this.current, this.previous);
      }
      appendFileSync(this.current, `${line}\n`);
    } catch {
      // Logging is best-effort: a full disk must not fail the browser action.
    }
  }

  /** Retained lines, oldest first, preceded by the rotated generation. */
  readLines(): { lines: string[]; rotated: boolean } {
    const read = (path: string): string[] => {
      try {
        if (!existsSync(path)) return [];
        return readFileSync(path, "utf8").split("\n").filter((line) => line.length > 0);
      } catch {
        return [];
      }
    };
    const previous = read(this.previous);
    return { lines: [...previous, ...read(this.current)], rotated: previous.length > 0 };
  }

  clear(): void {
    for (const path of [this.current, this.previous]) {
      try {
        rmSync(path, { force: true });
      } catch {
        // Nothing to clear.
      }
    }
    this.next = 0;
  }
}

/**
 * The per-session log pair. `directory` is the session scratch `browser/`
 * folder; every path returned to the model is inside it.
 */
export class BrowserSessionLogs {
  readonly console: RotatingLog;
  readonly network: RotatingLog;
  private readonly options: Required<BrowserLogOptions>;
  private readonly directory: string;

  constructor(directory: string, options: BrowserLogOptions = {}) {
    this.directory = directory;
    this.options = { ...DEFAULT_OPTIONS, ...options };
    mkdirSync(directory, { recursive: true });
    this.console = new RotatingLog(directory, "console.log", this.options.consoleMaxBytes);
    this.network = new RotatingLog(directory, "network.jsonl", this.options.networkMaxBytes);
  }

  paths(): { directory: string; console: string; network: string } {
    return {
      directory: this.directory,
      console: this.console.path,
      network: this.network.path,
    };
  }

  appendConsole(message: ConsoleMessage): void {
    // One sequence allocation per message: the line number and the cursor the
    // model receives must be the same number.
    this.console.append(formatConsoleLine(this.console.sequence(), message));
  }

  appendNetwork(entry: NetworkLogEntry): void {
    this.network.append(JSON.stringify(entry));
  }

  /**
   * Page the console log. `since` is exclusive so a caller can ask for
   * "everything after the cursor I already saw".
   */
  readConsole(input: {
    offset?: number;
    limit?: number;
    level?: "all" | ConsoleLevel;
    since?: number;
  } = {}): ConsoleLogPage {
    const { lines, rotated } = this.console.readLines();
    const level = input.level && input.level !== "all" ? input.level : null;
    const since = Math.max(0, Math.trunc(input.since ?? 0));
    const matching = lines.filter((line) => {
      const parts = line.split("\t");
      if (level !== null && parts[2] !== level) return false;
      const sequence = Number(parts[0]);
      return Number.isFinite(sequence) ? sequence > since : true;
    });
    const offset = Math.max(0, Math.trunc(input.offset ?? 0));
    const limit = Math.min(
      this.options.maxPageLines,
      Math.max(1, Math.trunc(input.limit ?? 50)),
    );
    const retained = Math.max(0, lines.length - offset);
    return {
      path: this.console.path,
      totalLines: lines.length,
      preview: previewConsoleLines(lines),
      since,
      lines: matching.slice(offset, offset + limit),
      rotated,
    };
  }

  /** Page the network log by line order; `since` is a line index. */
  readNetwork(input: {
    offset?: number;
    limit?: number;
    since?: number;
  } = {}): NetworkLogPage {
    const { lines, rotated } = this.network.readLines();
    const entries: NetworkLogEntry[] = [];
    for (const line of lines) {
      try {
        const parsed: unknown = JSON.parse(line);
        if (parsed && typeof parsed === "object") entries.push(parsed as NetworkLogEntry);
      } catch {
        // A torn final line from a crash is not a reason to hide the rest.
      }
    }
    const offset = Math.max(0, Math.trunc(input.offset ?? 0));
    const limit = Math.min(
      this.options.maxPageLines,
      Math.max(1, Math.trunc(input.limit ?? 50)),
    );
    const since = Math.max(0, Math.trunc(input.since ?? 0));
    return {
      path: this.network.path,
      totalLines: entries.length,
      preview: previewNetworkEntries(entries),
      since,
      entries: entries.slice(Math.max(offset, since), Math.max(offset, since) + limit),
      rotated,
    };
  }

  clear(): void {
    this.console.clear();
    this.network.clear();
  }
}
