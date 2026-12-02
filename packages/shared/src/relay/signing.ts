import Type from "typebox";
import { DeviceDescriptorSchema, UnsignedLedgerEntrySchema } from "./ledger.js";
import {
  AccountIdSchema,
  Bytes32Schema,
  DeviceIdSchema,
  NonNegativeIntegerSchema,
  PairingIdSchema,
  RelayOriginSchema,
  VaultIdSchema,
} from "./primitives.js";
import { WrapRecipientSchema } from "./wrap.js";

type Static<T extends Type.TSchema> = Type.Static<T>;

/**
 * Signature purposes (appendix D). A signature covers
 * `context || 0x00 || JCS(content)`, and a signer signs only the content
 * structure of its context.
 */
export const SIGNING_CONTEXTS = {
  login: "pi-relay.login.v1",
  link: "pi-relay.link.v1",
  ledger: "pi-relay.ledger.v1",
  ledgerCosign: "pi-relay.ledger.cosign.v1",
  wrap: "pi-relay.wrap.v1",
  ack: "pi-relay.ack.v1",
} as const;
export type SigningContext = (typeof SIGNING_CONTEXTS)[keyof typeof SIGNING_CONTEXTS];

/** Login proof. The relay's challenge must be exactly 32 bytes. */
export const LoginProofContentSchema = Type.Object(
  { relayOrigin: RelayOriginSchema, deviceId: DeviceIdSchema, challenge: Bytes32Schema },
  { additionalProperties: false },
);
export type LoginProofContent = Static<typeof LoginProofContentSchema>;

/** Device link authentication. The relay's nonce must be exactly 32 bytes (detailed design §2.8). */
export const LinkAuthContentSchema = Type.Object(
  { relayOrigin: RelayOriginSchema, deviceId: DeviceIdSchema, nonce: Bytes32Schema },
  { additionalProperties: false },
);
export type LinkAuthContent = Static<typeof LinkAuthContentSchema>;

export const WrapContentSchema = Type.Object(
  {
    account: AccountIdSchema,
    vaultId: VaultIdSchema,
    generation: NonNegativeIntegerSchema,
    recipient: WrapRecipientSchema,
    enc: Bytes32Schema,
    ctHash: Bytes32Schema,
  },
  { additionalProperties: false },
);
export type WrapContent = Static<typeof WrapContentSchema>;

export const LedgerAckContentSchema = Type.Object(
  { account: AccountIdSchema, deviceId: DeviceIdSchema, seq: NonNegativeIntegerSchema, headHash: Bytes32Schema },
  { additionalProperties: false },
);
export type LedgerAckContent = Static<typeof LedgerAckContentSchema>;

/** The content structure each context signs. */
export const SIGNING_CONTENT_SCHEMAS = {
  [SIGNING_CONTEXTS.login]: LoginProofContentSchema,
  [SIGNING_CONTEXTS.link]: LinkAuthContentSchema,
  [SIGNING_CONTEXTS.ledger]: UnsignedLedgerEntrySchema,
  [SIGNING_CONTEXTS.ledgerCosign]: UnsignedLedgerEntrySchema,
  [SIGNING_CONTEXTS.wrap]: WrapContentSchema,
  [SIGNING_CONTEXTS.ack]: LedgerAckContentSchema,
} as const;
export type SigningContent<C extends SigningContext> = Static<(typeof SIGNING_CONTENT_SCHEMAS)[C]>;

/** What the pairing `mac1` covers (appendix D). */
export const PairingJoinMacContentSchema = Type.Object(
  {
    purpose: Type.Literal("join"),
    account: AccountIdSchema,
    pairingId: PairingIdSchema,
    descriptor: DeviceDescriptorSchema,
  },
  { additionalProperties: false },
);
export type PairingJoinMacContent = Static<typeof PairingJoinMacContentSchema>;

/** What the pairing `mac2` covers (appendix D). */
export const PairingAcceptMacContentSchema = Type.Object(
  {
    purpose: Type.Literal("accept"),
    account: AccountIdSchema,
    pairingId: PairingIdSchema,
    newDeviceId: DeviceIdSchema,
    genesisHash: Bytes32Schema,
    headHash: Bytes32Schema,
  },
  { additionalProperties: false },
);
export type PairingAcceptMacContent = Static<typeof PairingAcceptMacContentSchema>;
