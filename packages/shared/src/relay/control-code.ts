import Type from "typebox";
import { DeviceDescriptorSchema } from "./ledger.js";
import { TimestampSchema } from "./primitives.js";

const code = Type.String({ minLength: 6, maxLength: 6, pattern: "^[0-9]{6}$" });

export const ControlCodeCreateRequestSchema = Type.Object(
  { code, device: DeviceDescriptorSchema },
  { additionalProperties: false },
);
export type ControlCodeCreateRequest = Type.Static<typeof ControlCodeCreateRequestSchema>;

export const ControlCodeRedeemRequestSchema = Type.Object({ code }, { additionalProperties: false });
export type ControlCodeRedeemRequest = Type.Static<typeof ControlCodeRedeemRequestSchema>;

export const ControlCodeCreateResponseSchema = Type.Object(
  { expiresAt: TimestampSchema },
  { additionalProperties: false },
);
export type ControlCodeCreateResponse = Type.Static<typeof ControlCodeCreateResponseSchema>;

export const ControlCodeRedeemResponseSchema = Type.Object(
  { device: DeviceDescriptorSchema },
  { additionalProperties: false },
);
export type ControlCodeRedeemResponse = Type.Static<typeof ControlCodeRedeemResponseSchema>;
