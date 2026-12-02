import { createPrivateKey, createPublicKey, type KeyObject } from "node:crypto";

/**
 * Raw 32-byte keys and `KeyObject`s convert through fixed DER prefixes
 * (detailed design §3.2), so no ASN.1 parsing is involved.
 */
function hexBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

const PREFIX = {
  ed25519: {
    pkcs8: hexBytes("302e020100300506032b657004220420"),
    spki: hexBytes("302a300506032b6570032100"),
  },
  x25519: {
    pkcs8: hexBytes("302e020100300506032b656e04220420"),
    spki: hexBytes("302a300506032b656e032100"),
  },
} as const;

type Curve = keyof typeof PREFIX;
type Encoding = "pkcs8" | "spki";

const RAW_KEY_BYTES = 32;

function importRaw(curve: Curve, encoding: Encoding, raw: Uint8Array): KeyObject {
  if (raw.length !== RAW_KEY_BYTES) throw new RangeError(`a raw ${curve} key is ${RAW_KEY_BYTES} bytes`);
  const prefix = PREFIX[curve][encoding];
  const key = new Uint8Array(prefix.length + raw.length);
  key.set(prefix, 0);
  key.set(raw, prefix.length);
  // Node's key-import typing accepts Buffer rather than Uint8Array. This
  // module is the Node-specific key adapter; the protocol core stays on
  // Uint8Array.
  const der = Buffer.from(key.buffer, key.byteOffset, key.byteLength);
  return encoding === "pkcs8"
    ? createPrivateKey({ key: der, format: "der", type: "pkcs8" })
    : createPublicKey({ key: der, format: "der", type: "spki" });
}

export function ed25519PrivateKeyFromRaw(seed: Uint8Array): KeyObject {
  return importRaw("ed25519", "pkcs8", seed);
}

export function ed25519PublicKeyFromRaw(pub: Uint8Array): KeyObject {
  return importRaw("ed25519", "spki", pub);
}

export function x25519PrivateKeyFromRaw(secret: Uint8Array): KeyObject {
  return importRaw("x25519", "pkcs8", secret);
}

export function x25519PublicKeyFromRaw(pub: Uint8Array): KeyObject {
  return importRaw("x25519", "spki", pub);
}

function curveOf(key: KeyObject): Curve {
  const type = key.asymmetricKeyType;
  if (type !== "ed25519" && type !== "x25519") throw new TypeError("expected an Ed25519 or X25519 key");
  return type;
}

function exportRaw(key: KeyObject, encoding: Encoding): Uint8Array {
  const prefix = PREFIX[curveOf(key)][encoding];
  const der =
    encoding === "pkcs8" ? key.export({ format: "der", type: "pkcs8" }) : key.export({ format: "der", type: "spki" });
  if (der.length !== prefix.length + RAW_KEY_BYTES || !der.subarray(0, prefix.length).equals(prefix)) {
    throw new Error("unexpected DER encoding of a raw key");
  }
  return new Uint8Array(der.subarray(prefix.length));
}

/** The raw 32-byte public key of an Ed25519 or X25519 key, public or private. */
export function rawPublicKey(key: KeyObject): Uint8Array {
  return exportRaw(key.type === "private" ? createPublicKey(key) : key, "spki");
}

/** The raw 32-byte private key: the Ed25519 seed or the X25519 scalar. */
export function rawPrivateKey(key: KeyObject): Uint8Array {
  if (key.type !== "private") throw new TypeError("expected a private key");
  return exportRaw(key, "pkcs8");
}
