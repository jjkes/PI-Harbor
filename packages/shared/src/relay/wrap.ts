import Type from "typebox";
import {
  AccountIdSchema,
  Bytes32Schema,
  BytesSchema,
  DeviceIdSchema,
  NonNegativeIntegerSchema,
  RecoveryRecipientSchema,
  SignatureSchema,
  VaultIdSchema,
} from "./primitives.js";

type Static<T extends Type.TSchema> = Type.Static<T>;

/** A wrapped vault key goes to a device, or to the recovery key (appendix D). */
export const WrapRecipientSchema = Type.Union([DeviceIdSchema, RecoveryRecipientSchema]);

/** The vault key sealed with HPKE for one recipient (design §10.4). */
export const WrapObjectSchema = Type.Object(
  {
    v: Type.Literal(1),
    account: AccountIdSchema,
    vaultId: VaultIdSchema,
    generation: NonNegativeIntegerSchema,
    recipient: WrapRecipientSchema,
    /** HPKE encapsulated key; X25519 makes it 32 bytes (RFC 9180). */
    enc: Bytes32Schema,
    ct: BytesSchema,
    /** `SHA-256(enc || ct)`. */
    ctHash: Bytes32Schema,
    /** The device that wrapped and signed it. */
    wrapper: DeviceIdSchema,
    sig: SignatureSchema,
  },
  { additionalProperties: false },
);
export type WrapObject = Static<typeof WrapObjectSchema>;
