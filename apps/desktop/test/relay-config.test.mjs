import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfigFromFile } from "electron-vite";
import { build } from "vite";
import { resolveRelayConfig } from "../../../scripts/relay-config.mjs";

const desktop = fileURLToPath(new URL("../", import.meta.url));
const root = resolve(desktop, "../..");
const entry = resolve(desktop, "electron/main/account/relay-config.generated.ts");

async function desktopConfig(t, command, origin, name) {
  for (const [key, value] of Object.entries({ PI_RELAY_ORIGIN: origin, PI_RELAY_DISPLAY_NAME: name })) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  // A custom --mode must not turn a release build into a development build.
  const { config } = await loadConfigFromFile(
    { command, mode: "development" },
    resolve(desktop, "electron.vite.config.ts"),
    desktop,
    "silent",
  );
  return config;
}

async function bundledRelay(config) {
  const [result] = await build({
    configFile: false,
    logLevel: "silent",
    define: config.main.define,
    build: { write: false, lib: { entry, formats: ["es"] } },
  });
  const code = result.output[0].code;
  const module = await import(`data:text/javascript,${encodeURIComponent(code)}`);
  return module.RELAY_CONFIG;
}

test("desktop release builds with the relay disabled when no environment overrides exist", async (t) => {
  const config = await desktopConfig(t, "build");
  assert.deepEqual(await bundledRelay(config), { relayOrigin: null, displayName: null });
});

test("desktop dev defaults to the local relay without environment overrides", async (t) => {
  const config = await desktopConfig(t, "serve");
  assert.deepEqual(await bundledRelay(config), { relayOrigin: "http://127.0.0.1:18787", displayName: null });
});

test("desktop dev accepts an explicit HTTP loopback relay", async (t) => {
  const config = await desktopConfig(t, "serve", "http://localhost:8787");
  assert.deepEqual(await bundledRelay(config), resolveRelayConfig({ root, dev: true }));
});

test("desktop release refuses loopback HTTP even with --mode development", async (t) => {
  await assert.rejects(desktopConfig(t, "build", "http://localhost:18787"), /must use https/);
});

test("desktop release bakes the validated relay into Main only", async (t) => {
  const config = await desktopConfig(t, "build", "https://relay.example.com", 'Home "relay"');
  const expected = resolveRelayConfig({ root });
  process.env.PI_RELAY_ORIGIN = "https://other.example.com";
  assert.deepEqual(await bundledRelay(config), expected);
  for (const target of [config.renderer, config.preload]) {
    assert.equal(target.define?.__PI_RELAY_CONFIG__, undefined);
  }
});

test("an unconfigured desktop release has no fallback development address", async (t) => {
  const config = await desktopConfig(t, "build", "");
  assert.deepEqual(await bundledRelay(config), { relayOrigin: null, displayName: null });
});
