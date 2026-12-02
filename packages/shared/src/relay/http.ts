import Type from "typebox";
import { LedgerRecordSchema, DeviceDescriptorSchema, LedgerEntrySchema, LedgerAckSchema } from "./ledger.js";
import { PairingAcceptSchema, PairingJoinSchema } from "./pairing.js";
import {
  AccountIdSchema,
  Bytes32Schema,
  DeviceIdSchema,
  NonNegativeIntegerSchema,
  PairingIdSchema,
  RelayOriginSchema,
  SignatureSchema,
  TimestampSchema,
} from "./primitives.js";

type Static<T extends Type.TSchema> = Type.Static<T>;

/*
 * The relay's HTTP surface `pi-relay.v1` (detailed design §2.4). Requests are
 * strict: an unknown field is an error, so an old relay never silently ignores
 * a new client's intent. Responses declare every field they may carry.
 */

/** Every failure body, whatever the status code (detailed design §2.4). */
export const RELAY_ERROR_CODES = [
  "RELAY_BAD_REQUEST",
  "RELAY_AUTH_REQUIRED",
  "RELAY_SETUP_CODE_REQUIRED",
  "RELAY_ACCOUNT_DISABLED",
  "RELAY_FORBIDDEN",
  "RELAY_NOT_FOUND",
  "RELAY_INTERNAL",
  "RELAY_RATE_LIMITED",
  "RELAY_PRECONDITION_FAILED",
  "RELAY_NOT_CONFIGURED",
  "RELAY_ORIGIN_MISMATCH",
  "DEVICE_PENDING",
  "DEVICE_BLOCKED",
  "DEVICE_LIMIT",
  "LEDGER_INVALID",
  "LEDGER_FULL",
  "LEDGER_CONFLICT",
  "LEDGER_RATE_LIMITED",
  "LEDGER_FORK",
  "PAIRING_EXPIRED",
  "VAULT_KEY_UNTRUSTED",
  "VAULT_QUOTA_EXCEEDED",
  "VAULT_ROTATION_PENDING",
  "RECOVERY_KEY_INVALID",
] as const;
export type RelayErrorCode = (typeof RELAY_ERROR_CODES)[number];

export const RelayErrorBodySchema = Type.Object(
  {
    code: Type.String({ maxLength: 64 }),
    message: Type.String({ maxLength: 512 }),
    /** Present on `RELAY_INTERNAL`: the only thing the relay says about it. */
    requestId: Type.Optional(Type.String({ maxLength: 64 })),
  },
  { additionalProperties: false },
);
export type RelayErrorBody = Static<typeof RelayErrorBodySchema>;

/** The wire protocol this relay speaks. */
export const RELAY_PROTOCOL = "pi-relay.v1";

export const InfoResponseSchema = Type.Object(
  {
    protocol: Type.Literal(RELAY_PROTOCOL),
    origin: RelayOriginSchema,
    openSignup: Type.Boolean(),
  },
  { additionalProperties: false },
);
export type InfoResponse = Static<typeof InfoResponseSchema>;

export const HealthResponseSchema = Type.Object(
  { status: Type.Literal("ok") },
  { additionalProperties: false },
);
export type HealthResponse = Static<typeof HealthResponseSchema>;

export const ChallengeResponseSchema = Type.Object(
  { challenge: Bytes32Schema, expiresAt: TimestampSchema },
  { additionalProperties: false },
);
export type ChallengeResponse = Static<typeof ChallengeResponseSchema>;

/**
 * The signing key of the device that is logging in, plus the proof that it
 * holds the private half (appendix D, purpose `pi-relay.login.v1`).
 */
export const LoginDeviceSchema = Type.Object(
  {
    descriptor: DeviceDescriptorSchema,
    proof: Type.Object(
      { challenge: Bytes32Schema, sig: SignatureSchema },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);
export type LoginDevice = Static<typeof LoginDeviceSchema>;

export const EMAIL_MAX_LENGTH = 254;
export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 200;
export const SETUP_CODE_MAX_LENGTH = 64;

const EmailSchema = Type.String({ format: "email", minLength: 3, maxLength: EMAIL_MAX_LENGTH });
const PasswordSchema = Type.String({ minLength: PASSWORD_MIN_LENGTH, maxLength: PASSWORD_MAX_LENGTH });
const SetupCodeSchema = Type.String({ minLength: 1, maxLength: SETUP_CODE_MAX_LENGTH });

export const RegisterRequestSchema = Type.Object(
  { email: EmailSchema, password: PasswordSchema, device: LoginDeviceSchema },
  { additionalProperties: false },
);
export type RegisterRequest = Static<typeof RegisterRequestSchema>;

export const LoginRequestSchema = Type.Object(
  {
    email: EmailSchema,
    password: PasswordSchema,
    setupCode: Type.Optional(SetupCodeSchema),
    device: LoginDeviceSchema,
  },
  { additionalProperties: false },
);
export type LoginRequest = Static<typeof LoginRequestSchema>;

/** The relay's view of one device. Never carries a private key. */
export const RELAY_DEVICE_STATES = ["pending", "active", "blocked"] as const;
/** Spelled out one literal at a time: a mapped array widens the static type to `never`. */
export const RelayStateSchema = Type.Union([
  Type.Literal("pending"),
  Type.Literal("active"),
  Type.Literal("blocked"),
]);
export type RelayDeviceState = Static<typeof RelayStateSchema>;

export const RelayDeviceSchema = Type.Object(
  {
    deviceId: DeviceIdSchema,
    label: Type.String({ maxLength: 64 }),
    platform: Type.String({ maxLength: 32 }),
    signPub: Bytes32Schema,
    noisePub: Bytes32Schema,
    wrapPub: Type.Union([Bytes32Schema, Type.Null()]),
    hostId: Type.Union([Type.String({ maxLength: 64 }), Type.Null()]),
    relayState: RelayStateSchema,
    sharing: Type.Boolean(),
    createdAt: TimestampSchema,
    lastSeenAt: Type.Union([TimestampSchema, Type.Null()]),
    clientVersion: Type.Union([Type.String({ maxLength: 64 }), Type.Null()]),
  },
  { additionalProperties: false },
);
export type RelayDevice = Static<typeof RelayDeviceSchema>;

export const TokenResponseSchema = Type.Object(
  {
    accessToken: Type.String({ minLength: 1, maxLength: 128 }),
    refreshToken: Type.String({ minLength: 1, maxLength: 128 }),
    accessExpiresAt: TimestampSchema,
    refreshExpiresAt: TimestampSchema,
    account: Type.Object(
      {
        accountId: AccountIdSchema,
        /** The account has a password but no genesis entry yet. */
        setupPending: Type.Boolean(),
      },
      { additionalProperties: false },
    ),
    device: Type.Object(
      { relayState: RelayStateSchema },
      { additionalProperties: false },
    ),
    /** The chain head at login time; `null` before genesis. */
    ledgerHead: Type.Union(
      [
        Type.Object(
          { seq: NonNegativeIntegerSchema, headHash: Bytes32Schema },
          { additionalProperties: false },
        ),
        Type.Null(),
      ],
    ),
  },
  { additionalProperties: false },
);
export type TokenResponse = Static<typeof TokenResponseSchema>;

export const RefreshRequestSchema = Type.Object(
  { refreshToken: Type.String({ minLength: 1, maxLength: 128 }) },
  { additionalProperties: false },
);
export type RefreshRequest = Static<typeof RefreshRequestSchema>;

export const PasswordRequestSchema = Type.Object(
  { oldPassword: PasswordSchema, newPassword: PasswordSchema },
  { additionalProperties: false },
);
export type PasswordRequest = Static<typeof PasswordRequestSchema>;

export const DeviceListResponseSchema = Type.Object(
  { devices: Type.Array(RelayDeviceSchema, { maxItems: 16 }) },
  { additionalProperties: false },
);
export type DeviceListResponse = Static<typeof DeviceListResponseSchema>;

/** The device name belongs to the ledger (`device.update`), not to this call. */
export const DeviceSelfPatchSchema = Type.Object(
  {
    platform: Type.Optional(Type.String({ minLength: 1, maxLength: 32 })),
    clientVersion: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  },
  { additionalProperties: false },
);
export type DeviceSelfPatch = Static<typeof DeviceSelfPatchSchema>;

export const LEDGER_PAGE_MAX_RECORDS = 200;

export const LedgerHeadSchema = Type.Object(
  { seq: NonNegativeIntegerSchema, headHash: Bytes32Schema },
  { additionalProperties: false },
);
export type LedgerHead = Static<typeof LedgerHeadSchema>;

export const LedgerPageSchema = Type.Object(
  {
    records: Type.Array(LedgerRecordSchema, { maxItems: LEDGER_PAGE_MAX_RECORDS }),
    head: Type.Union([LedgerHeadSchema, Type.Null()]),
    more: Type.Boolean(),
  },
  { additionalProperties: false },
);
export type LedgerPage = Static<typeof LedgerPageSchema>;

export const LedgerAppendRequestSchema = Type.Object(
  {
    entry: LedgerEntrySchema,
    /** The hash the writer believes is the head; `null` before genesis. */
    expectedHead: Type.Union([Bytes32Schema, Type.Null()]),
  },
  { additionalProperties: false },
);
export type LedgerAppendRequest = Static<typeof LedgerAppendRequestSchema>;

export const LedgerAppendResponseSchema = Type.Object(
  {
    seq: NonNegativeIntegerSchema,
    entryHash: Bytes32Schema,
    head: LedgerHeadSchema,
    relayAppendedAt: TimestampSchema,
  },
  { additionalProperties: false },
);
export type LedgerAppendResponse = Static<typeof LedgerAppendResponseSchema>;

export const AckRequestSchema = Type.Object(
  {
    seq: NonNegativeIntegerSchema,
    headHash: Bytes32Schema,
    sig: SignatureSchema,
  },
  { additionalProperties: false },
);
export type AckRequest = Static<typeof AckRequestSchema>;

export const AckListSchema = Type.Object(
  { acks: Type.Array(LedgerAckSchema, { maxItems: 16 }) },
  { additionalProperties: false },
);
export type AckList = Static<typeof AckListSchema>;

export const PairingCreateRequestSchema = Type.Object(
  { pairingId: PairingIdSchema },
  { additionalProperties: false },
);
export type PairingCreateRequest = Static<typeof PairingCreateRequestSchema>;

export const PairingJoinRequestSchema = PairingJoinSchema;
export type PairingJoinRequest = Static<typeof PairingJoinRequestSchema>;

export const PairingAcceptRequestSchema = PairingAcceptSchema;
export type PairingAcceptRequest = Static<typeof PairingAcceptRequestSchema>;

export const PAIRING_STATES = ["created", "joined", "accepted", "closed", "expired"] as const;
/** Literal by literal: a mapped array widens the static type to `never`. */
export const PairingStateSchema = Type.Union([
  Type.Literal("created"),
  Type.Literal("joined"),
  Type.Literal("accepted"),
  Type.Literal("closed"),
  Type.Literal("expired"),
]);
export type PairingState = Static<typeof PairingStateSchema>;

export const PairingStatusSchema = Type.Object(
  {
    pairingId: PairingIdSchema,
    state: PairingStateSchema,
    expiresAt: TimestampSchema,
    join: Type.Optional(PairingJoinSchema),
    accept: Type.Optional(PairingAcceptSchema),
  },
  { additionalProperties: false },
);
export type PairingStatus = Static<typeof PairingStatusSchema>;

export const VaultProbeSchema = Type.Object(
  {
    conditionalWrites: Type.Literal(true),
    maxObjectBytes: NonNegativeIntegerSchema,
    maxAccountBytes: NonNegativeIntegerSchema,
    usedBytes: NonNegativeIntegerSchema,
  },
  { additionalProperties: false },
);
export type VaultProbe = Static<typeof VaultProbeSchema>;

/** One page of the ledger, requested by sequence number. */
export function ledgerPageQuery(after: number): string {
  return `/v1/ledger?after=${Math.max(0, Math.trunc(after))}`;
}
