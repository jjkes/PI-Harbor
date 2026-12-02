import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { canonicalJson, type JcsValue } from "./jcs.js";

interface JcsVectors {
  readonly cases: readonly { readonly input: JcsValue; readonly expected: string }[];
}

const vectors = JSON.parse(
  readFileSync(new URL("../../test/vectors/jcs.json", import.meta.url), "utf8"),
) as JcsVectors;

describe("canonicalJson", () => {
  it.each(vectors.cases.map((testCase, index) => ({ ...testCase, index })))(
    "matches the independently computed vector $index",
    ({ input, expected }) => {
      expect(canonicalJson(input)).toBe(expected);
    },
  );

  it("uses UTF-16 code-unit ordering rather than code-point ordering", () => {
    const privateUse = String.fromCodePoint(0xe000);
    const expected = `{"😀":2,${JSON.stringify(privateUse)}:1}`;
    expect(canonicalJson({ [privateUse]: 1, "😀": 2 })).toBe(expected);
  });

  it("omits undefined object members like JSON.stringify", () => {
    expect(canonicalJson({ present: 1, absent: undefined })).toBe('{"present":1}');
  });

  it("encodes negative zero as zero", () => {
    expect(canonicalJson(-0)).toBe("0");
  });

  it.each([
    ["a float", 1.5],
    ["NaN", Number.NaN],
    ["infinity", Number.POSITIVE_INFINITY],
    ["an unsafe integer", Number.MAX_SAFE_INTEGER + 1],
    ["a bigint", 1n],
    ["undefined", undefined],
    ["a function", () => 1],
  ])("rejects %s", (_name, value) => {
    expect(() => canonicalJson(value as JcsValue)).toThrow(TypeError);
  });

  it("rejects lone surrogates", () => {
    expect(() => canonicalJson("\uD800")).toThrow(/well-formed UTF-16/);
    expect(() => canonicalJson({ "\uDFFF": 1 })).toThrow(TypeError);
  });

  it("rejects undefined array items and holes", () => {
    expect(() => canonicalJson([undefined] as JcsValue)).toThrow(TypeError);
    expect(() => canonicalJson(Array(1) as JcsValue)).toThrow(TypeError);
  });

  it("rejects cycles and non-plain objects", () => {
    const cyclic: { self?: unknown } = {};
    cyclic.self = cyclic;
    expect(() => canonicalJson(cyclic as JcsValue)).toThrow(/cycle/);
    expect(() => canonicalJson(new Date(0) as JcsValue)).toThrow(/plain objects/);
  });
});
