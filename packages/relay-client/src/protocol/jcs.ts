/**
 * Restricted RFC 8785 canonical JSON (detailed design §3.2). It encodes only
 * what signed content holds: objects, arrays, strings, booleans, `null` and
 * safe integers. Anything else throws, so two implementations can never
 * disagree about the bytes of a float or an exotic value.
 */
export type JcsValue =
  | null
  | boolean
  | number
  | string
  | readonly JcsValue[]
  | { readonly [key: string]: JcsValue | undefined };

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/**
 * Canonical JSON text of `value`. Object members whose value is `undefined`
 * are omitted, as `JSON.stringify` omits them; an `undefined` array item
 * throws.
 */
export function canonicalJson(value: JcsValue): string {
  return encode(value, new Set());
}

function encode(value: unknown, ancestors: Set<object>): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isSafeInteger(value)) throw new TypeError("canonical JSON only encodes safe integers");
      return String(value);
    case "string":
      return encodeString(value);
    case "object":
      return encodeContainer(value, ancestors);
    default:
      throw new TypeError(`canonical JSON cannot encode a value of type ${typeof value}`);
  }
}

function encodeString(text: string): string {
  if (LONE_SURROGATE.test(text)) throw new TypeError("canonical JSON strings must be well-formed UTF-16");
  // ECMAScript string serialization is the one RFC 8785 §3.2.2.2 specifies.
  return JSON.stringify(text);
}

/** UTF-16 code unit order (RFC 8785 §3.2.3). */
function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

function encodeContainer(value: object, ancestors: Set<object>): string {
  if (ancestors.has(value)) throw new TypeError("canonical JSON cannot encode a cycle");
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const items: string[] = [];
      for (let index = 0; index < value.length; index++) {
        if (!(index in value) || value[index] === undefined) {
          throw new TypeError("canonical JSON arrays cannot hold holes or undefined");
        }
        items.push(encode(value[index], ancestors));
      }
      return `[${items.join(",")}]`;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError("canonical JSON only encodes plain objects");
    }
    const members: string[] = [];
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record).sort(compareCodeUnits)) {
      const member = record[key];
      if (member === undefined) continue;
      members.push(`${encodeString(key)}:${encode(member, ancestors)}`);
    }
    return `{${members.join(",")}}`;
  } finally {
    ancestors.delete(value);
  }
}
