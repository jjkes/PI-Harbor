import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { LINK_SUBPROTOCOL, type LinkFrame } from "@pi-harbor/shared/relay";
import { WebSocketServer } from "ws";
import { recordAudit } from "../audit/events.js";
import type { RelayConfig } from "../config.js";
import type { RelayDb } from "../db/relay-db.js";
import { type LinkConnection, createLinkConnection } from "./connection.js";
import { CLOSE_GOING_AWAY, CLOSE_NORMAL, CLOSE_POLICY, LINK_SWEEP_INTERVAL_MS, LINK_UPLOAD_LIMIT } from "./frames.js";
import { type Presence, createPresence } from "./presence.js";
import { type RouteDirectory, type RouteTable, createRouteTable } from "./routes.js";

/*
 * The device long connection endpoint (detailed design §2.8): `GET /v1/link`,
 * upgraded to `pi-relay.link.v1`. The hub owns the one copy of the online view,
 * the route table and the per-device connection map, and it runs the single
 * sweeper that drives every deadline the link has.
 */

export const LINK_PATH = "/v1/link";

/** How often the injected clock is consulted for a blocked device or a disabled account. */
const DEVICE_CHECK_INTERVAL_MS = 1_000;

export interface LinkHubOptions {
  readonly config: RelayConfig;
  readonly db: RelayDb;
  readonly now?: () => number;
}

/** Which live links a `block` reaches: one account, or one device of it. */
export interface BlockTarget {
  readonly accountId: string;
  readonly deviceId?: string;
}

export interface LinkHub {
  /** The path this hub answers an upgrade on. */
  readonly path: string;
  /** Registers the `upgrade` listener; call once, before `listen`. */
  attach(server: Server): void;
  /** Shutdown: every connection closes with 1001 and no route is replayed. */
  closeAll(): void;
  /**
   * `reset-trust`, `delete-account`: the account's devices are no longer trusted,
   * so their links end with 1001 and their routes close as `PEER_OFFLINE`.
   */
  closeAccount(accountId: string, reason: string): number;
  /**
   * `block-device`, `disable-account`: the policy path — the client sees `code` in
   * an `error` frame, then a 1008 close, and its routes close as `DEVICE_BLOCKED`.
   */
  block(code: string, target: BlockTarget): number;
  /** Shutdown: no further upgrade is accepted. */
  stopAccepting(): void;
  connectionCount(): number;
  /**
   * Deliver one server-initiated frame (a `pairing.event`) to a device's live
   * connection. `false` when that device has no ready connection; nothing is
   * queued, because both pairing ends poll the mailbox after reconnecting.
   */
  notifyDevice(accountId: string, deviceId: string, frame: LinkFrame): boolean;
  /** The route table, for the admin and debug surface. */
  readonly routes: RouteTable;
  /** One sweeper pass. The hub calls it on a timer; tests may call it directly. */
  tick(): Promise<void>;
}

export function createLinkHub(options: LinkHubOptions): LinkHub {
  const now = options.now ?? Date.now;
  const db = options.db;
  /** Every connection that has not finished yet, handshaking or ready. */
  const connections = new Set<LinkConnection>();
  /** The one live connection per device, keyed by account and then by device. */
  const sessions = new Map<string, Map<string, LinkConnection>>();

  const presence: Presence = createPresence({
    db,
    now,
    deliver(accountId, frame, exceptDeviceId) {
      const held = sessions.get(accountId);
      if (held === undefined) return;
      for (const [deviceId, session] of held) {
        if (deviceId === exceptDeviceId) continue;
        session.send(frame);
      }
    },
  });

  const directory: RouteDirectory = {
    session(accountId, deviceId) {
      return sessions.get(accountId)?.get(deviceId) ?? null;
    },
    async view(accountId, deviceId) {
      const entry = await presence.view(accountId, deviceId);
      return { online: entry.online, sharing: entry.sharing };
    },
  };
  const routes = createRouteTable({ db, now, directory });

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: LINK_UPLOAD_LIMIT,
    handleProtocols: (protocols) => (protocols.has(LINK_SUBPROTOCOL) ? LINK_SUBPROTOCOL : false),
  });

  let sweeper: NodeJS.Timeout | null = null;
  let nextDeviceCheck = 0;
  let attached = false;
  /** `false` once shutdown began: an upgrade after that would be a new long connection. */
  let accepting = true;
  /** `true` once shutdown began: link closes are no longer audited. */
  let shuttingDown = false;

  /**
   * A link came up or went away. During shutdown nothing is written: the
   * database is on its way out, and the closes are not news (design §2.10, §2.11).
   */
  async function audit(kind: "link.open" | "link.close", accountId: string, deviceId: string): Promise<void> {
    if (shuttingDown) return;
    await recordAudit(db, now(), { kind, outcome: "ok", accountId, deviceId });
  }

  async function register(session: LinkConnection): Promise<void> {
    const held = sessions.get(session.accountId);
    const previous = held?.get(session.deviceId);
    // One live connection per device: the newer one wins, the older says 1000.
    if (previous !== undefined && previous !== session) previous.close(CLOSE_NORMAL, "superseded by a newer connection");
    if (held === undefined) {
      const created = new Map<string, LinkConnection>();
      created.set(session.deviceId, session);
      sessions.set(session.accountId, created);
    } else {
      held.set(session.deviceId, session);
    }
    await audit("link.open", session.accountId, session.deviceId);
  }

  /** `true` when this session was still the device's current connection. */
  function unregister(session: LinkConnection): boolean {
    const held = sessions.get(session.accountId);
    if (held?.get(session.deviceId) !== session) return false;
    held.delete(session.deviceId);
    if (held.size === 0) sessions.delete(session.accountId);
    return true;
  }

  /** The live links a `block` or a `closeAccount` reaches. */
  function affected(target: BlockTarget): LinkConnection[] {
    const reached: LinkConnection[] = [];
    for (const connection of connections) {
      if (connection.accountId !== target.accountId) continue;
      if (target.deviceId !== undefined && connection.deviceId !== target.deviceId) continue;
      reached.push(connection);
    }
    return reached;
  }

  function notifyDevice(accountId: string, deviceId: string, frame: LinkFrame): boolean {
    const session = sessions.get(accountId)?.get(deviceId);
    if (session === undefined) return false;
    session.send(frame);
    return true;
  }

  function accept(socket: import("ws").WebSocket): void {
    const connection = createLinkConnection(socket, {
      config: options.config,
      db,
      now,
      presence,
      routes,
      register,
      unregister,
      released: async (session) => {
        connections.delete(session);
        // A connection that never authenticated has no account to file under.
        if (session.accountId !== "" && session.deviceId !== "") {
          await audit("link.close", session.accountId, session.deviceId);
        }
      },
    });
    connections.add(connection);
  }

  /** A device removed, blocked or under a disabled account may not hold a link. */
  async function checkDevices(): Promise<void> {
    for (const connection of connections) {
      if (!connection.ready) continue;
      const row = (
        await db.query(
          `SELECT d.relay_state, a.status AS account_status
           FROM devices d JOIN accounts a ON a.id = d.account_id
           WHERE d.account_id = $1 AND d.device_id = $2`,
          [connection.accountId, connection.deviceId],
        )
      ).rows[0];
      if (row === undefined || String(row.relay_state) === "blocked") {
        connection.block("DEVICE_BLOCKED");
        continue;
      }
      if (String(row.account_status) === "disabled") connection.block("RELAY_ACCOUNT_DISABLED");
    }
  }

  async function tick(): Promise<void> {
    const at = now();
    for (const connection of connections) connection.tick(at);
    await routes.sweep(at);
    if (at >= nextDeviceCheck) {
      nextDeviceCheck = at + DEVICE_CHECK_INTERVAL_MS;
      await checkDevices();
    }
  }

  function offersLinkProtocol(request: IncomingMessage): boolean {
    const header = request.headers["sec-websocket-protocol"];
    const value = Array.isArray(header) ? header.join(",") : header;
    if (value === undefined) return false;
    return value.split(",").some((entry) => entry.trim() === LINK_SUBPROTOCOL);
  }

  function refuse(socket: Duplex, status: number, reason: string): void {
    // No `Sec-WebSocket-Accept`, so a client cannot mistake this for a handshake.
    socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  }

  function onUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (!accepting) {
      // The relay is going away: a long connection now would outlive the database.
      refuse(socket, 503, "Service Unavailable");
      return;
    }
    let pathname: string;
    try {
      pathname = new URL(request.url ?? "/", "http://relay.invalid").pathname;
    } catch {
      refuse(socket, 400, "Bad Request");
      return;
    }
    if (request.method !== "GET" || pathname !== LINK_PATH) {
      refuse(socket, 404, "Not Found");
      return;
    }
    if (!offersLinkProtocol(request)) {
      // A link without the subprotocol is a client that speaks something else.
      refuse(socket, 400, "Bad Request");
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      accept(ws);
    });
  }

  return {
    path: LINK_PATH,
    notifyDevice,
    routes,
    closeAccount(accountId: string, reason: string): number {
      const reached = affected({ accountId });
      for (const connection of reached) connection.close(CLOSE_GOING_AWAY, reason);
      return reached.length;
    },
    block(code: string, target: BlockTarget): number {
      const reached = affected(target);
      for (const connection of reached) connection.block(code);
      return reached.length;
    },
    stopAccepting(): void {
      accepting = false;
    },
    attach(server: Server): void {
      if (attached) return;
      attached = true;
      server.on("upgrade", onUpgrade);
      sweeper = setInterval(() => {
        void tick().catch((error) => {
          process.emitWarning(`the link sweeper failed: ${String(error)}`);
        });
      }, LINK_SWEEP_INTERVAL_MS);
      // The sweeper must never be the reason the process stays alive.
      sweeper.unref();
    },
    closeAll(): void {
      // From here on nothing is audited and no route is settled: the caller is
      // about to shut the database down (detailed design §2.11).
      shuttingDown = true;
      routes.shutdown();
      if (sweeper !== null) {
        clearInterval(sweeper);
        sweeper = null;
      }
      for (const connection of [...connections]) connection.close(CLOSE_GOING_AWAY, "the relay is shutting down");
      connections.clear();
      sessions.clear();
    },
    connectionCount(): number {
      return connections.size;
    },
    tick,
  };
}
