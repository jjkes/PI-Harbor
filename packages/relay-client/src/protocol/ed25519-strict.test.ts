import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { verifyStrict } from "./ed25519-strict.js";
import { nodeCrypto } from "./node-crypto.js";

interface EdVectors {
  readonly rfc8032: readonly { readonly name: string; readonly publicKey: string; readonly message: string; readonly signature: string }[];
  readonly cases: readonly {
    readonly name: string;
    readonly publicKey: string;
    readonly message: string;
    readonly signature: string;
    readonly expected: boolean;
    readonly rule: string;
  }[];
}

const vectors = JSON.parse(readFileSync(new URL("../../test/vectors/ed25519.json", import.meta.url), "utf8")) as EdVectors;

describe("verifyStrict", () => {
  it.each(vectors.rfc8032)("accepts $name", ({ publicKey, message, signature }) => {
    expect(verifyStrict(Buffer.from(publicKey, "hex"), Buffer.from(message, "hex"), Buffer.from(signature, "hex"), nodeCrypto)).toBe(true);
  });

  it.each(vectors.cases)("$name ($rule)", ({ publicKey, message, signature, expected }) => {
    expect(verifyStrict(Buffer.from(publicKey, "hex"), Buffer.from(message, "hex"), Buffer.from(signature, "hex"), nodeCrypto)).toBe(expected);
  });

  it("rejects a wrong message and malformed lengths", () => {
    const vector = vectors.rfc8032[0];
    const pub = Buffer.from(vector.publicKey, "hex");
    const sig = Buffer.from(vector.signature, "hex");
    expect(verifyStrict(pub, Buffer.from("wrong"), sig, nodeCrypto)).toBe(false);
    expect(verifyStrict(pub.subarray(0, 31), Buffer.alloc(0), sig, nodeCrypto)).toBe(false);
    expect(verifyStrict(pub, Buffer.alloc(0), sig.subarray(0, 63), nodeCrypto)).toBe(false);
  });
});
