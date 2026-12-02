/**
 * Restricted RFC 8785 canonical JSON (detailed design §3.2). Signed relay
 * content holds only objects, arrays, strings, booleans, `null` and safe
 * integers, so everything else throws: two implementations can then never
 * disagree about the bytes of a float or of an exotic value. The vectors in
 * `packages/relay-client/test/vectors/jcs.json` are shared with the client and
 * with host-core's HPKE `info` encoder.
 */
export type JcsValue =
  | null
  | boolean
  | number
  | string
  | readonly JcsValue[]
  | { readonly [key: string]: JcsValue | undefined };

const UTF8 = new TextEncoder();

/** A high surrogate without its low one, or a low surrogate without its high one. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** RFC 8785 (JCS) text, restricted to what signed relay content holds. */
export function canonicalJson(value: JcsValue): string {
  return encode(value, new Set());
}

/** The same text as UTF-8 bytes. */
export function canonicalJsonBytes(value: JcsValue): Uint8Array {
  // The text has no lone surrogates, so it round-trips through UTF-8 exactly.
  return UTF8.encode(canonicalJson(value));
}

function encode(value: unknown, ancestors: Set<object>): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      // Integers only: a float has no byte spelling both sides must agree on.
      // A safe integer also covers -0, which String() writes as "0".
      if (!Number.isSafeInteger(value)) throw new TypeError("canonical JSON only encodes safe integers");
      return String(value);
    case "string":
      return encodeString(value);
    case "object":
      return encodeContainer(value, ancestors);
    default:
      // undefined, function, symbol, bigint.
      throw new TypeError(`canonical JSON cannot encode a value of type ${typeof value}`);
  }
}

function encodeString(text: string): string {
  if (LONE_SURROGATE.test(text)) throw new TypeError("canonical JSON strings must be well-formed UTF-16");
  // ECMAScript string serialization is the one RFC 8785 §3.2.2.2 specifies.
  return JSON.stringify(text);
}

/** UTF-16 code unit order (RFC 8785 §3.2.3), which is JavaScript's `<` on strings. */
function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

function encodeContainer(value: object, ancestors: Set<object>): string {
  // `ancestors` is the path from the root: a repeat means a cycle, not a
  // value that appears twice in two places.
  if (ancestors.has(value)) throw new TypeError("canonical JSON cannot encode a cycle");
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const items = value as readonly unknown[];
      const encoded: string[] = [];
      for (let index = 0; index < items.length; index++) {
        // A hole reads as undefined; neither may become an array item.
        if (!(index in items) || items[index] === undefined) {
          throw new TypeError("canonical JSON arrays cannot hold holes or undefined");
        }
        encoded.push(encode(items[index], ancestors));
      }
      return `[${encoded.join(",")}]`;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError("canonical JSON only encodes plain objects");
    }
    const record = value as Record<string, unknown>;
    const members: string[] = [];
    for (const key of Object.keys(record).sort(compareCodeUnits)) {
      const member = record[key];
      // Omitted exactly where JSON.stringify omits it.
      if (member === undefined) continue;
      members.push(`${encodeString(key)}:${encode(member, ancestors)}`);
    }
    return `{${members.join(",")}}`;
  } finally {
    ancestors.delete(value);
  }
}
