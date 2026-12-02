import { readFileSync } from "node:fs";
import { DEVICE_ID_PATTERN } from "@pi-harbor/shared/relay";
import { describe, expect, it } from "vitest";
import { crockfordBase32, deviceIdFromSignPub } from "./device-id.js";

interface IdVectors {
  readonly signPubHex: string;
  readonly deviceId: string;
  readonly wrapPubHex: string;
  readonly base32Of32Bytes: string;
}

// Shared with the client package, so both sides derive the same deviceId.
const vectors = JSON.parse(
  readFileSync(new URL("../../../packages/relay-client/test/vectors/ids.json", import.meta.url), "utf8"),
) as IdVectors;

describe("device-id locks packages/relay-client/test/vectors/ids.json", () => {
  it("derives the vector deviceId from the vector signing key", () => {
    const signPub = Buffer.from(vectors.signPubHex, "hex");
    expect(deviceIdFromSignPub(signPub)).toBe(vectors.deviceId);
  });

  it("matches the independent base32 vector for the bytes 00 01 .. 1f", () => {
    // `wrapPubHex` is exactly the counter the client test encodes for this vector.
    const wrapPub = Buffer.from(vectors.wrapPubHex, "hex");
    expect(crockfordBase32(wrapPub)).toBe(vectors.base32Of32Bytes);
    expect(crockfordBase32(new Uint8Array(32).map((_, index) => index))).toBe(vectors.base32Of32Bytes);
  });
});

describe("crockfordBase32", () => {
  it("pads the final group with zero bits and adds no padding characters", () => {
    expect(crockfordBase32(new Uint8Array())).toBe("");
    expect(crockfordBase32(new Uint8Array([0]))).toBe("00");
    expect(crockfordBase32(new Uint8Array([1]))).toBe("04");
    expect(crockfordBase32(new Uint8Array([0xff]))).toBe("zw");
    // 32 bytes are 51.2 groups, so the last character carries four zero bits.
    expect(crockfordBase32(new Uint8Array(32))).toBe("0".repeat(52));
  });

  it("uses only the Crockford alphabet, without i, l, o or u", () => {
    const all = new Uint8Array(256).map((_, index) => index);
    expect(crockfordBase32(all)).toMatch(/^[0-9a-hjkmnp-tv-z]+$/);
  });
});

describe("deviceIdFromSignPub", () => {
  it("is 26 characters of the shared deviceId pattern", () => {
    const signPub = Buffer.from(vectors.signPubHex, "hex");
    const deviceId = deviceIdFromSignPub(signPub);
    expect(deviceId).toHaveLength(26);
    expect(deviceId).toMatch(new RegExp(DEVICE_ID_PATTERN));
    expect(deviceId.startsWith(vectors.deviceId)).toBe(true);
  });

  it("rejects a key that is not 32 bytes", () => {
    expect(() => deviceIdFromSignPub(new Uint8Array(0))).toThrow(RangeError);
    expect(() => deviceIdFromSignPub(new Uint8Array(31))).toThrow(RangeError);
    expect(() => deviceIdFromSignPub(new Uint8Array(33))).toThrow(RangeError);
  });

  it("is stable for the same key and different for another", () => {
    const key = Buffer.from(vectors.signPubHex, "hex");
    const other = new Uint8Array(key);
    other[31] ^= 0x01;
    expect(deviceIdFromSignPub(key)).toBe(deviceIdFromSignPub(new Uint8Array(key)));
    expect(deviceIdFromSignPub(other)).not.toBe(deviceIdFromSignPub(key));
  });
});
