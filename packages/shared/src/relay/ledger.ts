import Type from "typebox";
import {
  AccountIdSchema,
  Bytes32Schema,
  DEVICE_LABEL_MAX_LENGTH,
  DEVICE_PLATFORM_MAX_LENGTH,
  DeviceIdSchema,
  HostIdSchema,
  NonNegativeIntegerSchema,
  PairingIdSchema,
  SignatureSchema,
  SignerSchema,
  TimestampSchema,
  VaultIdSchema,
} from "./primitives.js";

type Static<T extends Type.TSchema> = Type.Static<T>;

/*
 * The device ledger `pi-relay.ledger.v1` (design §8.2). Signed structures
 * refuse extra fields and fix `v` at 1: a change of shape bumps the version
 * instead of adding an optional field.
 */

export const DeviceDescriptorSchema = Type.Object(
  {
    deviceId: DeviceIdSchema,
    label: Type.String({ maxLength: DEVICE_LABEL_MAX_LENGTH }),
    platform: Type.String({ maxLength: DEVICE_PLATFORM_MAX_LENGTH }),
    /** Ed25519. */
    signPub: Bytes32Schema,
    /** X25519, the end-to-end handshake. */
    noisePub: Bytes32Schema,
    /**
     * X25519, receives the wrapped vault key. A phone without a Host cannot
     * generate one, so the field is required but may be null. Null devices
     * cannot hold vault access or manage other devices.
     */
    wrapPub: Type.Union([Bytes32Schema, Type.Null()]),
    /**
     * Set on a Host device; required but null on a device that is not a Host.
     * Both spellings are explicit so JCS bytes never depend on an omitted key.
     */
    hostId: Type.Union([HostIdSchema, Type.Null()]),
    createdAt: TimestampSchema,
  },
  { additionalProperties: false },
);
export type DeviceDescriptor = Static<typeof DeviceDescriptorSchema>;

export const RecoveryDescriptorSchema = Type.Object(
  { signPub: Bytes32Schema, wrapPub: Bytes32Schema },
  { additionalProperties: false },
);
export type RecoveryDescriptor = Static<typeof RecoveryDescriptorSchema>;

const GenesisBodySchema = Type.Object(
  {
    device: DeviceDescriptorSchema,
    vaultAccess: Type.Literal(true),
    recovery: Type.Optional(RecoveryDescriptorSchema),
  },
  { additionalProperties: false },
);

const DeviceAddBodySchema = Type.Object(
  {
    device: DeviceDescriptorSchema,
    vaultAccess: Type.Boolean(),
    via: Type.Union([Type.Literal("pairing"), Type.Literal("recovery")]),
    pairingId: Type.Optional(PairingIdSchema),
  },
  { additionalProperties: false },
);

const DeviceRemoveBodySchema = Type.Object(
  { deviceId: DeviceIdSchema, reason: Type.String() },
  { additionalProperties: false },
);

const DeviceUpdateBodySchema = Type.Object(
  {
    deviceId: DeviceIdSchema,
    label: Type.Optional(Type.String({ maxLength: DEVICE_LABEL_MAX_LENGTH })),
    platform: Type.Optional(Type.String({ maxLength: DEVICE_PLATFORM_MAX_LENGTH })),
    vaultAccess: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

const VaultSetBodySchema = Type.Object(
  { vaultId: VaultIdSchema, generation: NonNegativeIntegerSchema },
  { additionalProperties: false },
);

const RecoverySetBodySchema = Type.Object({ recovery: RecoveryDescriptorSchema }, { additionalProperties: false });

/** Recovery-key co-signatures over the same content as `sig` (appendix D). */
const CosigSchema = Type.Object(
  { recoveryNew: Type.Optional(SignatureSchema), recoveryOld: Type.Optional(SignatureSchema) },
  { additionalProperties: false },
);

const ENVELOPE = {
  v: Type.Literal(1),
  account: AccountIdSchema,
  seq: NonNegativeIntegerSchema,
  /** The previous entry's `entryHash`; `null` for the genesis entry. */
  prev: Type.Union([Bytes32Schema, Type.Null()]),
  /** The signer's own clock, for display only. */
  at: TimestampSchema,
  signer: SignerSchema,
};

function entrySchemas<K extends string, B extends Type.TSchema>(kind: K, body: B) {
  const fields = { ...ENVELOPE, kind: Type.Literal(kind), body };
  return {
    unsigned: Type.Object(fields, { additionalProperties: false }),
    signed: Type.Object(
      { ...fields, sig: SignatureSchema, cosig: Type.Optional(CosigSchema) },
      { additionalProperties: false },
    ),
  };
}

const GENESIS = entrySchemas("genesis", GenesisBodySchema);
const DEVICE_ADD = entrySchemas("device.add", DeviceAddBodySchema);
const DEVICE_REMOVE = entrySchemas("device.remove", DeviceRemoveBodySchema);
const DEVICE_UPDATE = entrySchemas("device.update", DeviceUpdateBodySchema);
const VAULT_SET = entrySchemas("vault.set", VaultSetBodySchema);
const RECOVERY_SET = entrySchemas("recovery.set", RecoverySetBodySchema);

export const LedgerEntrySchema = Type.Union([
  GENESIS.signed,
  DEVICE_ADD.signed,
  DEVICE_REMOVE.signed,
  DEVICE_UPDATE.signed,
  VAULT_SET.signed,
  RECOVERY_SET.signed,
]);
export type LedgerEntry = Static<typeof LedgerEntrySchema>;
export type LedgerEntryKind = LedgerEntry["kind"];

/** What `sig` and `cosig` cover: the entry without them (appendix D). */
export const UnsignedLedgerEntrySchema = Type.Union([
  GENESIS.unsigned,
  DEVICE_ADD.unsigned,
  DEVICE_REMOVE.unsigned,
  DEVICE_UPDATE.unsigned,
  VAULT_SET.unsigned,
  RECOVERY_SET.unsigned,
]);
export type UnsignedLedgerEntry = Static<typeof UnsignedLedgerEntrySchema>;

/** An entry as the relay serves it, with the relay's own append time. */
export const LedgerRecordSchema = Type.Object(
  { entry: LedgerEntrySchema, relayAppendedAt: TimestampSchema },
  { additionalProperties: false },
);
export type LedgerRecord = Static<typeof LedgerRecordSchema>;

/** A device's signed confirmation that it applied the ledger up to `seq`. */
export const LedgerAckSchema = Type.Object(
  {
    account: AccountIdSchema,
    deviceId: DeviceIdSchema,
    seq: NonNegativeIntegerSchema,
    headHash: Bytes32Schema,
    sig: SignatureSchema,
  },
  { additionalProperties: false },
);
export type LedgerAck = Static<typeof LedgerAckSchema>;
