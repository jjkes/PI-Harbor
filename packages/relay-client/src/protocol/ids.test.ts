import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { crockfordBase32, deviceIdFromSignPub, fingerprintOf, recoveryRecipientId } from "./ids.js";
import { decodeBase64Url, encodeBase64Url } from "./encoding.js";
import { nodeCrypto } from "./node-crypto.js";

interface IdVectors {
  readonly signPubHex: string;
  readonly deviceId: string;
  readonly fingerprint: string;
  readonly wrapPubHex: string;
  readonly recoveryRecipientId: string;
  readonly base32Of32Bytes: string;
}

const vectors = JSON.parse(readFileSync(new URL("../../test/vectors/ids.json", import.meta.url), "utf8")) as IdVectors;

describe("relay identifiers", () => {
  it("matches the independent SHA-256/base32 vectors", () => {
    const signPub = Buffer.from(vectors.signPubHex, "hex");
    const wrapPub = Buffer.from(vectors.wrapPubHex, "hex");
    expect(crockfordBase32(new Uint8Array(32).map((_, index) => index))).toBe(vectors.base32Of32Bytes);
    expect(deviceIdFromSignPub(signPub, nodeCrypto)).toBe(vectors.deviceId);
    expect(fingerprintOf(vectors.deviceId)).toBe(vectors.fingerprint);
    expect(recoveryRecipientId(wrapPub, nodeCrypto)).toBe(vectors.recoveryRecipientId);
  });

  it("rejects malformed identifiers instead of guessing", () => {
    expect(() => fingerprintOf("not-a-device")).toThrow(TypeError);
    expect(() => deviceIdFromSignPub(new Uint8Array(31), nodeCrypto)).toThrow(RangeError);
    expect(() => recoveryRecipientId(new Uint8Array(31), nodeCrypto)).toThrow(RangeError);
  });

  it("uses canonical unpadded base64url", () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 255]);
    const encoded = encodeBase64Url(bytes);
    expect(decodeBase64Url(encoded)).toEqual(bytes);
    expect(decodeBase64Url(`${encoded}=`)).toBeNull();
    expect(decodeBase64Url("A")).toBeNull();
    expect(decodeBase64Url("AB")).toBeNull(); // non-zero trailing bits
    expect(decodeBase64Url("AA", 1)).toEqual(new Uint8Array([0]));
    expect(decodeBase64Url("AA", 2)).toBeNull();
  });
});
