import { createPrivateKey, type KeyObject, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { SIGNING_CONTEXTS, type SigningContext } from "@pi-harbor/shared/relay";
import { describe, expect, it } from "vitest";
import { encodeBase64Url } from "../base64url.js";
import { signingBytes, verifySignature, verifyStrict } from "./verify.js";

interface Ed25519Vectors {
  readonly rfc8032: readonly {
    readonly name: string;
    readonly secretKey: string;
    readonly publicKey: string;
    readonly message: string;
    readonly signature: string;
  }[];
  readonly cases: readonly {
    readonly name: string;
    readonly publicKey: string;
    readonly message: string;
    readonly signature: string;
    readonly expected: boolean;
    readonly rule: string;
  }[];
}

/** The appendix D login content, as the client signs it. */
type LoginContent = {
  readonly relayOrigin: string;
  readonly deviceId: string;
  readonly challenge: string;
};

interface SigningVectors {
  readonly login: LoginContent;
  readonly bytesHex: string;
}

const vectorsDir = new URL("../../../../packages/relay-client/test/vectors/", import.meta.url);
const ed25519 = JSON.parse(readFileSync(new URL("ed25519.json", vectorsDir), "utf8")) as Ed25519Vectors;
const signing = JSON.parse(readFileSync(new URL("signing.json", vectorsDir), "utf8")) as SigningVectors;

/** DER prefix of an Ed25519 PKCS#8 private key (detailed design §3.2). */
const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

function hexOf(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

function bytesOf(hex: string): Uint8Array {
  return Buffer.from(hex, "hex");
}

function privateKeyOf(seedHex: string): KeyObject {
  const der = Buffer.concat([PKCS8_PREFIX, Buffer.from(seedHex, "hex")]);
  return createPrivateKey({ key: der, format: "der", type: "pkcs8" });
}

describe("verifyStrict locks packages/relay-client/test/vectors/ed25519.json", () => {
  it.each(ed25519.rfc8032)("accepts $name", ({ publicKey, message, signature }) => {
    expect(verifyStrict(bytesOf(publicKey), bytesOf(message), bytesOf(signature))).toBe(true);
  });

  it.each(ed25519.cases)("$name ($rule)", ({ publicKey, message, signature, expected }) => {
    expect(verifyStrict(bytesOf(publicKey), bytesOf(message), bytesOf(signature))).toBe(expected);
  });
});

describe("verifyStrict", () => {
  it("rejects a wrong message", () => {
    // RFC 8032 §7.1 TEST 2 signs the single byte 0x72.
    const vector = ed25519.rfc8032[1]!;
    const pub = bytesOf(vector.publicKey);
    const signature = bytesOf(vector.signature);
    expect(verifyStrict(pub, bytesOf("72"), signature)).toBe(true);
    expect(verifyStrict(pub, bytesOf("00"), signature)).toBe(false);
    expect(verifyStrict(pub, new Uint8Array(0), signature)).toBe(false);
  });

  it("rejects a wrong length instead of throwing", () => {
    const vector = ed25519.rfc8032[0]!;
    const pub = bytesOf(vector.publicKey);
    const signature = bytesOf(vector.signature);
    expect(verifyStrict(pub.subarray(0, 31), new Uint8Array(0), signature)).toBe(false);
    expect(verifyStrict(pub, new Uint8Array(0), signature.subarray(0, 63))).toBe(false);
    expect(verifyStrict(new Uint8Array(0), new Uint8Array(0), new Uint8Array(0))).toBe(false);
  });
});

describe("signingBytes locks packages/relay-client/test/vectors/signing.json", () => {
  it("frames the login content as context || 0x00 || JCS(content)", () => {
    expect(hexOf(signingBytes(SIGNING_CONTEXTS.login, signing.login))).toBe(signing.bytesHex);
  });

  it("throws for a context that is not a signing context", () => {
    const unknown = "pi-relay.unknown.v1" as SigningContext;
    expect(() => signingBytes(unknown, signing.login)).toThrow(TypeError);
  });

  it("throws for content without a canonical form", () => {
    expect(() => signingBytes(SIGNING_CONTEXTS.login, { challenge: 1.5 })).toThrow(TypeError);
    expect(() => signingBytes(SIGNING_CONTEXTS.login, "\uD800")).toThrow(TypeError);
  });
});

describe("verifySignature", () => {
  const seed = ed25519.rfc8032[0]!.secretKey;
  const publicKeyBase64Url = encodeBase64Url(bytesOf(ed25519.rfc8032[0]!.publicKey));

  function loginSignature(): string {
    return encodeBase64Url(sign(null, signingBytes(SIGNING_CONTEXTS.login, signing.login), privateKeyOf(seed)));
  }

  it("accepts a signature the matching key made for that context", () => {
    const signature = loginSignature();
    expect(verifySignature(SIGNING_CONTEXTS.login, publicKeyBase64Url, signing.login, signature)).toBe(true);
  });

  it("rejects the same signature under another context", () => {
    const signature = loginSignature();
    expect(verifySignature(SIGNING_CONTEXTS.ack, publicKeyBase64Url, signing.login, signature)).toBe(false);
  });

  it("rejects other content under the signature's context", () => {
    const signature = loginSignature();
    const tampered: LoginContent = { ...signing.login, challenge: encodeBase64Url(new Uint8Array(32).fill(7)) };
    expect(verifySignature(SIGNING_CONTEXTS.login, publicKeyBase64Url, tampered, signature)).toBe(false);
  });

  it("returns false instead of throwing for a non-canonical base64url key", () => {
    const signature = loginSignature();
    for (const key of ["AA", "AA==", `+${publicKeyBase64Url.slice(1)}`, "not base64url!", "", `${publicKeyBase64Url}=`]) {
      expect(verifySignature(SIGNING_CONTEXTS.login, key, signing.login, signature)).toBe(false);
    }
  });

  it("returns false instead of throwing for a malformed signature", () => {
    const signature = loginSignature();
    for (const candidate of ["", "AA", `${signature}=`, signature.slice(0, -1)]) {
      expect(verifySignature(SIGNING_CONTEXTS.login, publicKeyBase64Url, signing.login, candidate)).toBe(false);
    }
  });

  it("returns false instead of throwing for a field that is not a string", () => {
    const signature = loginSignature();
    // As the route layer sees it: the field was JSON, so its type is a claim.
    const notAString = JSON.parse("42") as string;
    expect(verifySignature(SIGNING_CONTEXTS.login, notAString, signing.login, signature)).toBe(false);
    expect(verifySignature(SIGNING_CONTEXTS.login, publicKeyBase64Url, signing.login, notAString)).toBe(false);
  });

  it("returns false instead of throwing for content without a canonical form", () => {
    const signature = loginSignature();
    expect(verifySignature(SIGNING_CONTEXTS.login, publicKeyBase64Url, { challenge: Number.NaN }, signature)).toBe(false);
  });
});
