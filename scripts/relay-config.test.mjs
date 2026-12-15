import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import {
  RelayConfigError,
  renderRelayConfigModule,
  resolveRelayConfig,
  validateDisplayName,
  validateRelayOrigin,
} from "./relay-config.mjs";

const roots = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function withConfig(value) {
  const root = mkdtempSync(join(tmpdir(), "relay-config-"));
  roots.push(root);
  mkdirSync(join(root, "config"));
  writeFileSync(join(root, "config", "relay.json"), JSON.stringify(value));
  return root;
}

test("accepts an https origin and the documented nulls", () => {
  assert.equal(validateRelayOrigin("https://relay.example.com"), "https://relay.example.com");
  assert.equal(validateRelayOrigin(null), null);
  assert.equal(validateDisplayName(null), null);
});

test("rejects a non-origin or non-https relay address", () => {
  for (const value of [
    "https://relay.example.com/",
    "https://relay.example.com/v1",
    "https://relay.example.com?x=1",
    "https://user:pass@relay.example.com",
    "http://relay.example.com",
    "relay.example.com",
  ]) {
    assert.throws(() => validateRelayOrigin(value), RelayConfigError, value);
  }
});

test("allows http localhost only in a development build with an explicit port", () => {
  assert.equal(validateRelayOrigin("http://localhost:8787", { dev: true }), "http://localhost:8787");
  assert.equal(validateRelayOrigin("http://127.0.0.1:8787", { dev: true }), "http://127.0.0.1:8787");
  assert.throws(() => validateRelayOrigin("http://localhost", { dev: true }), RelayConfigError);
  assert.throws(() => validateRelayOrigin("http://localhost:8787"), RelayConfigError);
  assert.throws(() => validateRelayOrigin("http://192.168.1.2:8787", { dev: true }), RelayConfigError);
});

test("validates the display name", () => {
  assert.equal(validateDisplayName("Home relay"), "Home relay");
  assert.throws(() => validateDisplayName("x".repeat(33)), RelayConfigError);
  assert.throws(() => validateDisplayName("bad\u0000name"), RelayConfigError);
  assert.throws(() => validateDisplayName(42), RelayConfigError);
});

test("reads the file and lets build-time environment variables override it", () => {
  const root = withConfig({ relayOrigin: "https://file.example.com", displayName: "File" });
  assert.deepEqual(resolveRelayConfig({ root, env: {} }), {
    relayOrigin: "https://file.example.com",
    displayName: "File",
  });
  assert.deepEqual(
    resolveRelayConfig({
      root,
      env: { PI_RELAY_ORIGIN: "https://env.example.com", PI_RELAY_DISPLAY_NAME: "Env" },
    }),
    { relayOrigin: "https://env.example.com", displayName: "Env" },
  );
});

test("development defaults never override a configured relay or an explicit opt-out", () => {
  const root = withConfig({ relayOrigin: "https://file.example.com" });
  const devConfig = (env) => resolveRelayConfig({ root, dev: true, env }).relayOrigin;
  assert.equal(devConfig({}), "https://file.example.com");
  assert.equal(devConfig({ PI_RELAY_ORIGIN: "https://env.example.com" }), "https://env.example.com");
  assert.equal(devConfig({ PI_RELAY_ORIGIN: "" }), null);
});

test("a local HTTP relay in the config file is rejected outside development", () => {
  const root = withConfig({ relayOrigin: "http://127.0.0.1:18787" });
  assert.throws(() => resolveRelayConfig({ root, env: {} }), /must use https/);
});

test("renders a generated TypeScript module", () => {
  const source = renderRelayConfigModule({ relayOrigin: null, displayName: "Home" });
  assert.match(source, /export const RELAY_CONFIG =/);
  assert.match(source, /"displayName": "Home"/);
});
