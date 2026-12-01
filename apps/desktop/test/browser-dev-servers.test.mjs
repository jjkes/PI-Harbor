/**
 * Dev-server discovery (ADR 0353 §8.4): loopback probing, output parsing, and
 * the hint the model gets instead of guessing a port.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {
  DEV_SERVER_PORTS,
  devServerHint,
  parseDevServersFromOutput,
  probeLoopbackServers,
  probePort,
} = await import("../electron/main/browser-agent/dev-servers.ts");

test("a listening loopback port is reported, a closed one is not", async () => {
  const server = createServer((_request, response) => response.end("ok"));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    assert.equal(await probePort(port), true);
    // Port 1 is privileged and nothing in this test session listens on it.
    assert.equal(await probePort(1, 50), false);
    const servers = await probeLoopbackServers([port, 1], 50);
    assert.deepEqual(servers, [
      { url: `http://localhost:${port}/`, port, source: "probe" },
    ]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("the default candidate list covers the common dev-server ports", () => {
  for (const port of [3000, 4200, 5173, 8000, 8080]) {
    assert.ok(DEV_SERVER_PORTS.includes(port));
  }
});

test("output parsing finds explicit ports and de-duplicates them", () => {
  const output = [
    "  VITE v5.4.0  ready in 300 ms",
    "  ➜  Local:   http://localhost:5173/",
    "  ➜  Network: http://0.0.0.0:5173/",
    "next dev -p 4321 started",
    "listening on http://127.0.0.1:4321",
  ].join("\n");
  assert.deepEqual(parseDevServersFromOutput(output), [
    { url: "http://localhost:5173/", port: 5173, source: "output" },
    { url: "http://localhost:4321/", port: 4321, source: "output" },
  ]);
  assert.deepEqual(parseDevServersFromOutput(""), []);
  assert.deepEqual(parseDevServersFromOutput(undefined), []);
});

test("the hint names the server and stays quiet when already there", () => {
  const servers = [
    { url: "http://localhost:5173/", port: 5173, source: "probe" },
  ];
  assert.match(
    devServerHint(servers, "http://localhost:9999/"),
    /Dev server detected at http:\/\/localhost:5173\//,
  );
  assert.equal(devServerHint(servers, "http://localhost:5173/app"), undefined);
  assert.equal(devServerHint([], "http://localhost:5173/"), undefined);
  // An unparseable current URL still yields an advisory hint.
  assert.match(devServerHint(servers, ""), /Dev server detected/);
});

test("output-derived candidates win over probe findings", () => {
  const servers = [
    { url: "http://localhost:3000/", port: 3000, source: "probe" },
    { url: "http://localhost:5173/", port: 5173, source: "output" },
  ];
  assert.match(devServerHint(servers, "about:blank"), /5173/);
});
