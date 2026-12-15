import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SIGNING_CONTEXTS, type LoginProofContent } from "@pi-harbor/shared/relay";
import { identity, genesis } from "../../test/ledger-fixtures.js";
import { decodeBase64Url, encodeBase64Url } from "./encoding.js";
import { nodeCrypto } from "./node-crypto.js";
import { signContent, signingBytes, unsignedEntry, verifyContent } from "./signing.js";
import { verifyStrict } from "./ed25519-strict.js";

interface SigningVectors {
  readonly login: LoginProofContent;
  readonly bytesHex: string;
}

const vectors = JSON.parse(readFileSync(new URL("../../test/vectors/signing.json", import.meta.url), "utf8")) as SigningVectors;

describe("appendix D signing content", () => {
  it("matches the independently computed framing vector", () => {
    expect(Buffer.from(signingBytes(SIGNING_CONTEXTS.login, vectors.login)).toString("hex")).toBe(vectors.bytesHex);
  });

  it("signs and verifies a login proof", () => {
    const device = identity(7);
    const signature = signContent(nodeCrypto, device.seed, SIGNING_CONTEXTS.login, vectors.login);
    expect(verifyContent(nodeCrypto, SIGNING_CONTEXTS.login, vectors.login, device.signPub, signature)).toBe(true);
    expect(verifyContent(nodeCrypto, SIGNING_CONTEXTS.link, vectors.login, device.signPub, signature)).toBe(false);
    expect(verifyContent(
        nodeCrypto,
        SIGNING_CONTEXTS.login,
        { ...vectors.login, deviceId: identity(8).deviceId },
        device.signPub,
        signature,
      )).toBe(false);
  });

  it("refuses a challenge that is not 32 bytes", () => {
    const device = identity(9);
    for (const length of [0, 31, 33]) {
      const content = { ...vectors.login, challenge: encodeBase64Url(new Uint8Array(length)) };
      expect(() => signingBytes(SIGNING_CONTEXTS.login, content)).toThrow(TypeError);
      expect(() => signContent(nodeCrypto, device.seed, SIGNING_CONTEXTS.login, content)).toThrow(TypeError);
      expect(verifyContent(nodeCrypto, SIGNING_CONTEXTS.login, content, device.signPub, "AA")).toBe(false);
    }
  });

  it("does not let a ledger signature impersonate a co-signature", () => {
    const device = identity(10);
    const content = unsignedEntry(genesis(device));
    const ledgerSignature = signContent(nodeCrypto, device.seed, SIGNING_CONTEXTS.ledger, content);
    const cosignSignature = signContent(nodeCrypto, device.seed, SIGNING_CONTEXTS.ledgerCosign, content);
    expect(ledgerSignature).not.toBe(cosignSignature);
    expect(verifyContent(nodeCrypto, SIGNING_CONTEXTS.ledgerCosign, content, device.signPub, ledgerSignature)).toBe(false);
    expect(verifyContent(nodeCrypto, SIGNING_CONTEXTS.ledger, content, device.signPub, cosignSignature)).toBe(false);
    expect(verifyStrict(
        device.signPub,
        signingBytes(SIGNING_CONTEXTS.ledger, content),
        decodeBase64Url(ledgerSignature, 64)!,
        nodeCrypto,
      )).toBe(true);
  });

  it("rejects unknown contexts and extra content fields", () => {
    expect(() => signingBytes("pi-relay.unknown.v1" as typeof SIGNING_CONTEXTS.login, vectors.login)).toThrow(TypeError);
    expect(() => signingBytes(SIGNING_CONTEXTS.login, { ...vectors.login, extra: true } as LoginProofContent)).toThrow(TypeError);
    expect(verifyContent(
        nodeCrypto,
        "pi-relay.unknown.v1" as typeof SIGNING_CONTEXTS.login,
        vectors.login,
        new Uint8Array(32),
        "AA",
      )).toBe(false);
  });
});
