import { describe, expect, it } from "vitest";
import * as Value from "typebox/value";
import {
  AccountIdSchema,
  Bytes32Schema,
  ControlCodeCreateRequestSchema,
  ControlCodeRedeemRequestSchema,
  DeviceDescriptorSchema,
  LedgerEntrySchema,
  LedgerRecordSchema,
  PairingAcceptSchema,
  PairingJoinSchema,
  SignatureSchema,
  TimestampSchema,
  VaultIdSchema,
  WrapObjectSchema,
} from "./index.js";

const account = "AAECAwQFBgcICQoLDA0ODw";
const key = "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo";
const hash = "AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI";
const signature = "5VZDAMNgrHKQhuLMgG6CioSHfx645dl02HPgZSJJAVVfuIIVkKM7rMYeOXAc-bRr0lv18FlbviRlUUFDjnoQCw";
const descriptor = {
  deviceId: "47z33qx1ajh62rkbz1a08vyj4w",
  label: "Work Laptop",
  platform: "darwin",
  signPub: key,
  noisePub: "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE",
  wrapPub: key,
  hostId: null,
  createdAt: "2026-12-01T08:00:00.000Z",
};
const unsigned = {
  v: 1 as const,
  account,
  seq: 0,
  prev: null,
  at: "2026-12-01T08:00:00.000Z",
  kind: "genesis" as const,
  body: { device: descriptor, vaultAccess: true as const },
  signer: descriptor.deviceId,
};
const entry = { ...unsigned, sig: signature };

describe("relay schemas", () => {
  it("only accepts six ASCII digits and the exact control-code request fields", () => {
    expect(Value.Check(ControlCodeCreateRequestSchema, { code: "000001", device: descriptor })).toBe(true);
    expect(Value.Check(ControlCodeRedeemRequestSchema, { code: "000001" })).toBe(true);
    expect(Value.Check(ControlCodeRedeemRequestSchema, { code: "000001", device: descriptor })).toBe(false);
    expect(Value.Check(ControlCodeCreateRequestSchema, { code: "000001" })).toBe(false);
    for (const code of [123456, "12345", "1234567", "123456\n", "１２３４５６", "12345a"]) {
      expect(Value.Check(ControlCodeCreateRequestSchema, { code, device: descriptor })).toBe(false);
      expect(Value.Check(ControlCodeRedeemRequestSchema, { code })).toBe(false);
    }
  });

  it("accepts the documented structures", () => {
    expect(Value.Check(DeviceDescriptorSchema, descriptor)).toBe(true);
    expect(Value.Check(LedgerEntrySchema, entry)).toBe(true);
    expect(Value.Check(LedgerRecordSchema, { entry, relayAppendedAt: descriptor.createdAt })).toBe(true);
    expect(Value.Check(PairingJoinSchema, { descriptor, mac1: hash })).toBe(true);
    expect(Value.Check(PairingAcceptSchema, { genesisHash: hash, headHash: hash, mac2: hash })).toBe(true);
    expect(
      Value.Check(WrapObjectSchema, {
        v: 1,
        account,
        vaultId: "vault-1",
        generation: 1,
        recipient: descriptor.deviceId,
        enc: key,
        ct: "AQI",
        ctHash: hash,
        wrapper: descriptor.deviceId,
        sig: signature,
      }),
    ).toBe(true);
  });

  it("accepts null hostId and wrapPub but requires both fields", () => {
    expect(
      Value.Check(DeviceDescriptorSchema, { ...descriptor, hostId: null, wrapPub: null }),
    ).toBe(true);
    const withoutHost: Record<string, unknown> = { ...descriptor };
    delete withoutHost.hostId;
    expect(Value.Check(DeviceDescriptorSchema, withoutHost)).toBe(false);
    const withoutWrap: Record<string, unknown> = { ...descriptor };
    delete withoutWrap.wrapPub;
    expect(Value.Check(DeviceDescriptorSchema, withoutWrap)).toBe(false);
  });

  it("rejects extra fields everywhere in signed structures", () => {
    expect(Value.Check(DeviceDescriptorSchema, { ...descriptor, extra: true })).toBe(false);
    expect(Value.Check(LedgerEntrySchema, { ...entry, extra: true })).toBe(false);
    expect(Value.Check(LedgerRecordSchema, { entry, relayAppendedAt: descriptor.createdAt, extra: true })).toBe(false);
    expect(Value.Check(WrapObjectSchema, { v: 1, account, vaultId: "v", generation: 1, recipient: descriptor.deviceId, enc: key, ct: "AQI", ctHash: hash, wrapper: descriptor.deviceId, sig: signature, extra: true })).toBe(false);
  });

  it("fixes the version and ties each body to its kind", () => {
    expect(Value.Check(LedgerEntrySchema, { ...entry, v: 2 })).toBe(false);
    expect(Value.Check(LedgerEntrySchema, { ...entry, kind: "device.remove" })).toBe(false);
    expect(Value.Check(LedgerEntrySchema, { ...entry, body: { ...entry.body, vaultAccess: false } })).toBe(false);
    // Structural schemas allow a hash here; the fold enforces null at seq 0.
    expect(Value.Check(LedgerEntrySchema, { ...entry, prev: hash })).toBe(true);
  });

  it("accepts only canonical fixed-width base64url", () => {
    expect(Value.Check(Bytes32Schema, key)).toBe(true);
    expect(Value.Check(Bytes32Schema, `${key}=`)).toBe(false);
    expect(Value.Check(Bytes32Schema, key.slice(0, -1))).toBe(false);
    expect(Value.Check(Bytes32Schema, `${key.slice(0, -1)}B`)).toBe(false);
    expect(Value.Check(SignatureSchema, signature)).toBe(true);
    expect(Value.Check(AccountIdSchema, account)).toBe(true);
  });

  it("enforces label, platform, timestamp and vault id bounds", () => {
    expect(Value.Check(DeviceDescriptorSchema, { ...descriptor, label: "x".repeat(65) })).toBe(false);
    expect(Value.Check(DeviceDescriptorSchema, { ...descriptor, platform: "x".repeat(33) })).toBe(false);
    expect(Value.Check(TimestampSchema, descriptor.createdAt)).toBe(true);
    expect(Value.Check(TimestampSchema, "2026-12-01")).toBe(false);
    for (const vaultId of ["", "../x", "a/b", "a\\b", "a..b", "x".repeat(129)]) {
      expect(Value.Check(VaultIdSchema, vaultId)).toBe(false);
    }
    expect(Value.Check(VaultIdSchema, "vault-1_ok")).toBe(true);
  });
});
