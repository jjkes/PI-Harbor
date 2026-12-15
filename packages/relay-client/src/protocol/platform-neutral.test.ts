import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/*
 * `@pi-harbor/relay-client/protocol` must stay platform-neutral: the mobile app
 * bundles it for Hermes, where `node:crypto`, `Buffer` and `process` do not
 * exist (detailed design §3.3, T-MC-09, T-MC-10). The two Node adapters are
 * the only exception, and they are reachable only through the `./node` entry.
 */

const PROTOCOL_DIR = new URL("./", import.meta.url);

/** The Node-only adapters: `KeyObject` conversion and the Node crypto provider. */
const NODE_ADAPTERS = new Set(["node-crypto.ts", "node-keys.ts"]);

const NODE_ONLY = [
  { pattern: /\bfrom\s+"node:[\w/]+"/, what: 'import from "node:*"' },
  { pattern: /\brequire\(\s*["']node:/, what: "require of node:*" },
  { pattern: /\bfrom\s+["']ws["']/, what: 'import from "ws"' },
  { pattern: /\bBuffer\b(?!\s*[,;)]\s*;?\s*\/\/)/, what: "use of Buffer" },
  { pattern: /\bprocess\.(env|platform|versions)\b/, what: "use of process" },
];

function sources(): { name: string; text: string }[] {
  return readdirSync(PROTOCOL_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts"))
    .filter((entry) => !NODE_ADAPTERS.has(entry.name))
    .map((entry) => ({
      name: entry.name,
      text: readFileSync(new URL(entry.name, PROTOCOL_DIR), "utf8"),
    }));
}

function importsOf(text: string): string[] {
  const specifiers: string[] = [];
  for (const match of text.matchAll(/\bfrom\s+"([^"]+)"/g)) specifiers.push(match[1]);
  return specifiers;
}

/** Everything the `./protocol` entry reaches through relative imports. */
function entryGraph(): Set<string> {
  const seen = new Set<string>();
  const queue = ["index.ts"];
  while (queue.length > 0) {
    const name = queue.pop() as string;
    if (seen.has(name)) continue;
    seen.add(name);
    const text = readFileSync(new URL(name, PROTOCOL_DIR), "utf8");
    for (const specifier of importsOf(text)) {
      if (!specifier.startsWith("./")) continue;
      const target = specifier.replace(/^\.\//, "").replace(/\.js$/, ".ts");
      queue.push(target);
    }
  }
  return seen;
}

describe("protocol core is platform-neutral", () => {
  it("has no runtime dependency on a Node builtin, Buffer, ws or process", () => {
    for (const { name, text } of sources()) {
      const body = text
        .split("\n")
        .filter((line) => !/^\s*(\*|\/\*|\/\/)/.test(line))
        .join("\n");
      for (const { pattern, what } of NODE_ONLY) {
        const found = body.match(pattern);
        expect({ file: name, presence: what, found: found?.[0] ?? null }).toEqual({
          file: name,
          presence: what,
          found: null,
        });
      }
    }
  });

  it("keeps the Node key adapters out of the ./protocol entry graph", () => {
    const graph = entryGraph();
    expect([...graph].filter((name) => NODE_ADAPTERS.has(name))).toEqual([]);
  });
});
