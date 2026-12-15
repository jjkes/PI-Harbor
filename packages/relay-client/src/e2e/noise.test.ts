import { describe, expect, it } from "vitest";

import { nodeCrypto as crypto } from "../protocol/node-crypto.js";
import { initiateNoise, respondNoise } from "./noise.js";

function hex(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, "hex"));
}

// https://github.com/centromere/cacophony/blob/master/vectors/cacophony.txt
// Noise_IK_25519_AESGCM_SHA256, all six messages in wire order.
const local = hex("e61ef9919cde45dd5f82166404bd08e38bceb5dfdfded0a34c8df7ed542214d1");
const remote = hex("4a3acbfdb163dec651dfa3194dece676d437029c62a408b4c5ea9114246e4893");
const peer = hex("31e0303fd6418d2f8c0e78b91f22e8caed0fbe48656dcf4767e4834f701b8f62");
const prologue = hex("4a6f686e2047616c74");
const empty = new Uint8Array(0);
const failed = "E2E_HANDSHAKE_FAILED";
const invalid = "E2E_RECORD_INVALID";

function pair() {
  const a = initiateNoise(crypto, local, peer, prologue, empty);
  const b = respondNoise(crypto, remote, prologue, a.hs1);
  const reply = b.finish(empty);
  return { sender: a.finish(reply.hs2).cipher, receiver: reply.cipher };
}

function flip(bytes: Uint8Array, index: number): Uint8Array {
  const copy = new Uint8Array(bytes);
  copy[index] ^= 1;
  return copy;
}

describe("Noise_IK_25519_AESGCM_SHA256", () => {
  it("matches the cacophony handshake and both directions of transport", () => {
    const first = hex("4c756477696720766f6e204d69736573");
    const second = hex("4d757272617920526f746862617264");
    const a = initiateNoise(crypto, local, peer, prologue, first, hex("893e28b9dc6ca8d611ab664754b8ceb7bac5117349a4439a6b0569da977c464a"));
    expect(a.hs1).toEqual(
      hex(
        "ca35def5ae56cec33dc2036731ab14896bc4c75dbb07a61f879f8e3afa4c79444e417bc55c7a8166c993356c1be41ef67818a292426f3015" +
          "56c7f26b21d25ddb097153891a9a956cff47b83e63ad8d701c1342c209cff1ca5ecd43402762ac249e3bd3a4c0a145fe07cb5dae28ea13a3",
      ),
    );
    const b = respondNoise(crypto, remote, prologue, a.hs1, hex("bbdb4cdbd309f1a1f2e1456967fe288cadd6f712d65dc7b7793d5e63da6b375b"));
    expect(b.remotePublic).toEqual(crypto.x25519PublicKey(local));
    expect(b.payload).toEqual(first);
    const reply = b.finish(second);
    expect(reply.hs2).toEqual(
      hex("95ebc60d2b1fa672c1f46a8aa265ef51bfe38e7ccb39ec5be34069f144808843af2ccf9972e22afc67aeafcd25162f7f98c363b7762e3e4cb7d272e39f27a5"),
    );
    const result = a.finish(reply.hs2);
    expect(result.payload).toEqual(second);
    expect(() => a.finish(reply.hs2)).toThrow(failed);
    expect(() => b.finish(second)).toThrow(failed);
    const messages = [
      ["462e20412e20486179656b", "66acfc92e3197de166809e6d4d5d003dcc819a84bc3522ca53c9d9"],
      ["4361726c204d656e676572", "71f89aa6533a6de70b0826864dd75f60806ee40170c16290189eb3"],
      ["4a65616e2d426170746973746520536179", "4795a3423550c8bf00386bd496a3e2c76c10669d2a75ab8f79b5094c5412a25705"],
      ["457567656e2042f6686d20766f6e2042617765726b", "aa0bb39097555c918e40be82abc2b909eb79d9eb87adb07e268fc37323a6cf904fd01fb391"],
    ];
    const sides = [result.cipher, reply.cipher];
    for (const [i, [plain, sealed]] of messages.entries()) {
      expect(sides[i % 2].seal(hex(plain))).toEqual(hex(sealed));
      expect(sides[1 - (i % 2)].open(hex(sealed))).toEqual(hex(plain));
    }
  });

  it("keeps the original handshake state when caller-owned arrays change", () => {
    const key = local.slice();
    const a = initiateNoise(crypto, key, peer, empty, empty);
    const b = respondNoise(crypto, remote, empty, a.hs1);
    key.fill(0);
    a.hs1.fill(0);
    b.remotePublic.fill(0);
    const reply = b.finish(empty);
    expect(a.finish(reply.hs2).cipher.open(reply.cipher.seal(prologue))).toEqual(prologue);
  });

  it("authenticates the prologue, responder identity and every hs1 token", () => {
    const { hs1 } = initiateNoise(crypto, local, peer, prologue, prologue);
    expect(() => respondNoise(crypto, remote, empty, hs1)).toThrow(failed);
    expect(() => respondNoise(crypto, local, prologue, hs1)).toThrow(failed);
    for (const index of [0, 32, 79, 80, hs1.length - 1]) {
      expect(() => respondNoise(crypto, remote, prologue, flip(hs1, index))).toThrow(failed);
    }
  });

  it.each([0, 32, 47])("consumes the initiator even if hs2 byte %i is corrupt", (index) => {
    const a = initiateNoise(crypto, local, peer, empty, empty);
    const { hs2 } = respondNoise(crypto, remote, empty, a.hs1).finish(empty);
    expect(() => a.finish(flip(hs2, index))).toThrow(failed);
    expect(() => a.finish(hs2)).toThrow(failed);
  });

  it("rejects invalid key sizes, native DH failures and malformed or zero DH outputs", () => {
    expect(() => initiateNoise(crypto, empty, peer, empty, empty)).toThrow(failed);
    expect(() => initiateNoise(crypto, local, empty, empty, empty)).toThrow(failed);
    expect(() => initiateNoise(crypto, local, peer, empty, empty, empty)).toThrow(failed);
    expect(() => initiateNoise(crypto, local, new Uint8Array(32), empty, empty)).toThrow(failed);
    for (const secret of [new Uint8Array(32), new Uint8Array(31).fill(1)]) {
      const broken = { ...crypto, x25519: () => secret };
      expect(() => initiateNoise(broken, local, peer, empty, empty)).toThrow(failed);
    }
  });

  it("enforces message limits including keys and tags on both handshake flights", () => {
    const a = initiateNoise(crypto, local, peer, empty, new Uint8Array(65535 - 96));
    expect(a.hs1).toHaveLength(65535);
    const b = respondNoise(crypto, remote, empty, a.hs1);
    const reply = b.finish(new Uint8Array(65535 - 48));
    expect(reply.hs2).toHaveLength(65535);
    expect(a.finish(reply.hs2).payload).toHaveLength(65535 - 48);
    expect(() => initiateNoise(crypto, local, peer, empty, new Uint8Array(65536 - 96))).toThrow(failed);
    const fresh = respondNoise(crypto, remote, empty, a.hs1);
    expect(() => fresh.finish(new Uint8Array(65536 - 48))).toThrow(failed);
    expect(() => fresh.finish(empty)).toThrow(failed);
    for (const length of [95, 65536]) expect(() => respondNoise(crypto, remote, empty, new Uint8Array(length))).toThrow(failed);
    for (const length of [47, 65536]) {
      const offer = initiateNoise(crypto, local, peer, empty, empty);
      expect(() => offer.finish(new Uint8Array(length))).toThrow(failed);
    }
  });

  it("maintains independent counters across byte carry and accepts the largest valid record", () => {
    const { sender, receiver } = pair();
    const first = sender.seal(empty);
    expect(receiver.open(first)).toEqual(empty);
    for (let i = 1; i < 256; i++) expect(receiver.open(sender.seal(empty))).toEqual(empty);
    const afterCarry = sender.seal(empty);
    expect(afterCarry).not.toEqual(first);
    expect(receiver.open(afterCarry)).toEqual(empty);
    expect(sender.open(receiver.seal(prologue))).toEqual(prologue);
    const wire = sender.seal(new Uint8Array(65519));
    expect(wire).toHaveLength(65535);
    expect(receiver.open(wire)).toHaveLength(65519);
    expect(() => sender.seal(new Uint8Array(65520))).toThrow(invalid);
  });

  const invalidCases = ["tag", "short", "oversize", "replay", "reordered", "reflection"] as const;
  it.each(invalidCases)("permanently closes on %s", (kind) => {
    const { sender, receiver } = pair();
    const first = sender.seal(prologue);
    const second = sender.seal(prologue);
    expect(first).not.toEqual(second);
    if (kind === "replay") expect(receiver.open(first)).toEqual(prologue);
    const bad = {
      tag: flip(first, first.length - 1),
      short: new Uint8Array(15),
      oversize: new Uint8Array(65536),
      replay: first,
      reordered: second,
      reflection: receiver.seal(prologue),
    };
    expect(() => receiver.open(bad[kind])).toThrow(invalid);
    expect(() => receiver.open(kind === "replay" ? second : first)).toThrow(invalid);
    expect(() => receiver.seal(empty)).toThrow(invalid);
  });
});
