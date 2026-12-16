import { LINK_ROUTE_CREDIT_BYTES, type LinkFrame } from "@pi-harbor/shared/relay";
import { recordAudit } from "../audit/events.js";
import { LIMITS } from "../config.js";
import type { RelayDb } from "../db/relay-db.js";
import {
  handshakePayload,
  isRouteId,
  LINK_HANDSHAKE_PAYLOAD_LIMIT,
  LINK_WITHDRAWAL_IDLE_MS,
  LINK_WITHDRAWAL_LIMIT,
  type RouteAcceptFrame,
  type RouteCloseFrame,
  type RouteCreditFrame,
  type RouteOpenFrame,
  type RouteRejectFrame,
} from "./frames.js";

/*
 * The relay's route table and forwarding rules (detailed design §2.8). The
 * relay is a switch: it checks the connection-level preconditions of a route,
 * forwards every frame verbatim in both directions, and enforces one credit
 * window per direction so a slow peer cannot make it buffer without bound. It
 * never parses a payload and never sees plaintext.
 */

export type RoutePurpose = "racp" | "withdrawal";
/** `direct` means the ends reached each other and the relay forwards no data. */
export type RouteState = "opening" | "open" | "direct";

/** What the route table needs from a ready long connection. */
export interface RouteSession {
  readonly accountId: string;
  readonly deviceId: string;
  /** `false` once the socket is closing or closed. */
  readonly ready: boolean;
  send(frame: LinkFrame): void;
  sendData(frame: Buffer): void;
  close(code: number, reason: string): void;
}

/** The rest of the relay the route table asks about: who is online and how the account reports itself. */
export interface RouteDirectory {
  session(accountId: string, deviceId: string): RouteSession | null;
  view(accountId: string, deviceId: string): Promise<{ readonly online: boolean; readonly sharing: boolean }>;
}

/** What a route handler tells the connection that called it. */
export type RouteOutcome =
  | { readonly kind: "ok" }
  /** The frame itself is unusable: the caller sends `error` and closes the connection. */
  | { readonly kind: "fatal"; readonly message: string };

export interface RouteEnds {
  readonly routeId: string;
  readonly opener: RouteSession;
  readonly target: RouteSession;
  readonly state: RouteState;
  readonly purpose: RoutePurpose;
}

export interface RouteStats {
  /** Data frames for a `routeId` the relay does not hold. */
  readonly unknownRoutes: number;
  /** Frames dropped because the route was not `open`, or the frame came from the wrong end. */
  readonly droppedFrames: number;
  readonly openRoutes: number;
}

export interface RouteTable {
  readonly handleOpen: (session: RouteSession, frame: RouteOpenFrame) => Promise<RouteOutcome>;
  readonly handleAccept: (session: RouteSession, frame: RouteAcceptFrame) => Promise<RouteOutcome>;
  readonly handleReject: (session: RouteSession, frame: RouteRejectFrame) => Promise<RouteOutcome>;
  readonly handleCredit: (session: RouteSession, frame: RouteCreditFrame) => Promise<RouteOutcome>;
  readonly handleClose: (session: RouteSession, frame: RouteCloseFrame) => Promise<RouteOutcome>;
  /** One binary frame, already known to be legal in size and header shape. */
  readonly forwardData: (session: RouteSession, routeId: string, frame: Buffer) => Promise<RouteOutcome>;
  /** A connection ended: every route of it is closed towards its peer. */
  readonly closeSession: (session: RouteSession, code: string) => Promise<void>;
  /** Deadlines no incoming frame can trigger: the 15 s answer and the withdrawal idle cap. */
  readonly sweep: (now: number) => Promise<void>;
  /** The two ends of an `open` or `direct` route, for the assisted-connection frames. */
  readonly ends: (routeId: string) => RouteEnds | null;
  readonly markDirect: (routeId: string, deviceId: string) => RouteOutcome;
  readonly recordP2pFailure: (routeId: string, deviceId: string, reason: string) => void;
  readonly stats: () => RouteStats;
  /**
   * The relay is going away. Closing connections still ends their routes, and
   * those closes are not audited: the database may already be closed, so a
   * write here would fail during shutdown instead of recording anything useful.
   */
  readonly shutdown: () => void;
}

interface RouteEntry {
  readonly routeId: string;
  readonly accountId: string;
  readonly opener: RouteSession;
  readonly target: RouteSession;
  readonly purpose: RoutePurpose;
  state: RouteState;
  /** The target answers within `LIMITS.routeOpenAnswerTimeoutMs` or the opener sees `PEER_OFFLINE`. */
  readonly answerDeadline: number;
  /** The last data frame on this route; a withdrawal route dies after 30 idle seconds. */
  lastDataAt: number;
  /** How much more the opener may send towards the target. */
  creditToTarget: number;
  /** How much more the target may send towards the opener. */
  creditToOpener: number;
  bytesToTarget: number;
  bytesToOpener: number;
  withdrawalBytes: number;
  /** The last `p2p.failed` reason, kept for the admin and debug surface. */
  p2pFailure: string | null;
}

export interface RouteTableOptions {
  readonly db: RelayDb;
  readonly now: () => number;
  readonly directory: RouteDirectory;
}

/** A route belongs to a device pair inside one account. */
function deviceKey(accountId: string, deviceId: string): string {
  return `${accountId}/${deviceId}`;
}

interface DeviceFacts {
  readonly relayState: string;
  readonly sharing: boolean;
}

export function createRouteTable(options: RouteTableOptions): RouteTable {
  const { db, directory } = options;
  const routes = new Map<string, RouteEntry>();
  /** Which routes each device is an end of, so the 32-route cap is a lookup. */
  const byDevice = new Map<string, Set<string>>();
  /** `route.open` timestamps per device, for the 30-per-minute cap. */
  const opens = new Map<string, number[]>();
  const counters = { unknownRoutes: 0, droppedFrames: 0 };
  /** Set by `shutdown()`: from then on a route close is not audited. */
  let shuttingDown = false;

  async function factsOf(accountId: string, deviceId: string): Promise<DeviceFacts | null> {
    const row = (
      await db.query("SELECT relay_state, sharing FROM devices WHERE account_id = $1 AND device_id = $2", [
        accountId,
        deviceId,
      ])
    ).rows[0];
    if (row === undefined) return null;
    return { relayState: String(row.relay_state), sharing: Number(row.sharing) !== 0 };
  }

  async function audit(input: {
    accountId: string;
    deviceId: string;
    peerDeviceId: string;
    routeId: string;
    bytesUp: number;
    bytesDown: number;
    kind: string;
    outcome: string;
  }): Promise<void> {
    if (shuttingDown) return;
    await recordAudit(db, options.now(), {
      kind: input.kind,
      outcome: input.outcome as "ok" | "refused",
      accountId: input.accountId,
      deviceId: input.deviceId,
      peerDeviceId: input.peerDeviceId,
      routeId: input.routeId,
      bytesUp: input.bytesUp,
      bytesDown: input.bytesDown,
    });
  }

  function index(route: RouteEntry): void {
    routes.set(route.routeId, route);
    for (const end of [route.opener, route.target]) {
      const key = deviceKey(route.accountId, end.deviceId);
      let held = byDevice.get(key);
      if (held === undefined) {
        held = new Set();
        byDevice.set(key, held);
      }
      held.add(route.routeId);
    }
  }

  /** Forget a route and write its one audit row. */
  async function settle(route: RouteEntry, kind: string, outcome: string): Promise<void> {
    routes.delete(route.routeId);
    for (const end of [route.opener, route.target]) {
      const key = deviceKey(route.accountId, end.deviceId);
      const held = byDevice.get(key);
      held?.delete(route.routeId);
      if (held !== undefined && held.size === 0) byDevice.delete(key);
    }
    await audit({
      accountId: route.accountId,
      deviceId: route.opener.deviceId,
      peerDeviceId: route.target.deviceId,
      routeId: route.routeId,
      bytesUp: route.bytesToTarget,
      bytesDown: route.bytesToOpener,
      kind,
      outcome,
    });
  }

  function holdings(accountId: string, deviceId: string): number {
    return byDevice.get(deviceKey(accountId, deviceId))?.size ?? 0;
  }

  function withinOpenRate(accountId: string, deviceId: string, at: number): boolean {
    const key = deviceKey(accountId, deviceId);
    const recent = (opens.get(key) ?? []).filter((time) => at - time < 60_000);
    if (recent.length >= LIMITS.routeOpensPerDevicePerMinute) {
      opens.set(key, recent);
      return false;
    }
    recent.push(at);
    opens.set(key, recent);
    return true;
  }

  /** One withdrawal route per device pair, in either direction. */
  function hasWithdrawal(accountId: string, opener: string, target: string): boolean {
    for (const routeId of byDevice.get(deviceKey(accountId, opener)) ?? []) {
      const route = routes.get(routeId);
      if (route === undefined || route.purpose !== "withdrawal") continue;
      const ends = [route.opener.deviceId, route.target.deviceId];
      if (ends.includes(opener) && ends.includes(target)) return true;
    }
    return false;
  }

  function senderRole(route: RouteEntry, session: RouteSession): "opener" | "target" | "none" {
    if (route.accountId !== session.accountId) return "none";
    if (route.opener.deviceId === session.deviceId) return "opener";
    if (route.target.deviceId === session.deviceId) return "target";
    return "none";
  }

  /** A device that is not an end of the route it names is a defect: its link goes. */
  function evict(session: RouteSession): RouteOutcome {
    counters.droppedFrames += 1;
    session.close(1008, "the frame names a route this device is not an end of");
    return { kind: "ok" };
  }

  function dropFrame(): RouteOutcome {
    counters.droppedFrames += 1;
    return { kind: "ok" };
  }

  /** Drain both directions with one code, then forget the route. */
  async function closeBoth(route: RouteEntry, code: string): Promise<void> {
    route.opener.send({ type: "route.close", routeId: route.routeId, code });
    route.target.send({ type: "route.close", routeId: route.routeId, code });
    await settle(route, "route.close", code);
  }

  async function rejectOpen(session: RouteSession, routeId: string, to: string, code: string): Promise<RouteOutcome> {
    session.send({ type: "route.reject", routeId, code });
    await audit({
      accountId: session.accountId,
      deviceId: session.deviceId,
      peerDeviceId: to,
      routeId,
      bytesUp: 0,
      bytesDown: 0,
      kind: "route.reject",
      outcome: code,
    });
    return { kind: "ok" };
  }

  async function handleOpen(session: RouteSession, frame: RouteOpenFrame): Promise<RouteOutcome> {
    // 1. The frame must be usable before any rule looks at the account.
    if (!isRouteId(frame.routeId)) return { kind: "fatal", message: "route.open routeId is not 16 bytes" };
    const hs1 = handshakePayload(frame.hs1);
    if (hs1 === null) return { kind: "fatal", message: "route.open hs1 is not canonical base64url" };
    if (hs1.byteLength > LINK_HANDSHAKE_PAYLOAD_LIMIT) {
      return { kind: "fatal", message: `route.open hs1 is at most ${LINK_HANDSHAKE_PAYLOAD_LIMIT} bytes` };
    }
    const purpose: RoutePurpose = frame.purpose ?? "racp";
    const at = options.now();
    const opener = await factsOf(session.accountId, session.deviceId);
    const target = await factsOf(session.accountId, frame.to);
    // 2. Both ends trust the account, and the relay has admitted both devices.
    if (opener === null || opener.relayState !== "active" || target === null || target.relayState !== "active") {
      return rejectOpen(session, frame.routeId, frame.to, "PEER_UNTRUSTED");
    }
    // 3. The target holds a ready long connection right now.
    const targetSession = directory.session(session.accountId, frame.to);
    if (targetSession === null) return rejectOpen(session, frame.routeId, frame.to, "PEER_OFFLINE");
    // 4. Both ends report sharing; a withdrawal skips only the opener, which is
    // taking its own consent back (detailed design §2.8).
    if (purpose !== "withdrawal" && !(await directory.view(session.accountId, session.deviceId)).sharing) {
      return rejectOpen(session, frame.routeId, frame.to, "PEER_NOT_SHARING");
    }
    if (!(await directory.view(session.accountId, frame.to)).sharing) {
      return rejectOpen(session, frame.routeId, frame.to, "PEER_NOT_SHARING");
    }
    // 5. Both ends under the concurrency cap, the opener under the open rate,
    // and one withdrawal route per pair.
    if (
      holdings(session.accountId, session.deviceId) >= LIMITS.routesPerDevice ||
      holdings(session.accountId, frame.to) >= LIMITS.routesPerDevice
    ) {
      return rejectOpen(session, frame.routeId, frame.to, "ROUTE_LIMIT");
    }
    if (purpose === "withdrawal" && hasWithdrawal(session.accountId, session.deviceId, frame.to)) {
      return rejectOpen(session, frame.routeId, frame.to, "ROUTE_LIMIT");
    }
    if (!withinOpenRate(session.accountId, session.deviceId, at)) {
      return rejectOpen(session, frame.routeId, frame.to, "ROUTE_LIMIT");
    }
    // 6. A live route already owns this id.
    if (routes.has(frame.routeId)) return rejectOpen(session, frame.routeId, frame.to, "E2E_REPLAY");

    const route: RouteEntry = {
      routeId: frame.routeId,
      accountId: session.accountId,
      opener: session,
      target: targetSession,
      purpose,
      state: "opening",
      answerDeadline: at + LIMITS.routeOpenAnswerTimeoutMs,
      lastDataAt: at,
      creditToTarget: LINK_ROUTE_CREDIT_BYTES,
      creditToOpener: LINK_ROUTE_CREDIT_BYTES,
      bytesToTarget: 0,
      bytesToOpener: 0,
      withdrawalBytes: 0,
      p2pFailure: null,
    };
    index(route);
    targetSession.send({ type: "route.incoming", routeId: frame.routeId, from: session.deviceId, hs1: frame.hs1, purpose });
    return { kind: "ok" };
  }

  async function handleAccept(session: RouteSession, frame: RouteAcceptFrame): Promise<RouteOutcome> {
    const route = routes.get(frame.routeId);
    if (route === undefined) {
      counters.unknownRoutes += 1;
      return dropFrame();
    }
    const role = senderRole(route, session);
    if (role === "none") return evict(session);
    // Only the called end answers, and only once.
    if (role !== "target") return dropFrame();
    if (route.state !== "opening") return dropFrame();
    route.state = "open";
    route.lastDataAt = options.now();
    route.opener.send({ type: "route.accept", routeId: frame.routeId, hs2: frame.hs2 });
    return { kind: "ok" };
  }

  async function handleReject(session: RouteSession, frame: RouteRejectFrame): Promise<RouteOutcome> {
    const route = routes.get(frame.routeId);
    if (route === undefined) {
      counters.unknownRoutes += 1;
      return dropFrame();
    }
    const role = senderRole(route, session);
    if (role === "none") return evict(session);
    if (role !== "target") return dropFrame();
    if (route.state !== "opening") return dropFrame();
    route.opener.send({ type: "route.reject", routeId: frame.routeId, code: frame.code });
    await settle(route, "route.reject", frame.code);
    return { kind: "ok" };
  }

  async function handleCredit(session: RouteSession, frame: RouteCreditFrame): Promise<RouteOutcome> {
    const route = routes.get(frame.routeId);
    if (route === undefined) {
      counters.unknownRoutes += 1;
      return dropFrame();
    }
    const role = senderRole(route, session);
    if (role === "none") return evict(session);
    if (route.state === "opening") return dropFrame();
    // The end that receives data grants room for the direction towards itself.
    const granted = role === "target" ? route.creditToTarget + frame.bytes : route.creditToOpener + frame.bytes;
    if (granted > LINK_ROUTE_CREDIT_BYTES) {
      await closeBoth(route, "ROUTE_CREDIT_EXCEEDED");
      return { kind: "ok" };
    }
    if (role === "target") route.creditToTarget = granted;
    else route.creditToOpener = granted;
    // The sender's record layer has its own window; the credit only helps if
    // the peer receives it.
    const peer = role === "opener" ? route.target : route.opener;
    peer.send(frame);
    return { kind: "ok" };
  }

  async function handleClose(session: RouteSession, frame: RouteCloseFrame): Promise<RouteOutcome> {
    const route = routes.get(frame.routeId);
    if (route === undefined) {
      counters.unknownRoutes += 1;
      return dropFrame();
    }
    const role = senderRole(route, session);
    if (role === "none") return evict(session);
    const peer = role === "opener" ? route.target : route.opener;
    peer.send({ type: "route.close", routeId: frame.routeId, code: frame.code });
    await settle(route, "route.close", frame.code);
    return { kind: "ok" };
  }

  async function forwardData(session: RouteSession, routeId: string, frame: Buffer): Promise<RouteOutcome> {
    const route = routes.get(routeId);
    if (route === undefined) {
      counters.unknownRoutes += 1;
      return dropFrame();
    }
    const role = senderRole(route, session);
    if (role === "none") return evict(session);
    // `opening` has no agreed keys yet; `direct` means the bytes go around the relay.
    if (route.state !== "open") return dropFrame();
    const bytes = frame.byteLength;
    const budget = role === "opener" ? route.creditToTarget : route.creditToOpener;
    if (bytes > budget) {
      await closeBoth(route, "ROUTE_CREDIT_EXCEEDED");
      return { kind: "ok" };
    }
    if (role === "opener") {
      route.creditToTarget -= bytes;
      route.bytesToTarget += bytes;
    } else {
      route.creditToOpener -= bytes;
      route.bytesToOpener += bytes;
    }
    if (route.purpose === "withdrawal") {
      route.withdrawalBytes += bytes;
      if (route.withdrawalBytes > LINK_WITHDRAWAL_LIMIT) {
        await closeBoth(route, "ROUTE_CREDIT_EXCEEDED");
        return { kind: "ok" };
      }
    }
    route.lastDataAt = options.now();
    const peer = role === "opener" ? route.target : route.opener;
    // Verbatim: the same bytes, in the same order, without a rewrite or a copy.
    peer.sendData(frame);
    return { kind: "ok" };
  }

  async function closeSession(session: RouteSession, code: string): Promise<void> {
    for (const route of [...routes.values()]) {
      const role = senderRole(route, session);
      if (role === "none") continue;
      const peer = role === "opener" ? route.target : route.opener;
      peer.send({ type: "route.close", routeId: route.routeId, code });
      await settle(route, "route.close", code);
    }
  }

  async function sweep(now: number): Promise<void> {
    for (const route of [...routes.values()]) {
      if (route.state === "opening" && now >= route.answerDeadline) {
        route.opener.send({ type: "route.reject", routeId: route.routeId, code: "PEER_OFFLINE" });
        await settle(route, "route.reject", "PEER_OFFLINE");
        continue;
      }
      if (route.purpose === "withdrawal" && route.state === "open" && now - route.lastDataAt >= LINK_WITHDRAWAL_IDLE_MS) {
        await closeBoth(route, "ROUTE_LIMIT");
      }
    }
  }

  return {
    handleOpen,
    handleAccept,
    handleReject,
    handleCredit,
    handleClose,
    forwardData,
    closeSession,
    sweep,
    ends(routeId) {
      const route = routes.get(routeId);
      if (route === undefined) return null;
      return {
        routeId: route.routeId,
        opener: route.opener,
        target: route.target,
        state: route.state,
        purpose: route.purpose,
      };
    },
    markDirect(routeId, deviceId) {
      const route = routes.get(routeId);
      if (route === undefined) {
        counters.unknownRoutes += 1;
        return dropFrame();
      }
      if (route.opener.deviceId !== deviceId && route.target.deviceId !== deviceId) {
        return { kind: "ok" };
      }
      if (route.state === "open") route.state = "direct";
      return { kind: "ok" };
    },
    recordP2pFailure(routeId, deviceId, reason) {
      const route = routes.get(routeId);
      if (route === undefined) return;
      if (route.opener.deviceId !== deviceId && route.target.deviceId !== deviceId) return;
      // No state change: the relayed route keeps working, the reason is for debug only.
      route.p2pFailure = reason.slice(0, 64);
    },
    stats() {
      return { ...counters, openRoutes: routes.size };
    },
    shutdown() {
      shuttingDown = true;
    },
  };
}
