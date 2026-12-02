import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { PairingAcceptMacContent, PairingJoinMacContent } from "@pi-harbor/shared/relay";
import {
  computeAcceptMac,
  computeJoinMac,
  decodePairingCode,
  derivePairingKeys,
  encodePairingCode,
  PAIRING_SECRET_BYTES,
  verifyAcceptMac,
  verifyJoinMac,
} from "./pairing-codes.js";

import { nodeCrypto } from "./node-crypto.js";

interface PairingVectors {
  readonly secretHex: string;
  readonly code: string;
  readonly pairingId: string;
  readonly macKeyHex: string;
  readonly join: PairingJoinMacContent;
  readonly mac1: string;
  readonly accept: PairingAcceptMacContent;
  readonly mac2: string;
}

const vectors = JSON.parse(readFileSync(new URL("../../test/vectors/pairing.json", import.meta.url), "utf8")) as PairingVectors;
const secret = Buffer.from(vectors.secretHex, "hex");

describe("pairing codes", () => {
  it("matches the independently computed code and HKDF vectors", () => {
    expect(encodePairingCode(secret)).toBe(vectors.code);
    expect(decodePairingCode(vectors.code)).toEqual(new Uint8Array(secret));
    const keys = derivePairingKeys(secret, nodeCrypto);
    expect(keys.pairingId).toBe(vectors.pairingId);
    expect(Buffer.from(keys.macKey).toString("hex")).toBe(vectors.macKeyHex);
  });

  it("normalizes case, whitespace, hyphens and ambiguous letters", () => {
    expect(decodePairingCode(vectors.code.toLowerCase())).toEqual(new Uint8Array(secret));
    expect(decodePairingCode(vectors.code.replaceAll("-", " "))).toEqual(new Uint8Array(secret));
    const ones = "1111-1111-1111-1111-1111";
    expect(decodePairingCode("IIII-IIII-IIII-IIII-IIII")).toEqual(decodePairingCode(ones));
    expect(decodePairingCode("LLLL-LLLL-LLLL-LLLL-LLLL")).toEqual(decodePairingCode(ones));
    expect(decodePairingCode("OOOO-OOOO-OOOO-OOOO-OOOO")).toEqual(decodePairingCode("0000-0000-0000-0000-0000"));
  });

  it("rejects U, other characters and the wrong length", () => {
    for (const input of ["UUUU-UUUU-UUUU-UUUU-UUUU", "1111", `${vectors.code}1`, "!!!!-!!!!-!!!!-!!!!-!!!!"]) {
      expect(decodePairingCode(input)).toBeNull();
    }
  });

  it("round-trips the boundary 100-bit secrets", () => {
    for (const value of [new Uint8Array(PAIRING_SECRET_BYTES), Uint8Array.from([0x0f, ...new Uint8Array(12).fill(255)]), secret]) {
      expect(decodePairingCode(encodePairingCode(value))).toEqual(new Uint8Array(value));
    }
    expect(() => encodePairingCode(new Uint8Array(12))).toThrow(RangeError);
    expect(() => encodePairingCode(Uint8Array.from([0x10, ...new Uint8Array(12)]))).toThrow(RangeError);
  });
});

describe("pairing MACs", () => {
  it("matches the independent mac1 and mac2 vectors", () => {
    const keys = derivePairingKeys(secret, nodeCrypto);
    expect(computeJoinMac(keys.macKey, vectors.join, nodeCrypto)).toBe(vectors.mac1);
    expect(computeAcceptMac(keys.macKey, vectors.accept, nodeCrypto)).toBe(vectors.mac2);
    expect(verifyJoinMac(keys.macKey, vectors.join, vectors.mac1, nodeCrypto)).toBe(true);
    expect(verifyAcceptMac(keys.macKey, vectors.accept, vectors.mac2, nodeCrypto)).toBe(true);
  });

  it("binds the account, pairing id and complete descriptor", () => {
    const keys = derivePairingKeys(secret, nodeCrypto);
    const changedAccount = { ...vectors.join, account: "OTk5OTk5OTk5OTk5OTk5OQ" };
    const changedLabel = { ...vectors.join, descriptor: { ...vectors.join.descriptor, label: "Other" } };
    const changedPairing = { ...vectors.join, pairingId: "AAAAAAAAAAA" };
    for (const content of [changedAccount, changedLabel, changedPairing]) {
      expect(verifyJoinMac(keys.macKey, content, vectors.mac1, nodeCrypto)).toBe(false);
    }
    expect(verifyAcceptMac(keys.macKey, { ...vectors.accept, headHash: vectors.accept.genesisHash }, vectors.mac2, nodeCrypto)).toBe(false);
  });

  it("rejects malformed MACs and invalid content", () => {
    const keys = derivePairingKeys(secret, nodeCrypto);
    expect(verifyJoinMac(keys.macKey, vectors.join, "not-base64", nodeCrypto)).toBe(false);
    expect(verifyJoinMac(keys.macKey, { ...vectors.join, purpose: "accept" } as PairingJoinMacContent, vectors.mac1, nodeCrypto)).toBe(false);
    expect(() => computeJoinMac(new Uint8Array(31), vectors.join, nodeCrypto)).toThrow(RangeError);
  });
});
