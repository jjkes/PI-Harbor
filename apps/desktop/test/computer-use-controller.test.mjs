/**
 * NDJSON client for the native computer-use controller (ADR 0352 §11.2):
 * handshake, serialized calls, error envelopes, timeouts, and crash handling.
 * The helper process is the external edge and is faked here.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { ComputerController } = await import("../electron/main/computer-use/controller.ts");

function fakeChild() {
  const stdin = [];
  const stdout = new EventEmitter();
  const child = {
    stdin: {
      write(chunk) {
        stdin.push(JSON.parse(String(chunk)));
      },
    },
    stdout,
    stderr: new EventEmitter(),
    killed: false,
    kill() {
      this.killed = true;
      child.exit();
    },
    handlers: {},
    on(event, handler) {
      this.handlers[event] = handler;
    },
    emit(event, ...args) {
      this.handlers[event]?.(...args);
    },
    exit() {
      this.emit("exit");
    },
    reply(message) {
      stdout.emit("data", `${JSON.stringify(message)}\n`);
    },
  };
  return { child, stdin };
}

function harness({ binary = "/fake/pi-harbor-computer-use", timeoutMs } = {}) {
  const { child, stdin } = fakeChild();
  const spawned = [];
  const controller = new ComputerController({
    binaryPath: () => binary,
    spawnImpl: (path) => {
      spawned.push(path);
      return child;
    },
    ...(timeoutMs ? { timeoutMs } : {}),
    log: () => {},
  });
  return { controller, child, stdin, spawned };
}

test("the handshake reports platform and capabilities", async () => {
  const { controller, child, stdin } = harness();
  const ready = controller.ensureReady();
  assert.deepEqual(stdin[0], { id: 1, method: "cu.init", params: {} });
  child.reply({
    id: 1,
    result: {
      protocol: 1,
      platform: "fixture",
      capabilities: {
        capture: false,
        syntheticInput: false,
        accessibility: true,
        perWindowCapture: false,
      },
    },
  });
  const info = await ready;
  assert.equal(info.platform, "fixture");
  assert.deepEqual(controller.status(), {
    ready: true,
    platform: "fixture",
    fixture: true,
    capabilities: info.capabilities,
  });
});

test("calls are serialized: one request on the wire at a time", async () => {
  const { controller, child, stdin } = harness();
  const first = controller.call("cu.observe", { surface: "app" });
  const second = controller.call("cu.stop", { reason: "user" });
  // Only the first request is written before it is answered.
  assert.equal(stdin.length, 1);
  assert.equal(stdin[0].method, "cu.observe");
  child.reply({ id: 1, result: { snapshotId: "s1" } });
  assert.deepEqual(await first, { snapshotId: "s1" });
  await new Promise(setImmediate);
  assert.equal(stdin.length, 2);
  assert.equal(stdin[1].method, "cu.stop");
  child.reply({ id: 2, result: { released: ["keys"] } });
  assert.deepEqual(await second, { released: ["keys"] });
});

test("an error envelope keeps the controller's code and hint", async () => {
  const { controller, child } = harness();
  const call = controller.call("cu.perform", { actions: [] });
  child.reply({
    id: 1,
    error: {
      code: "COMPUTER_CONFIRMATION_REQUIRED",
      message: "submit needs confirmation",
      hint: "ask the user",
    },
  });
  await assert.rejects(call, (error) => {
    assert.equal(error.code, "COMPUTER_CONFIRMATION_REQUIRED");
    assert.equal(error.hint, "ask the user");
    assert.match(error.message, /needs confirmation/);
    return true;
  });
});

test("a build without the helper fails closed without spawning", async () => {
  const { controller, spawned } = harness({ binary: null });
  await assert.rejects(controller.call("cu.init", {}), (error) => {
    assert.equal(error.code, "COMPUTER_DISABLED");
    return true;
  });
  assert.deepEqual(spawned, []);
});

test("a hung call times out and replaces the helper", async () => {
  const { controller, child, spawned } = harness({ timeoutMs: 20 });
  await assert.rejects(controller.call("cu.observe", {}), (error) => {
    assert.equal(error.code, "COMPUTER_CONTROLLER_UNAVAILABLE");
    return true;
  });
  assert.equal(child.killed, true);
  assert.equal(controller.status().ready, false);
  // The next call starts a fresh process instead of writing into the dead one.
  void controller.call("cu.init", {}).catch(() => {});
  await new Promise(setImmediate);
  assert.equal(spawned.length, 2);
});

test("a helper crash rejects everything in flight", async () => {
  const { controller, child } = harness();
  const pending = controller.call("cu.observe", {});
  child.exit();
  await assert.rejects(pending, (error) => {
    assert.equal(error.code, "COMPUTER_CONTROLLER_UNAVAILABLE");
    return true;
  });
  assert.equal(controller.status().ready, false);
});

test("a non-JSON line is ignored instead of failing the call", async () => {
  const { controller, child } = harness();
  const call = controller.call("cu.init", {});
  child.stdout.emit("data", "not json\n");
  child.reply({
    id: 1,
    result: {
      protocol: 1,
      platform: "macos",
      capabilities: {
        capture: true,
        syntheticInput: true,
        accessibility: true,
        perWindowCapture: true,
      },
    },
  });
  assert.equal((await call).platform, "macos");
  assert.equal(controller.status().fixture, false);
});
