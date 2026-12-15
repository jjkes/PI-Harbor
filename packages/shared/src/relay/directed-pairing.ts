import Type from "typebox";
import { EMAIL_MAX_LENGTH, LoginDeviceSchema, PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from "./http.js";
import { DeviceDescriptorSchema } from "./ledger.js";
import { DeviceIdSchema, TimestampSchema } from "./primitives.js";

type Static<T extends Type.TSchema> = Type.Static<T>;

/*
 * Directed pairing and strict password reset (account and devices design
 * 2026-12-15 §§4-6). Every operation below lives on its own path, so an older
 * relay answers `404` to all of them and `GET /v1/account/capabilities` tells a
 * client what the relay supports. No existing request or response schema
 * changes, and a request body is strict here for the same reason as in
 * `http.ts`: an old relay never silently ignores a new client's intent.
 */

/** An opaque request id; the relay mints it and no client may choose it. */
export const DirectedRequestIdSchema = Type.String({ pattern: "^[A-Za-z0-9_-]{1,64}$" });
export type DirectedRequestId = Static<typeof DirectedRequestIdSchema>;

/**
 * Waiting for peer → code ready → confirming on the Host → granted. Declined,
 * canceled, expired and failed are terminal; nothing can be redeemed after one
 * of them (design §5).
 */
export const DirectedPairingPhaseSchema = Type.Union([
  Type.Literal("waiting"),
  Type.Literal("ready"),
  Type.Literal("confirming"),
  Type.Literal("granted"),
  Type.Literal("declined"),
  Type.Literal("canceled"),
  Type.Literal("expired"),
  Type.Literal("failed"),
]);
export type DirectedPairingPhase = Static<typeof DirectedPairingPhaseSchema>;

/**
 * One rendezvous record for one directed pair. It is not a permission and it
 * never carries the code: the digits exist only in the answer to the controller
 * that owns them (design §6).
 */
export const DirectedRequestSchema = Type.Object(
  {
    id: DirectedRequestIdSchema,
    hostDeviceId: DeviceIdSchema,
    controllerDeviceId: DeviceIdSchema,
    initiator: Type.Union([Type.Literal("host"), Type.Literal("controller")]),
    phase: DirectedPairingPhaseSchema,
    expiresAt: TimestampSchema,
  },
  { additionalProperties: false },
);
export type DirectedRequest = Static<typeof DirectedRequestSchema>;

/** The request, plus the six-digit code for the controller that may see it. */
export const DirectedResultSchema = Type.Object(
  {
    request: DirectedRequestSchema,
    code: Type.Optional(Type.String({ minLength: 6, maxLength: 6, pattern: "^[0-9]{6}$" })),
  },
  { additionalProperties: false },
);
export type DirectedResult = Static<typeof DirectedResultSchema>;

/** `role` is the caller's own role in the pair; the peer is the other side. */
export const DirectedPairingCreateRequestSchema = Type.Object(
  {
    peerDeviceId: DeviceIdSchema,
    role: Type.Union([Type.Literal("host"), Type.Literal("controller")]),
  },
  { additionalProperties: false },
);
export type DirectedPairingCreateRequest = Static<typeof DirectedPairingCreateRequestSchema>;

export const DirectedPairingRespondRequestSchema = Type.Object(
  {
    action: Type.Union([Type.Literal("accept"), Type.Literal("decline"), Type.Literal("cancel")]),
  },
  { additionalProperties: false },
);
export type DirectedPairingRespondRequest = Static<typeof DirectedPairingRespondRequestSchema>;

/** The Host enters the controller's code; leading zeros are part of the code. */
export const DirectedPairingAuthorizeRequestSchema = Type.Object(
  { code: Type.String({ minLength: 6, maxLength: 6, pattern: "^[0-9]{6}$" }) },
  { additionalProperties: false },
);
export type DirectedPairingAuthorizeRequest = Static<typeof DirectedPairingAuthorizeRequestSchema>;

/** What the relay knows about the controller once its code is consumed. */
export const DirectedPairingAuthorizeResponseSchema = Type.Object(
  { device: DeviceDescriptorSchema },
  { additionalProperties: false },
);
export type DirectedPairingAuthorizeResponse = Static<typeof DirectedPairingAuthorizeResponseSchema>;

/** The Host reports what its own confirmation did; the relay records it. */
export const DirectedPairingResultRequestSchema = Type.Object(
  { outcome: Type.Union([Type.Literal("granted"), Type.Literal("failed")]) },
  { additionalProperties: false },
);
export type DirectedPairingResultRequest = Static<typeof DirectedPairingResultRequestSchema>;

export const DirectedRequestListSchema = Type.Object(
  { requests: Type.Array(DirectedRequestSchema, { maxItems: 32 }) },
  { additionalProperties: false },
);
export type DirectedRequestList = Static<typeof DirectedRequestListSchema>;

/**
 * What this relay implements. A relay without these endpoints answers `404`,
 * which a client reads as "not supported" instead of guessing.
 */
export const AccountCapabilitiesSchema = Type.Object(
  { directedPairing: Type.Boolean(), passwordReset: Type.Boolean() },
  { additionalProperties: false },
);
export type AccountCapabilities = Static<typeof AccountCapabilitiesSchema>;

/**
 * `POST /v1/auth/password/reset`: a reset code, a new password and the same
 * device proof a login carries. It never answers with tokens — a reset is not
 * a sign-in — and it accepts nothing but an unexpired, unused `reset` code.
 */
export const PasswordResetRequestSchema = Type.Object(
  {
    email: Type.String({ format: "email", minLength: 3, maxLength: EMAIL_MAX_LENGTH }),
    resetCode: Type.String({ minLength: 1, maxLength: 64 }),
    newPassword: Type.String({ minLength: PASSWORD_MIN_LENGTH, maxLength: PASSWORD_MAX_LENGTH }),
    device: LoginDeviceSchema,
  },
  { additionalProperties: false },
);
export type PasswordResetRequest = Static<typeof PasswordResetRequestSchema>;
