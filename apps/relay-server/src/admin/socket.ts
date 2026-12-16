import { chmodSync, rmSync, statSync } from "node:fs";
import { type Server, type Socket, connect, createServer } from "node:net";
import { join } from "node:path";
import { ADMIN_SOCKET_FILE, type AdminContext, type AdminResult, runAdminCommand } from "./commands.js";

/*
 * The admin socket (detailed design §2.10): a Unix socket at
 * `RELAY_DATA_DIR/admin.sock`, mode 0600, that lets `pi-relay-admin` ask the
 * running service to execute one command. The service is the executor on purpose
 * — the trust cache, the long connections and the route table live in this
 * process, and a command that changed the database behind their back would leave
 * all three stale until a restart.
 *
 * The protocol is one JSON line in, one JSON line out, one command per
 * connection: nothing is pipelined, so a half-written command cannot be confused
 * with the next one.
 */

/** Only the owner may connect (§2.10). */
export const ADMIN_SOCKET_MODE = 0o600;

/** A command line is a few short arguments; anything longer is not ours. */
const ADMIN_LINE_MAX_BYTES = 4 * 1024;

/** A client that connects and says nothing must not hold the socket open. */
const ADMIN_SOCKET_IDLE_MS = 10_000;

export interface AdminRequest {
  readonly command: string;
  readonly args: readonly string[];
}

/** The reply is the command's outcome: what the CLI prints. */
export type AdminReply = AdminResult;

export interface AdminSocket {
  readonly path: string;
  /** Binds and starts answering; rejects when another relay already holds the socket. */
  listen(): Promise<void>;
  /** Idempotent: stops answering and removes the socket file. */
  close(): Promise<void>;
}

export interface AdminSocketOptions {
  readonly dataDir: string;
  readonly context: AdminContext;
  /** Defaults to `dataDir/admin.sock`; a test may shorten a long path. */
  readonly socketPath?: string;
}

/**
 * Serve the admin socket for a running relay. `listen` removes a socket file left
 * behind by a relay that died, but refuses when a live relay answers on it: two
 * relays sharing one data directory is a configuration mistake, not something to
 * paper over by stealing the socket.
 */
export function createAdminSocket(options: AdminSocketOptions): AdminSocket {
  const path = options.socketPath ?? join(options.dataDir, ADMIN_SOCKET_FILE);
  const open = new Set<Socket>();
  let server: Server | null = null;
  let closing: Promise<void> | null = null;

  async function execute(line: string): Promise<AdminReply> {
    let request: AdminRequest;
    try {
      request = parseRequest(line);
    } catch (error) {
      return { ok: false, lines: [`无法解析的命令：${messageOf(error)}`] };
    }
    try {
      return await runAdminCommand(options.context, request.command, request.args);
    } catch (error) {
      // A failed command is reported, never echoed with the values it carried.
      return { ok: false, lines: [`命令执行失败：${messageOf(error)}`] };
    }
  }

  function accept(socket: Socket): void {
    open.add(socket);
    let buffered = "";
    let answered = false;
    const answer = (reply: AdminReply): void => {
      if (answered) return;
      answered = true;
      socket.end(`${JSON.stringify(reply)}\n`);
    };
    socket.setEncoding("utf8");
    socket.setTimeout(ADMIN_SOCKET_IDLE_MS, () => socket.destroy());
    socket.on("data", (chunk: string) => {
      if (answered) return;
      buffered += chunk;
      if (Buffer.byteLength(buffered, "utf8") > ADMIN_LINE_MAX_BYTES) {
        answer({ ok: false, lines: ["命令过长"] });
        return;
      }
      const end = buffered.indexOf("\n");
      if (end < 0) return;
      // One command per connection: claim the answer slot before awaiting so a
      // second line can never run a second command.
      answered = true;
      const line = buffered.slice(0, end);
      void execute(line).then((reply) => {
        if (!socket.destroyed) socket.end(`${JSON.stringify(reply)}\n`);
      });
    });
    socket.on("close", () => open.delete(socket));
    socket.on("error", () => socket.destroy());
  }

  return {
    path,
    async listen(): Promise<void> {
      await removeStaleSocket(path);
      const created = createServer(accept);
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => {
          created.off("listening", onListening);
          reject(error);
        };
        const onListening = () => {
          created.off("error", onError);
          resolve();
        };
        created.once("error", onError);
        created.once("listening", onListening);
        created.listen(path);
      });
      // Between `bind` and this call the file has the umask's mode; narrowing it
      // immediately keeps the window as small as the API allows.
      chmodSync(path, ADMIN_SOCKET_MODE);
      server = created;
    },
    close(): Promise<void> {
      if (closing !== null) return closing;
      const current = server;
      server = null;
      for (const socket of open) socket.destroy();
      open.clear();
      closing =
        current === null
          ? Promise.resolve()
          : new Promise<void>((resolve) => {
              current.close(() => {
                rmSync(path, { force: true });
                resolve();
              });
            });
      return closing;
    },
  };
}

/**
 * Send one command to a running relay and read its one reply. `null` means no
 * relay answered — there is no socket, or nobody is listening on it — which is
 * the CLI's cue to open the database itself.
 */
export async function sendAdminCommand(socketPath: string, request: AdminRequest): Promise<AdminReply | null> {
  const socket = connect(socketPath);
  return await new Promise<AdminReply | null>((resolve, reject) => {
    let buffered = "";
    let settled = false;
    const settle = (value: AdminReply | null, error?: Error): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (error === undefined) resolve(value);
      else reject(error);
    };
    socket.setEncoding("utf8");
    socket.once("connect", () => {
      socket.write(`${JSON.stringify({ command: request.command, args: [...request.args] })}\n`);
    });
    socket.on("data", (chunk: string) => {
      buffered += chunk;
      const end = buffered.indexOf("\n");
      if (end < 0) return;
      try {
        settle(parseReply(buffered.slice(0, end)));
      } catch (error) {
        settle(null, error instanceof Error ? error : new Error(String(error)));
      }
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      // No socket file, or a file nobody listens on: the relay is not running.
      if (error.code === "ENOENT" || error.code === "ECONNREFUSED") settle(null);
      else settle(null, error);
    });
    socket.once("close", () => {
      settle(null, new Error("the relay closed the admin socket before answering"));
    });
    socket.setTimeout(ADMIN_SOCKET_IDLE_MS, () => {
      settle(null, new Error("the relay did not answer the admin command"));
    });
  });
}

/**
 * A socket file whose relay is gone would make `bind` fail forever, so it is
 * removed — but only after proving nobody answers on it.
 */
async function removeStaleSocket(path: string): Promise<void> {
  try {
    statSync(path);
  } catch {
    return;
  }
  const answered = await new Promise<boolean>((resolve) => {
    const probe = connect(path);
    probe.once("connect", () => {
      probe.destroy();
      resolve(true);
    });
    probe.once("error", () => resolve(false));
  });
  if (answered) throw new Error(`another relay is already serving ${path}`);
  rmSync(path, { force: true });
}

function parseRequest(line: string): AdminRequest {
  const value: unknown = JSON.parse(line);
  if (typeof value !== "object" || value === null) throw new Error("the request is not an object");
  const command = Reflect.get(value, "command");
  const args = Reflect.get(value, "args") ?? [];
  if (typeof command !== "string" || command === "") throw new Error("the request has no command");
  if (!Array.isArray(args) || args.some((argument) => typeof argument !== "string")) {
    throw new Error("the request arguments are not strings");
  }
  return { command, args: args as string[] };
}

function parseReply(line: string): AdminReply {
  const value: unknown = JSON.parse(line);
  if (typeof value !== "object" || value === null) throw new Error("the reply is not an object");
  const ok = Reflect.get(value, "ok");
  const lines = Reflect.get(value, "lines");
  if (typeof ok !== "boolean" || !Array.isArray(lines)) throw new Error("the reply is not an admin reply");
  return { ok, lines: lines.map((entry) => String(entry)) };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
