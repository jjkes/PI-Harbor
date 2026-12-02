import {
  LINK_DATA_HEADER_BYTES,
  LINK_DATA_KIND,
  LINK_FRAME_VERSION,
  LINK_JSON_MAX_BYTES,
  LINK_NOISE_MAX_BYTES,
  type LinkFrame,
  LinkFrameSchema,
} from "@pi-harbor/shared/relay";
import * as Value from "typebox/value";
import { decodeBase64Url, encodeBase64Url } from "../base64url.js";

/*
 * Wire-format helpers for the device long connection (detailed design §2.8,
 * summary design appendix A). Nothing here knows about accounts, routes or the
 * database: it turns frames into bytes, bytes into frames, and states the limits
 * the hub enforces on both directions.
 */

/** Text frames are JSON and at most 64 KiB. */
export const LINK_JSON_LIMIT = LINK_JSON_MAX_BYTES;
/** Binary frames are the 18-byte header plus one Noise message. */
export const LINK_BINARY_LIMIT = LINK_DATA_HEADER_BYTES + LINK_NOISE_MAX_BYTES;
/**
 * What `ws` may buffer before the transport refuses the frame. The hub enforces
 * the two limits above itself so that it owns the close code and the reason;
 * `ws`'s own ceiling is left high enough for a legal binary frame.
 */
export const LINK_UPLOAD_LIMIT = LINK_BINARY_LIMIT + LINK_JSON_LIMIT;
/**
 * Above this much unsent data the link is dropped: 32 routes at 256 KiB each is
 * what a healthy connection could ever need (detailed design §2.8).
 */
export const LINK_BUFFERED_LIMIT = 8 * 1024 * 1024;

/** `link.hello` and `link.auth` are each due within 10 seconds. */
export const LINK_HANDSHAKE_TIMEOUT_MS = 10_000;
/** A protocol-level ping every 30 seconds. */
export const LINK_PING_INTERVAL_MS = 30_000;
/** Silence for 90 seconds ends the connection. */
export const LINK_SILENCE_TIMEOUT_MS = 90_000;
/** `hs1` and `hs2` carry one Noise message each. */
export const LINK_HANDSHAKE_PAYLOAD_LIMIT = 4 * 1024;
/** A withdrawal route may carry this much in total, both directions together. */
export const LINK_WITHDRAWAL_LIMIT = 16 * 1024;
/** A withdrawal route with no data frame for this long is closed. */
export const LINK_WITHDRAWAL_IDLE_MS = 30_000;
/**
 * The sweeper runs in real time; every deadline it compares comes from the
 * injected clock, so a test moves time instead of waiting for it.
 */
export const LINK_SWEEP_INTERVAL_MS = 250;

/** Close codes the relay uses. 1000 is the eviction of a superseded connection. */
export const CLOSE_NORMAL = 1000;
export const CLOSE_GOING_AWAY = 1001;
export const CLOSE_POLICY = 1008;
export const CLOSE_TOO_LARGE = 1009;
export const CLOSE_TRY_AGAIN = 1013;

/** The `error` code for a frame the relay cannot accept (appendix B's generic one). */
export const BAD_FRAME_CODE = "RELAY_BAD_REQUEST";

export type RouteOpenFrame = Extract<LinkFrame, { type: "route.open" }>;
export type RouteIncomingFrame = Extract<LinkFrame, { type: "route.incoming" }>;
export type RouteAcceptFrame = Extract<LinkFrame, { type: "route.accept" }>;
export type RouteRejectFrame = Extract<LinkFrame, { type: "route.reject" }>;
export type RouteCreditFrame = Extract<LinkFrame, { type: "route.credit" }>;
export type RouteCloseFrame = Extract<LinkFrame, { type: "route.close" }>;
export type P2pFrame = Extract<LinkFrame, { type: "p2p.offer" | "p2p.answer" | "p2p.connected" | "p2p.failed" }>;
export type PresenceSetFrame = Extract<LinkFrame, { type: "presence.set" }>;

/** One JSON frame, serialized. */
export function encodeFrame(frame: LinkFrame): string {
  return JSON.stringify(frame);
}

/** The parsed frame, or `null` when it is not one the schema declares. */
export function parseFrame(text: string): LinkFrame | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  return Value.Check(LinkFrameSchema, value) ? value : null;
}

/** The frame a client must see before the relay closes a connection. */
export function errorFrame(code: string, message: string): LinkFrame {
  return { type: "error", code, message: message.slice(0, 512) };
}

/** The `routeId` of a binary data frame, or `null` when the header is not one. */
export function readDataFrame(frame: Buffer): string | null {
  if (frame.byteLength < LINK_DATA_HEADER_BYTES) return null;
  if (frame[0] !== LINK_FRAME_VERSION || frame[1] !== LINK_DATA_KIND) return null;
  return encodeBase64Url(frame.subarray(2, 2 + 16));
}

/** A text `routeId` is the canonical base64url spelling of 16 bytes. */
export function isRouteId(value: string): boolean {
  return decodeBase64Url(value, 16) !== null;
}

/** `hs1` / `hs2` as bytes, or `null` when the spelling is not canonical base64url. */
export function handshakePayload(value: string): Uint8Array | null {
  return decodeBase64Url(value);
}
