import Type from "typebox";
import { DeviceDescriptorSchema } from "./ledger.js";
import { Bytes32Schema } from "./primitives.js";

type Static<T extends Type.TSchema> = Type.Static<T>;

/** The new device's message to the pairing mailbox (design §8.5). */
export const PairingJoinSchema = Type.Object(
  { descriptor: DeviceDescriptorSchema, mac1: Bytes32Schema },
  { additionalProperties: false },
);
export type PairingJoin = Static<typeof PairingJoinSchema>;

/** The trusted device's answer once the new device is on the ledger (design §8.5). */
export const PairingAcceptSchema = Type.Object(
  { genesisHash: Bytes32Schema, headHash: Bytes32Schema, mac2: Bytes32Schema },
  { additionalProperties: false },
);
export type PairingAccept = Static<typeof PairingAcceptSchema>;
