import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { canonicalJson, canonicalJsonBytes, type JcsValue } from "./canonical.js";

interface JcsVectors {
  readonly cases: readonly { readonly input: JcsValue; readonly expected: string }[];
}

// The same file the client and host-core are tested against: whichever side
// changes the encoding, this test fails.
const vectors = JSON.parse(
  readFileSync(new URL("../../../packages/relay-client/test/vectors/jcs.json", import.meta.url), "utf8"),
) as JcsVectors;
/** Present the encoder with a value its type forbids: the caller's way in for a rejection test. */
function notJcsValue(value: unknown): JcsValue {
  return value as JcsValue;
}

describe("canonicalJson locks packages/relay-client/test/vectors/jcs.json", () => {
  it.each(vectors.cases.map((testCase, index) => ({ ...testCase, index })))(
    "matches the independently computed vector $index",
    ({ input, expected }) => {
      expect(canonicalJson(input)).toBe(expected);
    },
  );
});

describe("canonicalJson", () => {
  it("uses UTF-16 code-unit ordering rather than code-point ordering", () => {
    const privateUse = String.fromCodePoint(0xe000);
    expect(canonicalJson({ [privateUse]: 1, "😀": 2 })).toBe(`{"😀":2,${JSON.stringify(privateUse)}:1}`);
  });

  it("omits undefined object members like JSON.stringify", () => {
    expect(canonicalJson({ present: 1, absent: undefined })).toBe('{"present":1}');
  });

  it("encodes negative zero as zero", () => {
    expect(canonicalJson(-0)).toBe("0");
    expect(canonicalJson([0, -0])).toBe("[0,0]");
  });

  it.each([
    ["a float", 1.5],
    ["NaN", Number.NaN],
    ["positive infinity", Number.POSITIVE_INFINITY],
    ["negative infinity", Number.NEGATIVE_INFINITY],
    ["an integer beyond the safe range", 2 ** 53],
    ["an unsafe negative integer", -(2 ** 53)],
    ["undefined", undefined],
    ["a bigint", 1n],
    ["a function", () => 1],
  ])("rejects %s", (_name, value) => {
    expect(() => canonicalJson(notJcsValue(value))).toThrow(TypeError);
  });

  it("rejects lone surrogates", () => {
    expect(() => canonicalJson("\uD800")).toThrow(/well-formed UTF-16/);
    expect(() => canonicalJson("\uDFFF")).toThrow(/well-formed UTF-16/);
    expect(() => canonicalJson({ "\uD800": 1 })).toThrow(TypeError);
    // A well-formed pair is one character, not two surrogates.
    expect(canonicalJson("\uD83D\uDE00")).toBe('"😀"');
  });

  it("rejects undefined array items and holes", () => {
    expect(() => canonicalJson(notJcsValue([undefined]))).toThrow(TypeError);
    expect(() => canonicalJson(notJcsValue(Array(1)))).toThrow(TypeError);
    expect(() => canonicalJson(notJcsValue([1, undefined, 2]))).toThrow(TypeError);
  });

  it("rejects cycles", () => {
    const cyclic: { self?: unknown } = {};
    cyclic.self = cyclic;
    expect(() => canonicalJson(notJcsValue(cyclic))).toThrow(/cycle/);
  });

  it("rejects non-plain objects", () => {
    expect(() => canonicalJson(notJcsValue(new Date(0)))).toThrow(/plain objects/);
    expect(() => canonicalJson(notJcsValue(new Map()))).toThrow(/plain objects/);
    class Box {
      readonly value = 1;
    }
    expect(() => canonicalJson(notJcsValue(new Box()))).toThrow(/plain objects/);
  });

  it("encodes a null-prototype object as a plain object", () => {
    const bare = Object.assign(Object.create(null) as Record<string, JcsValue>, { b: 1, a: 2 });
    expect(canonicalJson(bare)).toBe('{"a":2,"b":1}');
  });
});

describe("canonicalJsonBytes", () => {
  it("is the UTF-8 text of the canonical form", () => {
    expect(canonicalJsonBytes({ a: "中", b: [1, null] })).toEqual(
      new TextEncoder().encode('{"a":"中","b":[1,null]}'),
    );
  });

  it("is empty-free and byte-identical for equal values", () => {
    expect(canonicalJsonBytes(null)).toEqual(new TextEncoder().encode("null"));
    expect(canonicalJsonBytes({ b: 1, a: 2 })).toEqual(canonicalJsonBytes({ a: 2, b: 1 }));
  });
});
