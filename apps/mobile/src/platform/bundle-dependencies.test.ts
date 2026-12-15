import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/*
 * T-MC-10 (android app design §3.1, §3.3): the app's bundle graph must not reach
 * Node builtins, `ws`, Electron, or the server half of `@pi-harbor/agent-host`,
 * and it may use only four workspace packages. Metro enforces the workspace
 * allowlist at resolve time; this test fails first, in CI, with a readable
 * message.
 */

const SRC = new URL("../", import.meta.url);

/** The only workspace packages the app may bundle (§3.1). */
const ALLOWED_WORKSPACE_PACKAGES = ["@pi-harbor/shared", "@pi-harbor/racp", "@pi-harbor/relay-client", "@pi-harbor/i18n"];

const FORBIDDEN = [
  { name: "Node builtin", test: (spec: string) => spec.startsWith("node:") },
  { name: "ws", test: (spec: string) => spec === "ws" },
  { name: "electron", test: (spec: string) => spec === "electron" || spec.startsWith("electron/") },
  { name: "server-side agent host", test: (spec: string) => spec === "@pi-harbor/agent-host" },
  {
    name: "Node wiring of the relay client",
    test: (spec: string) => spec === "@pi-harbor/relay-client/node",
  },
  { name: "React Native server renderer", test: (spec: string) => spec === "react-dom/server" },
];

function sourceFiles(directory: URL): URL[] {
  const files: URL[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const child = new URL(entry.isDirectory() ? `${entry.name}/` : entry.name, directory);
    if (entry.isDirectory()) {
      files.push(...sourceFiles(child));
      continue;
    }
    if (!/\.tsx?$/.test(entry.name)) continue;
    // Tests may reach the Node reference provider on purpose (T-MC-09).
    if (/\.test\.tsx?$/.test(entry.name)) continue;
    files.push(child);
  }
  return files;
}

function specifiersOf(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(/\bfrom\s+"([^"]+)"/g)) found.push(match[1]);
  for (const match of text.matchAll(/\bimport\(\s*"([^"]+)"\s*\)/g)) found.push(match[1]);
  for (const match of text.matchAll(/\brequire\(\s*"([^"]+)"\s*\)/g)) found.push(match[1]);
  return found;
}

function workspaceName(specifier: string): string | null {
  if (!specifier.startsWith("@pi-harbor/")) return null;
  const parts = specifier.split("/");
  return parts.slice(0, 2).join("/");
}

describe("app bundle dependencies", () => {
  const files = sourceFiles(SRC);

  it("finds the app sources", () => {
    expect(files.length).toBeGreaterThan(5);
  });

  it("imports no Node builtin, ws, Electron or server-side code", () => {
    const violations: { file: string; specifier: string; rule: string }[] = [];
    for (const file of files) {
      for (const specifier of specifiersOf(readFileSync(file, "utf8"))) {
        for (const rule of FORBIDDEN) {
          if (rule.test(specifier)) {
            violations.push({ file: decodeURIComponent(file.pathname), specifier, rule: rule.name });
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("uses only the four allowed workspace packages", () => {
    const violations: { file: string; specifier: string }[] = [];
    for (const file of files) {
      for (const specifier of specifiersOf(readFileSync(file, "utf8"))) {
        const name = workspaceName(specifier);
        if (name === null) continue;
        if (!ALLOWED_WORKSPACE_PACKAGES.includes(name)) {
          violations.push({ file: decodeURIComponent(file.pathname), specifier });
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
