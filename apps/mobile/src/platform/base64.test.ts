import { describe, expect, it } from "vitest";

import { fromBase64, toBase64 } from "./base64";

/*
 * The Keystore bridge hands bytes over base64 (android app design §3.4), and
 * Hermes has neither `Buffer` nor `atob`/`btoa`. These cases pin the codec
 * against the values the native side (`android.util.Base64`, NO_WRAP) produces.
 */
describe("base64 for the keystore bridge", () => {
  it("matches the standard encodings, including both padding lengths", () => {
    const cases: [number[], string][] = [
      [[], ""],
      [[0x50], "UA=="],
      [[0x50, 0x49], "UEk="],
      [[0x50, 0x49, 0x2d], "UEkt"],
      [[0x00, 0xff, 0x10], "AP8Q"],
      [[0xfb, 0xff], "+/8="],
    ];
    for (const [bytes, expected] of cases) {
      expect({ bytes, encoded: toBase64(Uint8Array.from(bytes)) }).toEqual({ bytes, encoded: expected });
      expect(fromBase64(expected)).toEqual(Uint8Array.from(bytes));
    }
  });

  it("round-trips a random 256-byte secret", () => {
    const secret = Uint8Array.from({ length: 256 }, (_, index) => (index * 37) & 0xff);
    const decoded = fromBase64(toBase64(secret));
    expect(decoded).toEqual(secret);
  });

  it("rejects input that is not base64", () => {
    expect(fromBase64("A")).toBeNull();
    expect(fromBase64("not base64!")).toBeNull();
  });
});
