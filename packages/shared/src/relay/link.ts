import Type from "typebox";
import {
  Bytes32Schema,
  BytesSchema,
  DeviceIdSchema,
  NonNegativeIntegerSchema,
  SignatureSchema,
  TimestampSchema,
} from "./primitives.js";

type Static<T extends Type.TSchema> = Type.Static<T>;

/*
 * The device long connection `pi-relay.link.v1` (detailed design §2.8,
 * appendix A), plus the assisted-connection frames the clients use to try a
 * direct peer-to-peer path before falling back to relay forwarding.
 */

/** WebSocket subprotocol. A relay that does not serve it must refuse the upgrade. */
export const LINK_SUBPROTOCOL = "pi-relay.link.v1";
export const LINK_FRAME_VERSION = 1;
/** Binary data frame: 18-byte header, then one Noise message. */
export const LINK_DATA_KIND = 1;
export const LINK_DATA_HEADER_BYTES = 18;
export const LINK_NOISE_MAX_BYTES = 65535;
export const LINK_JSON_MAX_BYTES = 64 * 1024;
/** One route may have at most this much relayed data in flight per direction. */
export const LINK_ROUTE_CREDIT_BYTES = 256 * 1024;

/** How a device reaches another device (design addendum: relay assist, then P2P). */
export const CONNECTION_PATHS = ["p2p", "relay"] as const;
/**
 * Literal by literal: `Type.Union` over a mapped array widens the static type
 * to `never`, which would make every value unconstructible.
 */
export const ConnectionPathSchema = Type.Union([Type.Literal("p2p"), Type.Literal("relay")]);
export type ConnectionPath = Static<typeof ConnectionPathSchema>;

/** One address a peer may be reachable at. Only what the peer itself reports. */
export const P2pCandidateSchema = Type.Object(
  {
    /** `tcp` today: a listening socket that speaks the record layer. */
    kind: Type.Literal("tcp"),
    host: Type.String({ minLength: 1, maxLength: 64 }),
    port: Type.Integer({ minimum: 1, maximum: 65535 }),
    /** The peer's own clock; a candidate past it is not dialled. */
    expiresAt: TimestampSchema,
  },
  { additionalProperties: false },
);
export type P2pCandidate = Static<typeof P2pCandidateSchema>;

const RouteId = Type.String({ pattern: "^[A-Za-z0-9_-]{22}$" });
const RoutePurpose = Type.Optional(
  Type.Union([Type.Literal("racp"), Type.Literal("withdrawal")]),
);

export const LinkFrameSchema = Type.Union([
  Type.Object(
    {
      type: Type.Literal("link.hello"),
      accessToken: Type.String({ minLength: 1, maxLength: 128 }),
      deviceId: DeviceIdSchema,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { type: Type.Literal("link.challenge"), nonce: Bytes32Schema },
    { additionalProperties: false },
  ),
  Type.Object(
    { type: Type.Literal("link.auth"), sig: SignatureSchema },
    { additionalProperties: false },
  ),
  Type.Object(
    { type: Type.Literal("link.ready"), serverTime: TimestampSchema },
    { additionalProperties: false },
  ),
  Type.Object(
    { type: Type.Literal("link.ping") },
    { additionalProperties: false },
  ),
  Type.Object(
    { type: Type.Literal("link.pong") },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal("presence.set"),
      sharing: Type.Boolean(),
      signedOut: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal("presence.changed"),
      deviceId: DeviceIdSchema,
      online: Type.Boolean(),
      sharing: Type.Boolean(),
      signedOut: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal("ledger.updated"),
      seq: NonNegativeIntegerSchema,
      headHash: Bytes32Schema,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal("ledger.acked"),
      deviceId: DeviceIdSchema,
      seq: NonNegativeIntegerSchema,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal("pairing.event"),
      pairingId: Type.String({ pattern: "^[A-Za-z0-9_-]{11}$" }),
      event: Type.Union([
        Type.Literal("joined"),
        Type.Literal("accepted"),
        Type.Literal("closed"),
      ]),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal("route.open"),
      routeId: RouteId,
      to: DeviceIdSchema,
      hs1: BytesSchema,
      purpose: RoutePurpose,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal("route.incoming"),
      routeId: RouteId,
      from: DeviceIdSchema,
      hs1: BytesSchema,
      purpose: RoutePurpose,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { type: Type.Literal("route.accept"), routeId: RouteId, hs2: BytesSchema },
    { additionalProperties: false },
  ),
  Type.Object(
    { type: Type.Literal("route.reject"), routeId: RouteId, code: Type.String({ maxLength: 64 }) },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal("route.credit"),
      routeId: RouteId,
      bytes: NonNegativeIntegerSchema,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { type: Type.Literal("route.close"), routeId: RouteId, code: Type.String({ maxLength: 64 }) },
    { additionalProperties: false },
  ),
  /*
   * Assisted connection. The relay only forwards these between the two ends of
   * a route it already accepted; it never dials, and the bytes on the direct
   * path never pass through it. A peer that cannot reach the candidates keeps
   * using the relayed route, so the fallback needs no extra message.
   */
  Type.Object(
    {
      type: Type.Literal("p2p.offer"),
      routeId: RouteId,
      candidates: Type.Array(P2pCandidateSchema, { maxItems: 8 }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal("p2p.answer"),
      routeId: RouteId,
      candidates: Type.Array(P2pCandidateSchema, { maxItems: 8 }),
    },
    { additionalProperties: false },
  ),
  /** The sender now reaches its peer directly; the relayed route may be closed. */
  Type.Object(
    { type: Type.Literal("p2p.connected"), routeId: RouteId },
    { additionalProperties: false },
  ),
  /** No candidate worked (or none was offered); the route stays on the relay. */
  Type.Object(
    { type: Type.Literal("p2p.failed"), routeId: RouteId, reason: Type.String({ maxLength: 64 }) },
    { additionalProperties: false },
  ),
  Type.Object(
    { type: Type.Literal("error"), code: Type.String({ maxLength: 64 }), message: Type.String({ maxLength: 512 }) },
    { additionalProperties: false },
  ),
]);
export type LinkFrame = Static<typeof LinkFrameSchema>;

/** Route-level failures the relay reports with `route.reject` / `route.close`. */
export const ROUTE_ERROR_CODES = [
  "PEER_UNTRUSTED",
  "PEER_OFFLINE",
  "PEER_NOT_SHARING",
  "ROUTE_LIMIT",
  "ROUTE_CREDIT_EXCEEDED",
  "E2E_REPLAY",
  "DEVICE_BLOCKED",
  "P2P_UNAVAILABLE",
] as const;
export type RouteErrorCode = (typeof ROUTE_ERROR_CODES)[number];
