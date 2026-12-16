import { randomBytes } from "node:crypto";
import { type LinkFrame, SIGNING_CONTEXTS } from "@pi-harbor/shared/relay";
import type { RawData, WebSocket } from "ws";
import { verifyAccessToken } from "../auth/tokens.js";
import { verifySignature } from "../auth/verify.js";
import { encodeBase64Url } from "../base64url.js";
import type { RelayConfig } from "../config.js";
import type { RelayDb } from "../db/relay-db.js";
import { isoTimestamp } from "../http/context.js";
import {
  BAD_FRAME_CODE,
  CLOSE_GOING_AWAY,
  CLOSE_NORMAL,
  CLOSE_POLICY,
  CLOSE_TOO_LARGE,
  CLOSE_TRY_AGAIN,
  encodeFrame,
  errorFrame,
  LINK_BINARY_LIMIT,
  LINK_BUFFERED_LIMIT,
  LINK_HANDSHAKE_TIMEOUT_MS,
  LINK_JSON_LIMIT,
  LINK_PING_INTERVAL_MS,
  LINK_SILENCE_TIMEOUT_MS,
  parseFrame,
  readDataFrame,
} from "./frames.js";
import { handleP2pFrame } from "./p2p.js";
import type { Presence } from "./presence.js";
import type { RouteOutcome, RouteSession, RouteTable } from "./routes.js";

/*
 * One device long connection: the handshake of detailed design §2.8, then the
 * dispatch of every frame the device may send. The connection owns its own
 * deadlines; the hub calls `tick` from its sweeper, so the whole link shares one
 * timer and every deadline is read from the injected clock.
 */

export type LinkPhase = "handshake" | "authenticating" | "ready" | "closed";

/** A ready long connection, as the route table, presence and p2p code see it. */
export interface LinkSession extends RouteSession {
  readonly phase: LinkPhase;
  tick(now: number): void;
  /** The device row or the account stopped being usable; close with `DEVICE_BLOCKED`. */
  block(code: string): void;
}

export interface LinkConnection extends LinkSession {
  /** Frames dropped because their header was not a data frame. */
  readonly droppedFrames: number;
}

export interface LinkConnectionDeps {
  readonly config: RelayConfig;
  readonly db: RelayDb;
  readonly now: () => number;
  readonly presence: Presence;
  readonly routes: RouteTable;
  /** Records the session as the device's one live connection, evicting the previous one. */
  readonly register: (session: LinkConnection) => Promise<void>;
  /** `true` when this session was still the device's current one. */
  readonly unregister: (session: LinkConnection) => boolean;
  readonly released: (session: LinkConnection) => Promise<void>;
}

interface PendingAuth {
  readonly accountId: string;
  readonly deviceId: string;
  readonly nonce: string;
}

const NO_DEVICE = "";

export function createLinkConnection(socket: WebSocket, deps: LinkConnectionDeps): LinkConnection {
  const db = deps.db;

  let phase: LinkPhase = "handshake";
  let accountId = NO_DEVICE;
  let deviceId = NO_DEVICE;
  let pending: PendingAuth | null = null;
  let deadline = deps.now() + LINK_HANDSHAKE_TIMEOUT_MS;
  let lastSeen = deps.now();
  let lastPing = deps.now();
  /** Which code the peer sees when this connection's routes close. */
  let teardownCode = "PEER_OFFLINE";
  let droppedFrames = 0;
  let finished = false;
  /**
   * Frames are processed strictly in arrival order even though database work
   * is asynchronous: a frame waits for the previous one to finish.
   */
  let queue: Promise<void> = Promise.resolve();

  const session: LinkConnection = {
    get accountId() {
      return accountId;
    },
    get deviceId() {
      return deviceId;
    },
    get ready() {
      return phase === "ready";
    },
    get phase() {
      return phase;
    },
    get droppedFrames() {
      return droppedFrames;
    },
    send,
    sendData,
    close,
    tick,
    block,
  };

  socket.on("message", (data, isBinary) => {
    queue = queue
      .then(() => receive(data, isBinary))
      .catch((error: unknown) => {
        process.emitWarning(`the relay link failed to process a frame: ${String(error)}`);
        socket.terminate();
      });
  });
  socket.on("pong", () => {
    lastSeen = deps.now();
  });
  socket.on("error", () => {
    // `ws` reports protocol failures here; the close event that follows does the cleanup.
    socket.terminate();
  });
  socket.on("close", () => {
    void finish();
  });

  function send(frame: LinkFrame): void {
    if (socket.readyState !== socket.OPEN) return;
    socket.send(encodeFrame(frame));
    guardBuffer();
  }

  function sendData(frame: Buffer): void {
    if (socket.readyState !== socket.OPEN) return;
    socket.send(frame, { binary: true });
    guardBuffer();
  }

  function guardBuffer(): void {
    if (socket.bufferedAmount > LINK_BUFFERED_LIMIT) {
      close(CLOSE_TRY_AGAIN, "the send buffer is over its limit");
    }
  }

  function close(code: number, reason: string): void {
    if (socket.readyState === socket.OPEN || socket.readyState === socket.CONNECTING) {
      socket.close(code, reason.slice(0, 123));
      return;
    }
    socket.terminate();
  }

  /** The one failure path: the client sees `error`, then the connection ends. */
  function fail(code: string, message: string, closeCode: number): void {
    send(errorFrame(code, message));
    close(closeCode, code);
  }

  function block(code: string): void {
    if (phase === "closed") return;
    teardownCode = "DEVICE_BLOCKED";
    if (phase === "ready") {
      fail(code, "this device may no longer hold a link", CLOSE_POLICY);
      return;
    }
    close(CLOSE_POLICY, code);
  }

  async function finish(): Promise<void> {
    if (finished) return;
    finished = true;
    phase = "closed";
    await deps.released(session);
    // A superseded connection must not report the device offline, and its routes
    // must not take down the routes its replacement already opened: both are
    // decided by identity, not by device id.
    const current = deps.unregister(session);
    await deps.routes.closeSession(session, teardownCode);
    if (current) await deps.presence.disconnect(accountId, deviceId);
  }

  async function receive(data: RawData, isBinary: boolean): Promise<void> {
    if (phase === "closed") return;
    const frame = toBuffer(data);
    lastSeen = deps.now();
    if (isBinary) {
      if (frame.byteLength > LINK_BINARY_LIMIT) {
        close(CLOSE_TOO_LARGE, `a binary frame is at most ${LINK_BINARY_LIMIT} bytes`);
        return;
      }
      await onBinary(frame);
      return;
    }
    if (frame.byteLength > LINK_JSON_LIMIT) {
      close(CLOSE_TOO_LARGE, `a JSON frame is at most ${LINK_JSON_LIMIT} bytes`);
      return;
    }
    await onText(frame.toString("utf8"));
  }

  async function onBinary(frame: Buffer): Promise<void> {
    if (phase !== "ready") {
      fail(BAD_FRAME_CODE, "a data frame is only valid on a ready link", CLOSE_POLICY);
      return;
    }
    const routeId = readDataFrame(frame);
    if (routeId === null) {
      // Not a data frame this version defines: dropped like an unknown route.
      droppedFrames += 1;
      return;
    }
    const outcome = await deps.routes.forwardData(session, routeId, frame);
    if (outcome.kind === "fatal") fail(BAD_FRAME_CODE, outcome.message, CLOSE_POLICY);
  }

  async function onText(text: string): Promise<void> {
    const frame = parseFrame(text);
    if (frame === null) {
      fail(BAD_FRAME_CODE, "the frame is not one this protocol defines", CLOSE_POLICY);
      return;
    }
    if (phase !== "ready") {
      await onHandshakeFrame(frame);
      return;
    }
    await onReadyFrame(frame);
  }

  async function onHandshakeFrame(frame: LinkFrame): Promise<void> {
    switch (frame.type) {
      case "link.hello":
        await hello(frame.accessToken, frame.deviceId);
        return;
      case "link.auth":
        await auth(frame.sig);
        return;
      default:
        fail(
          BAD_FRAME_CODE,
          phase === "handshake" ? "link.hello is the first frame of a link" : "link.auth must follow link.challenge",
          CLOSE_POLICY,
        );
    }
  }

  async function hello(accessToken: string, claimedDeviceId: string): Promise<void> {
    if (phase !== "handshake") {
      fail(BAD_FRAME_CODE, "the link is already past link.hello", CLOSE_POLICY);
      return;
    }
    const result = await verifyAccessToken(db, accessToken, deps.now());
    if (!result.ok) {
      const code =
        result.reason === "device_blocked"
          ? "DEVICE_BLOCKED"
          : result.reason === "account_disabled"
            ? "RELAY_ACCOUNT_DISABLED"
            : "RELAY_AUTH_REQUIRED";
      fail(code, "the access token is not usable", CLOSE_POLICY);
      return;
    }
    // Only the device the token was issued to may use it: the proof below signs
    // for this device id, so a stolen token alone is never enough.
    if (result.auth.deviceId !== claimedDeviceId) {
      fail("RELAY_AUTH_REQUIRED", "the access token belongs to another device", CLOSE_POLICY);
      return;
    }
    pending = {
      accountId: result.auth.accountId,
      deviceId: result.auth.deviceId,
      nonce: encodeBase64Url(randomBytes(32)),
    };
    phase = "authenticating";
    deadline = deps.now() + LINK_HANDSHAKE_TIMEOUT_MS;
    send({ type: "link.challenge", nonce: pending.nonce });
  }

  async function auth(sig: string): Promise<void> {
    if (phase !== "authenticating" || pending === null) {
      fail(BAD_FRAME_CODE, "link.challenge must come before link.auth", CLOSE_POLICY);
      return;
    }
    const row = (
      await db.query("SELECT sign_pub, relay_state FROM devices WHERE account_id = $1 AND device_id = $2", [
        pending.accountId,
        pending.deviceId,
      ])
    ).rows[0];
    if (row === undefined || String(row.relay_state) === "blocked") {
      fail("DEVICE_BLOCKED", "this device was removed from the account", CLOSE_POLICY);
      return;
    }
    const verified = verifySignature(
      SIGNING_CONTEXTS.link,
      String(row.sign_pub),
      { relayOrigin: deps.config.publicOrigin, deviceId: pending.deviceId, nonce: pending.nonce },
      sig,
    );
    if (!verified) {
      fail("RELAY_AUTH_REQUIRED", "the link proof does not verify", CLOSE_POLICY);
      return;
    }
    const proof = pending;
    pending = null;
    accountId = proof.accountId;
    deviceId = proof.deviceId;
    phase = "ready";
    // Register first so the superseded connection is closed with 1000, then
    // report presence, then tell this device it is ready and what the account
    // currently looks like (detailed design §2.8).
    await deps.register(session);
    await deps.presence.connect(accountId, deviceId);
    send({ type: "link.ready", serverTime: isoTimestamp(deps.now()) });
    for (const frame of await deps.presence.snapshot(accountId)) send(frame);
  }

  async function onReadyFrame(frame: LinkFrame): Promise<void> {
    switch (frame.type) {
      case "presence.set":
        await deps.presence.report(accountId, deviceId, {
          sharing: frame.sharing,
          ...(frame.signedOut === undefined ? {} : { signedOut: frame.signedOut }),
        });
        return;
      case "link.ping":
        send({ type: "link.pong" });
        return;
      case "link.pong":
        return;
      case "route.open":
        report(await deps.routes.handleOpen(session, frame));
        return;
      case "route.accept":
        report(await deps.routes.handleAccept(session, frame));
        return;
      case "route.reject":
        report(await deps.routes.handleReject(session, frame));
        return;
      case "route.credit":
        report(await deps.routes.handleCredit(session, frame));
        return;
      case "route.close":
        report(await deps.routes.handleClose(session, frame));
        return;
      case "p2p.offer":
      case "p2p.answer":
      case "p2p.connected":
      case "p2p.failed":
        report(handleP2pFrame(deps.routes, session, frame));
        return;
      default:
        // Everything else travels from the relay to the device; a device that
        // sends one is out of step with the protocol it agreed to.
        fail(BAD_FRAME_CODE, `a device does not send ${frame.type}`, CLOSE_POLICY);
    }
  }

  function report(outcome: RouteOutcome): void {
    if (outcome.kind === "fatal") fail(BAD_FRAME_CODE, outcome.message, CLOSE_POLICY);
  }

  function tick(now: number): void {
    if (phase === "closed") return;
    if (phase !== "ready") {
      if (now >= deadline) {
        fail(
          "RELAY_AUTH_REQUIRED",
          phase === "handshake" ? "link.hello is due within 10 seconds" : "link.auth is due within 10 seconds",
          CLOSE_POLICY,
        );
      }
      return;
    }
    if (now - lastSeen >= LINK_SILENCE_TIMEOUT_MS) {
      close(CLOSE_GOING_AWAY, "no traffic for 90 seconds");
      return;
    }
    if (now - lastPing >= LINK_PING_INTERVAL_MS) {
      lastPing = now;
      if (socket.readyState === socket.OPEN) socket.ping();
    }
    guardBuffer();
  }

  return session;
}

/** `ws` hands over a Buffer, an ArrayBuffer or a list of them. */
function toBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}
