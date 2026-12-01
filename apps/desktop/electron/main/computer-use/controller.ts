/**
 * NDJSON client for the native computer-use controller (ADR 0352 §11.2).
 *
 * One process serves the whole app: only one set of synthetic events can be in
 * flight at a time, so calls are serialized and the controller is a singleton.
 * The protocol is line-delimited JSON with `{id, result}` / `{id, error}`.
 */

import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";

export type ControllerCapabilities = {
  capture: boolean;
  syntheticInput: boolean;
  accessibility: boolean;
  perWindowCapture: boolean;
};

export type ControllerInfo = {
  protocol: number;
  platform: string;
  capabilities: ControllerCapabilities;
};

export type InitResult = ControllerInfo;

type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

/** A child that speaks the protocol; `spawn` is injected in tests. */
export type ControllerChild = {
  stdin: { write(chunk: string): unknown };
  stdout: EventEmitter;
  stderr?: EventEmitter;
  kill?(signal?: string): unknown;
  on(event: string, handler: (...args: unknown[]) => void): unknown;
};

export type ComputerControllerOptions = {
  /** Absolute path to the helper binary, or null when this build has none. */
  binaryPath: () => string | null;
  spawnImpl?: (path: string) => ControllerChild;
  /** Per-call budget; the helper itself answers in well under a second. */
  timeoutMs?: number;
  log?: (line: string) => void;
};

function protocolError(code: string, message: string, hint?: string): Error {
  return Object.assign(new Error(message), { code, ...(hint ? { hint } : {}) });
}

export class ComputerController {
  private child: ControllerChild | null = null;
  private buffer = "";
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private queue: (() => void)[] = [];
  private busy = false;
  private info: ControllerInfo | null = null;
  private readonly options: ComputerControllerOptions;

  constructor(options: ComputerControllerOptions) {
    this.options = options;
  }

  /** `platform` is `"fixture"` when the helper is the deterministic test desk. */
  status(): { ready: boolean; platform: string | null; fixture: boolean; capabilities: ControllerCapabilities | null } {
    return {
      ready: this.info !== null,
      platform: this.info?.platform ?? null,
      fixture: this.info?.platform === "fixture",
      capabilities: this.info?.capabilities ?? null,
    };
  }

  /**
   * Start the helper and complete the handshake once. A helper that is not
   * installed is not an error here: the tool turns that into `COMPUTER_DISABLED`.
   */
  async ensureReady(): Promise<ControllerInfo> {
    if (this.info) return this.info;
    const result = await this.call<InitResult>("cu.init", {});
    this.info = result;
    return result;
  }

  /**
   * Serialized call: one request on the wire at a time. An idle client writes
   * immediately, so a caller that answers as soon as it reads stdin sees the
   * request in the same tick.
   */
  call<T>(method: string, params: unknown, timeoutMs?: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const start = () => {
        this.busy = true;
        this.send<T>(method, params, timeoutMs)
          .then(resolve, reject)
          .finally(() => {
            this.busy = false;
            this.queue.shift()?.();
          });
      };
      if (this.busy) this.queue.push(start);
      else start();
    });
  }

  private send<T>(method: string, params: unknown, timeoutMs?: number): Promise<T> {
    const binary = this.options.binaryPath();
    if (!binary) {
      return Promise.reject(
        protocolError("COMPUTER_DISABLED", "Computer use is not installed in this build."),
      );
    }
    const id = this.nextId++;
    const budget = timeoutMs ?? this.options.timeoutMs ?? 5_000;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        // The helper blocks on the same line forever when a native call hangs;
        // dropping the process is the only way back to a known state.
        this.restart();
        reject(
          protocolError(
            "COMPUTER_CONTROLLER_UNAVAILABLE",
            `computer use did not answer ${method} within ${budget}ms`,
          ),
        );
      }, budget);
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      try {
        this.ensureChild(binary).stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(
          protocolError(
            "COMPUTER_CONTROLLER_UNAVAILABLE",
            error instanceof Error ? error.message : String(error),
          ),
        );
      }
    });
  }

  private ensureChild(binary: string): ControllerChild {
    if (this.child) return this.child;
    const child = this.options.spawnImpl
      ? this.options.spawnImpl(binary)
      : // The structural subset this client uses is identical; the concrete
        // ChildProcess type only differs in its event-map overloads.
        (spawn(binary, [], { stdio: ["pipe", "pipe", "pipe"] }) as unknown as ControllerChild);
    this.child = child;
    this.buffer = "";
    child.stdout.on("data", (chunk: unknown) => this.onData(String(chunk)));
    child.stderr?.on("data", (chunk: unknown) => {
      const line = String(chunk).trim();
      if (line) this.options.log?.(line);
    });
    const close = () => this.onExit();
    child.on("exit", close);
    child.on("close", close);
    child.on("error", (error: unknown) => {
      this.options.log?.(`computer-use child error: ${String(error)}`);
      this.onExit();
    });
    return child;
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const index = this.buffer.indexOf("\n");
      if (index < 0) return;
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      this.dispatch(line);
    }
  }

  private dispatch(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      this.options.log?.(`computer-use sent a non-JSON line (${line.length} bytes)`);
      return;
    }
    if (!message || typeof message !== "object") return;
    const record = message as { id?: unknown; result?: unknown; error?: unknown };
    const id = typeof record.id === "number" ? record.id : null;
    if (id === null) return;
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (record.error && typeof record.error === "object") {
      const error = record.error as { code?: unknown; message?: unknown; hint?: unknown };
      pending.reject(
        protocolError(
          typeof error.code === "string" ? error.code : "COMPUTER_ACTION_FAILED",
          typeof error.message === "string" ? error.message : "computer use failed",
          typeof error.hint === "string" ? error.hint : undefined,
        ),
      );
      return;
    }
    pending.resolve(record.result);
  }

  private onExit(): void {
    this.child = null;
    this.info = null;
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(
        protocolError("COMPUTER_CONTROLLER_UNAVAILABLE", "the computer-use helper exited"),
      );
    }
  }

  /** Replace a hung or crashed helper; the next call starts a fresh one. */
  restart(): void {
    const child = this.child;
    this.child = null;
    this.info = null;
    try {
      child?.kill?.();
    } catch {
      // Already gone.
    }
    this.onExit();
  }

  dispose(): void {
    this.restart();
  }
}

let shared: ComputerController | null = null;

/** Process-wide controller; the tool resolves it lazily. */
export function sharedComputerController(): ComputerController | null {
  return shared;
}

export function setSharedComputerController(controller: ComputerController | null): void {
  shared = controller;
}
