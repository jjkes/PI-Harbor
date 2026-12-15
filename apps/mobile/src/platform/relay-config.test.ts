import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { isValidRelayOrigin, relayIsConfigured, resolveBuildRelayConfig } from "./relay-config";

/*
 * T-MC-04 and the runtime half of T-MC-03 (android app design §1.3, §1.4): what
 * the app bundles is byte-for-byte what `scripts/relay-config.mjs` produces, and
 * the app treats anything else as unconfigured rather than connecting somewhere
 * the build never approved.
 */

const appRoot = new URL("../../", import.meta.url);
const repoRoot = new URL("../../../../", import.meta.url);
const generated = fileURLToPath(new URL("src/generated/relay-config.ts", appRoot));

function generateInto(directory: string): string {
  const output = join(directory, "relay-config.ts");
  execFileSync(
    process.execPath,
    [
      fileURLToPath(new URL("scripts/relay-config.mjs", repoRoot)),
      // The checked-in `config/relay.json` is a development loopback origin, so
      // the app's default build is the development build (§1.2).
      "--dev",
      "--root",
      fileURLToPath(repoRoot),
      "--out",
      output,
    ],
    { stdio: "pipe" },
  );
  return readFileSync(output, "utf8");
}

describe("generated relay configuration", () => {
  it("is exactly what the build script writes", () => {
    const directory = mkdtempSync(join(tmpdir(), "pi-relay-config-"));
    expect(generateInto(directory)).toBe(readFileSync(generated, "utf8"));
  });

  it("is not committed: the build produces it", () => {
    const ignore = readFileSync(new URL(".gitignore", appRoot), "utf8");
    expect(ignore).toContain("src/generated/");
  });
});

describe("runtime relay guard", () => {
  it("accepts a canonical https origin only", () => {
    expect(isValidRelayOrigin("https://relay.example.com", { dev: false })).toBe(true);
    for (const rejected of [
      "https://relay.example.com/",
      "https://relay.example.com/path",
      "https://relay.example.com?x=1",
      "https://relay.example.com#f",
      "https://user:pass@relay.example.com",
      "https://Relay.Example.com",
      "http://relay.example.com",
      "not a url",
    ]) {
      expect({ origin: rejected, valid: isValidRelayOrigin(rejected, { dev: false }) }).toEqual({
        origin: rejected,
        valid: false,
      });
    }
  });

  it("allows plain http only for a development loopback origin", () => {
    expect(isValidRelayOrigin("http://localhost:8787", { dev: true })).toBe(true);
    expect(isValidRelayOrigin("http://127.0.0.1:8788", { dev: true })).toBe(true);
    expect(isValidRelayOrigin("http://localhost:8787", { dev: false })).toBe(false);
    expect(isValidRelayOrigin("http://10.0.2.2:8787", { dev: true })).toBe(false);
  });

  it("treats a tampered or absent origin as unconfigured (§1.4)", () => {
    expect(resolveBuildRelayConfig({ relayOrigin: null, displayName: null }, { dev: false })).toEqual({
      relayOrigin: null,
      displayName: null,
    });
    const tampered = resolveBuildRelayConfig(
      { relayOrigin: "https://relay.example.com/path", displayName: "home" },
      { dev: false },
    );
    expect(tampered.relayOrigin).toBeNull();
    expect(relayIsConfigured(tampered)).toBe(false);

    const valid = resolveBuildRelayConfig(
      { relayOrigin: "https://relay.example.com", displayName: "家里的中继" },
      { dev: false },
    );
    expect(valid).toEqual({ relayOrigin: "https://relay.example.com", displayName: "家里的中继" });
    expect(relayIsConfigured(valid)).toBe(true);
  });
});
