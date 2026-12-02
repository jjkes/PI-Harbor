import { createPrivateKey, type KeyObject } from "node:crypto";
import {
  type DeviceDescriptor,
  type LedgerEntry,
  LedgerEntrySchema,
  type LedgerRecord,
  type RecoveryDescriptor,
  SIGNING_CONTEXTS,
  type UnsignedLedgerEntry,
  UnsignedLedgerEntrySchema,
} from "@pi-harbor/shared/relay";
import * as Value from "typebox/value";
import { nodeCrypto } from "../src/protocol/node-crypto.js";
import {
  deviceIdFromSignPub,
  encodeBase64Url,
  rawPublicKey,
  signContent,
} from "../src/protocol/index.js";

export const ACCOUNT = "AAECAwQFBgcICQoLDA0ODw";
export const BASE_TIME = "2026-12-01T08:00:00.000Z";

export interface TestIdentity {
  readonly key: KeyObject;
  readonly signPub: Uint8Array;
  readonly signPubText: string;
  readonly deviceId: string;
  readonly descriptor: DeviceDescriptor;
}

export interface TestRecovery {
  readonly key: KeyObject;
  readonly descriptor: RecoveryDescriptor;
}

function bytes(seed: number): Uint8Array {
  return Uint8Array.from({ length: 32 }, (_, index) => (seed + index) & 255);
}

export function identity(seed: number, label = `Device ${seed}`): TestIdentity {
  const key = createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), bytes(seed)]),
    format: "der",
    type: "pkcs8",
  });
  const signPub = rawPublicKey(key);
  const signPubText = encodeBase64Url(signPub);
  const deviceId = deviceIdFromSignPub(signPub, nodeCrypto);
  return {
    key,
    signPub,
    signPubText,
    deviceId,
    descriptor: {
      deviceId,
      label,
      platform: "test",
      signPub: signPubText,
      noisePub: encodeBase64Url(bytes(seed + 101)),
      wrapPub: encodeBase64Url(bytes(seed + 151)),
      hostId: `host_${seed}`,
      createdAt: BASE_TIME,
    },
  };
}

export function recovery(seed: number): TestRecovery {
  const device = identity(seed, "Recovery");
  const wrapPub = device.descriptor.wrapPub;
  if (wrapPub === null) throw new Error("recovery fixture needs a wrap key");
  return { key: device.key, descriptor: { signPub: device.signPubText, wrapPub } };
}

export function timePlus(milliseconds: number, from = BASE_TIME): string {
  return new Date(Date.parse(from) + milliseconds).toISOString();
}

function checkUnsigned(value: unknown): UnsignedLedgerEntry {
  if (!Value.Check(UnsignedLedgerEntrySchema, value)) throw new Error("test constructed an invalid unsigned entry");
  return value;
}

function checkSigned(value: unknown): LedgerEntry {
  if (!Value.Check(LedgerEntrySchema, value)) throw new Error("test constructed an invalid signed entry");
  return value;
}

export function genesis(device: TestIdentity, recoveryKey?: TestRecovery): LedgerEntry {
  const unsigned = checkUnsigned({
    v: 1,
    account: ACCOUNT,
    seq: 0,
    prev: null,
    at: BASE_TIME,
    kind: "genesis",
    body: { device: device.descriptor, vaultAccess: true, ...(recoveryKey ? { recovery: recoveryKey.descriptor } : {}) },
    signer: device.deviceId,
  });
  const cosig = recoveryKey
    ? { recoveryNew: signContent(recoveryKey.key, SIGNING_CONTEXTS.ledgerCosign, unsigned) }
    : undefined;
  return checkSigned({ ...unsigned, sig: signContent(device.key, SIGNING_CONTEXTS.ledger, unsigned), ...(cosig ? { cosig } : {}) });
}

export type EntrySigner = { readonly kind: "device"; readonly identity: TestIdentity } | { readonly kind: "recovery"; readonly recovery: TestRecovery };

export const asDevice = (identityValue: TestIdentity): EntrySigner => ({ kind: "device", identity: identityValue });
export const asRecovery = (recoveryValue: TestRecovery): EntrySigner => ({ kind: "recovery", recovery: recoveryValue });

/** Build and sign the next entry against a folded state. */
export function nextEntry(
  state: import("../src/protocol/ledger-fold.js").TrustState,
  signer: EntrySigner,
  kind: "device.add" | "device.remove" | "device.update" | "vault.set" | "recovery.set",
  body: unknown,
  options: { at?: string; cosignNew?: TestRecovery; cosignOld?: TestRecovery } = {},
): LedgerEntry {
  const unsigned = checkUnsigned({
    v: 1,
    account: state.account,
    seq: state.headSeq + 1,
    prev: state.headHash,
    at: options.at ?? BASE_TIME,
    kind,
    body,
    signer: signer.kind === "recovery" ? "recovery" : signer.identity.deviceId,
  });
  const cosig: { recoveryNew?: string; recoveryOld?: string } = {};
  if (options.cosignNew) cosig.recoveryNew = signContent(options.cosignNew.key, SIGNING_CONTEXTS.ledgerCosign, unsigned);
  if (options.cosignOld) cosig.recoveryOld = signContent(options.cosignOld.key, SIGNING_CONTEXTS.ledgerCosign, unsigned);
  const key = signer.kind === "device" ? signer.identity.key : signer.recovery.key;
  return checkSigned({
    ...unsigned,
    sig: signContent(key, SIGNING_CONTEXTS.ledger, unsigned),
    ...(Object.keys(cosig).length > 0 ? { cosig } : {}),
  });
}

export function record(entry: LedgerEntry, relayAppendedAt = BASE_TIME): LedgerRecord {
  return { entry, relayAppendedAt };
}
