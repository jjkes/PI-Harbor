import {
  type DeviceDescriptor,
  DeviceDescriptorSchema,
  DEVICE_LABEL_MAX_LENGTH,
  DEVICE_PLATFORM_MAX_LENGTH,
  type LoginDevice,
  type LoginProofContent,
  SIGNING_CONTEXTS,
} from "@pi-harbor/shared/relay";
import * as Value from "typebox/value";
import type { CryptoProvider } from "../protocol/crypto.js";
import { decodeBase64Url, encodeBase64Url } from "../protocol/encoding.js";
import { deviceIdFromSignPub } from "../protocol/ids.js";
import { invalidRequest, RelayError } from "./errors.js";
import type { SigningPort } from "./ports.js";
import type { StoredIdentity } from "./store.js";

const KEY_BYTES = 32;

/**
 * The device identity of this install (detailed design §3.5): an Ed25519 key
 * that signs ledger entries and login proofs, an X25519 key for the end-to-end
 * handshake, and, on vault-capable devices, a separate X25519 wrapping key.
 *
 * The identity exists before login, because the login proof has to be signed
 * and `deviceId` is derived from `signPub`.
 */
export type DeviceIdentity = DeviceCapabilities & {
  readonly deviceId: string;
  readonly signSeed: Uint8Array;
  readonly signPub: Uint8Array;
  readonly noiseSecret: Uint8Array;
  readonly noisePub: Uint8Array;
  readonly platform: string;
  readonly label: string;
  readonly createdAt: string;
}

type DeviceCapabilities =
  | { readonly wrapSecret: Uint8Array; readonly wrapPub: Uint8Array; readonly hostId: string | null }
  | { readonly wrapSecret: null; readonly wrapPub: null; readonly hostId: null };

const CONTROL_ONLY = { wrapSecret: null, wrapPub: null, hostId: null } as const;

export interface CreateDeviceIdentityOptions {
  crypto: CryptoProvider;
  platform: string;
  label: string;
  hostId?: string | null;
  /** Defaults to the existing desktop identity, even when hostId is absent. */
  identityMode?: "full" | "controlOnly";
  now: () => number;
}

/** A label the relay and the ledger both accept, trimmed. */
export function normalizeDeviceLabel(label: string): string {
  const trimmed = label.trim();
  if (trimmed.length === 0 || trimmed.length > DEVICE_LABEL_MAX_LENGTH) {
    throw invalidRequest(`a device label is 1 to ${DEVICE_LABEL_MAX_LENGTH} characters`);
  }
  return trimmed;
}

function normalizePlatform(platform: string): string {
  if (platform.length === 0 || platform.length > DEVICE_PLATFORM_MAX_LENGTH) {
    throw invalidRequest(`a platform name is 1 to ${DEVICE_PLATFORM_MAX_LENGTH} characters`);
  }
  return platform;
}

/** Generate a fresh identity. The caller persists it before any login. */
export function createDeviceIdentity(options: CreateDeviceIdentityOptions): DeviceIdentity {
  const { crypto } = options;
  const signSeed = crypto.ed25519GenerateSeed();
  const signPub = crypto.ed25519PublicKey(signSeed);
  const noiseSecret = crypto.randomBytes(KEY_BYTES);
  const noisePub = crypto.x25519PublicKey(noiseSecret);
  const wrapSecret = options.identityMode === "controlOnly" ? null : crypto.randomBytes(KEY_BYTES);
  return {
    deviceId: deviceIdFromSignPub(signPub, crypto),
    signSeed,
    signPub,
    noiseSecret,
    noisePub,
    ...(wrapSecret === null
      ? CONTROL_ONLY
      : { wrapSecret, wrapPub: crypto.x25519PublicKey(wrapSecret), hostId: options.hostId ?? null }),
    platform: normalizePlatform(options.platform),
    label: normalizeDeviceLabel(options.label),
    createdAt: new Date(options.now()).toISOString(),
  };
}

/** The descriptor that goes into the ledger and into a login request. */
export function descriptorOf(identity: DeviceIdentity): DeviceDescriptor {
  const descriptor: DeviceDescriptor = {
    deviceId: identity.deviceId,
    label: identity.label,
    platform: identity.platform,
    signPub: encodeBase64Url(identity.signPub),
    noisePub: encodeBase64Url(identity.noisePub),
    wrapPub: identity.wrapPub === null ? null : encodeBase64Url(identity.wrapPub),
    hostId: identity.hostId,
    createdAt: identity.createdAt,
  };
  if (!Value.Check(DeviceDescriptorSchema, descriptor)) {
    throw new RelayError({ code: "RELAY_INTERNAL", message: "the device identity is not a valid descriptor" });
  }
  return descriptor;
}

/**
 * The login proof of appendix D, purpose `pi-relay.login.v1`, over
 * `{ relayOrigin, deviceId, challenge }`. A challenge that is not exactly 32
 * bytes is refused rather than signed (detailed design §3.6).
 */
export function loginProof(
  identity: DeviceIdentity,
  signing: SigningPort,
  input: { relayOrigin: string; challenge: string },
): LoginDevice["proof"] {
  if (decodeBase64Url(input.challenge, KEY_BYTES) === null) {
    throw new RelayError({
      code: "RELAY_BAD_REQUEST",
      message: "the relay challenge is not 32 bytes; refusing to sign it",
      marker: "invalid_response",
    });
  }
  const content: LoginProofContent = {
    relayOrigin: input.relayOrigin,
    deviceId: identity.deviceId,
    challenge: input.challenge,
  };
  return { challenge: input.challenge, sig: signing.sign(identity.signSeed, SIGNING_CONTEXTS.login, content) };
}

/** The `device` field of `POST /v1/auth/login` and `/register`. */
export function loginDevice(
  identity: DeviceIdentity,
  signing: SigningPort,
  input: { relayOrigin: string; challenge: string },
): LoginDevice {
  return { descriptor: descriptorOf(identity), proof: loginProof(identity, signing, input) };
}

/** Store the identity as base64url fields; the private halves never leave Main. */
export function toStoredIdentity(identity: DeviceIdentity): StoredIdentity {
  return {
    deviceId: identity.deviceId,
    signSeed: encodeBase64Url(identity.signSeed),
    signPub: encodeBase64Url(identity.signPub),
    noiseSecret: encodeBase64Url(identity.noiseSecret),
    noisePub: encodeBase64Url(identity.noisePub),
    ...(identity.wrapSecret === null
      ? CONTROL_ONLY
      : {
          wrapSecret: encodeBase64Url(identity.wrapSecret),
          wrapPub: encodeBase64Url(identity.wrapPub),
          hostId: identity.hostId,
        }),
    platform: identity.platform,
    label: identity.label,
    createdAt: identity.createdAt,
  };
}

/** Read a stored identity back. A damaged record fails closed. */
export function fromStoredIdentity(stored: StoredIdentity): DeviceIdentity {
  const signSeed = requireKey(stored.signSeed, "signSeed");
  const signPub = requireKey(stored.signPub, "signPub");
  const noiseSecret = requireKey(stored.noiseSecret, "noiseSecret");
  const noisePub = requireKey(stored.noisePub, "noisePub");
  if ((stored.wrapSecret === null) !== (stored.wrapPub === null)) {
    throw new RelayError({ code: "RELAY_INTERNAL", message: "incomplete stored wrapping key pair" });
  }
  return {
    deviceId: stored.deviceId,
    signSeed,
    signPub,
    noiseSecret,
    noisePub,
    ...(stored.wrapSecret === null
      ? CONTROL_ONLY
      : {
          wrapSecret: requireKey(stored.wrapSecret, "wrapSecret"),
          wrapPub: requireKey(stored.wrapPub, "wrapPub"),
          hostId: stored.hostId,
        }),
    platform: stored.platform,
    label: stored.label,
    createdAt: stored.createdAt,
  };
}

/** A local copy of the identity with a new label, used before the ledger catches up. */
export function withLabel(identity: DeviceIdentity, label: string): DeviceIdentity {
  return { ...identity, label: normalizeDeviceLabel(label) };
}

function requireKey(text: string, field: string): Uint8Array {
  const bytes = decodeBase64Url(text, KEY_BYTES);
  if (bytes === null) {
    throw new RelayError({ code: "RELAY_INTERNAL", message: `the stored identity field ${field} is not 32 bytes` });
  }
  return bytes;
}
