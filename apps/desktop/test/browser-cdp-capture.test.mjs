/**
 * Console and network capture sinks (ADR 0353 §7.3): the CDP event stream is
 * folded into one console message per line and one network entry per request.
 * The guest WebContents is the external edge, so it is faked here.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { BrowserCdp } = await import("../electron/main/browser-cdp.ts");

function harness() {
  const commands = [];
  const emitter = new EventEmitter();
  let attached = false;
  const wc = {
    id: 7,
    isDestroyed: () => false,
    getURL: () => "http://localhost:5173/",
    getTitle: () => "Fixture",
    debugger: Object.assign(emitter, {
      isAttached: () => attached,
      attach() {
        attached = true;
      },
      detach() {
        attached = false;
      },
      async sendCommand(method, params) {
        commands.push({ method, params });
        if (method === "Accessibility.getFullAXTree") return { nodes: [] };
        return {};
      },
    }),
  };
  const cdp = new BrowserCdp();
  const consoleMessages = [];
  const networkEntries = [];
  cdp.setConsoleSink((message) => consoleMessages.push(message));
  cdp.setNetworkSink((entry) => networkEntries.push(entry));
  const emit = (method, params) => emitter.emit("message", {}, method, params);
  return { cdp, wc, commands, consoleMessages, networkEntries, emit };
}

test("attaching enables the Network domain only when a sink is installed", async () => {
  const { cdp, wc, commands } = harness();
  await cdp.attach(wc);
  assert.ok(commands.some((command) => command.method === "Network.enable"));

  const bare = new BrowserCdp();
  const bareCommands = [];
  const bareWc = {
    ...wc,
    id: 8,
    debugger: Object.assign(new EventEmitter(), {
      isAttached: () => false,
      attach() {},
      detach() {},
      async sendCommand(method, params) {
        bareCommands.push({ method, params });
        return {};
      },
    }),
  };
  await bare.attach(bareWc);
  assert.ok(!bareCommands.some((command) => command.method === "Network.enable"));
});

test("console events reach the sink with their level and text", async () => {
  const { cdp, wc, consoleMessages, emit } = harness();
  await cdp.attach(wc);
  emit("Runtime.consoleAPICalled", {
    type: "error",
    args: [{ value: "boom" }, { value: 42 }],
  });
  emit("Console.messageAdded", { message: { level: "warning", text: "careful" } });
  assert.deepEqual(
    consoleMessages.map((message) => [message.type, message.text]),
    [
      ["error", "boom 42"],
      ["warning", "careful"],
    ],
  );
  assert.equal(typeof consoleMessages[0].timestamp, "number");
});

test("a request becomes one network entry with status, size, and duration", async () => {
  const { cdp, wc, networkEntries, emit } = harness();
  await cdp.attach(wc);
  emit("Network.requestWillBeSent", {
    requestId: "r1",
    request: { method: "GET", url: "http://localhost:5173/api/items" },
    type: "Fetch",
    timestamp: 10,
  });
  emit("Network.responseReceived", {
    requestId: "r1",
    response: { status: 200, mimeType: "application/json" },
    timestamp: 10.05,
  });
  emit("Network.loadingFinished", {
    requestId: "r1",
    encodedDataLength: 512,
    timestamp: 10.25,
  });
  assert.deepEqual(networkEntries, [
    {
      method: "GET",
      url: "http://localhost:5173/api/items",
      status: 200,
      mimeType: "application/json",
      size: 512,
      durationMs: 250,
      type: "Fetch",
    },
  ]);
});

test("a failed request is recorded with its error and no status", async () => {
  const { cdp, wc, networkEntries, emit } = harness();
  await cdp.attach(wc);
  emit("Network.requestWillBeSent", {
    requestId: "r2",
    request: { method: "POST", url: "http://localhost:5173/api/save" },
    timestamp: 20,
  });
  emit("Network.loadingFailed", {
    requestId: "r2",
    errorText: "net::ERR_ABORTED",
    timestamp: 20.5,
  });
  assert.deepEqual(networkEntries, [
    {
      method: "POST",
      url: "http://localhost:5173/api/save",
      failed: "net::ERR_ABORTED",
      durationMs: 500,
    },
  ]);
});

test("detaching drops in-flight requests instead of reporting them later", async () => {
  const { cdp, wc, networkEntries, emit } = harness();
  await cdp.attach(wc);
  emit("Network.requestWillBeSent", {
    requestId: "r3",
    request: { method: "GET", url: "http://localhost:5173/slow" },
    timestamp: 30,
  });
  cdp.detach(wc);
  emit("Network.loadingFinished", {
    requestId: "r3",
    encodedDataLength: 1,
    timestamp: 31,
  });
  assert.deepEqual(networkEntries, []);
});

test("an event without a request id is ignored", async () => {
  const { cdp, wc, networkEntries, emit } = harness();
  await cdp.attach(wc);
  emit("Network.loadingFinished", { encodedDataLength: 1 });
  emit("Network.responseReceived", { response: { status: 200 } });
  assert.deepEqual(networkEntries, []);
});
