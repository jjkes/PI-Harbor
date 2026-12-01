/**
 * Builtin Computer tool (ADR 0352 §7): action validation, capability gating,
 * and result shaping. The controller is faked; the real one speaks NDJSON to the
 * Rust helper and is covered by computer-use-controller.test.mjs.
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createComputerTool, COMPUTER_ACTIONS } = await import(
  "../electron/main/computer-use/tool.ts"
);

const MACOS = {
  protocol: 1,
  platform: "macos",
  capabilities: {
    capture: true,
    syntheticInput: true,
    accessibility: true,
    perWindowCapture: true,
  },
};

function harness({ platform = "macos", callResult, callError, options = {} } = {}) {
  const calls = [];
  const controller = {
    ensureReady: async () => ({ ...MACOS, platform }),
    call: async (method, params) => {
      calls.push({ method, params });
      if (callError) throw callError;
      return callResult ?? { ok: true, executed: [], observation: {} };
    },
  };
  const audit = [];
  const tool = createComputerTool(() => controller, {
    audit: (entry) => audit.push(entry),
    ...options,
  });
  const run = (args, signal = new AbortController().signal) =>
    tool({ sessionId: "s1", toolCallId: "t1", args, signal });
  return { tool, calls, audit, run };
}

test("an action batch is validated before the controller is touched", async () => {
  const { calls, run } = harness();
  for (const args of [{}, { actions: [] }, { actions: [{ type: "click" }, { type: "click" }, { type: "click" }, { type: "click" }, { type: "click" }] }, { actions: [{ type: "teleport" }] }, { actions: [{}] }]) {
    const result = await run(args);
    assert.equal(result.ok, false, JSON.stringify(args));
    assert.equal(result.errorCode, "COMPUTER_ACTION_BLOCKED");
  }
  assert.deepEqual(calls, []);
  assert.ok(COMPUTER_ACTIONS.includes("press_element"));
});

test("without a controller the tool reports a disabled capability", async () => {
  const tool = createComputerTool(() => null);
  const result = await tool({
    sessionId: "s1",
    toolCallId: "t1",
    args: { actions: [{ type: "screenshot" }] },
    signal: new AbortController().signal,
  });
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, "COMPUTER_DISABLED");
  assert.match(String(result.content), /not available in this build/);
});

test("the fixture backend never impersonates the desktop", async () => {
  const refused = await harness({ platform: "fixture" }).run({
    actions: [{ type: "screenshot" }],
  });
  assert.equal(refused.errorCode, "COMPUTER_DISABLED");
  assert.match(String(refused.content), /fixture controller/);

  // An explicit test opt-in runs it.
  const allowed = harness({ platform: "fixture", options: { allowFixture: true } });
  const result = await allowed.run({ actions: [{ type: "screenshot" }] });
  assert.equal(result.ok, true);
  assert.equal(allowed.calls[0].method, "cu.perform");
});

test("the batch is forwarded with its target fields", async () => {
  const { calls, run } = harness();
  await run({
    surface: "app",
    displayIndex: 1,
    windowId: "w2",
    observation: "ax",
    actions: [
      { type: "press_element", elementId: "e9" },
      { type: "wait", ms: 200 },
    ],
  });
  assert.deepEqual(calls, [
    {
      method: "cu.perform",
      params: {
        surface: "app",
        displayIndex: 1,
        windowId: "w2",
        observation: "ax",
        actions: [
          { type: "press_element", elementId: "e9" },
          { type: "wait", ms: 200 },
        ],
      },
    },
  ]);
});

test("observation images become image blocks the model can see", async () => {
  const { run } = harness({
    callResult: {
      ok: true,
      executed: [{ index: 0, type: "screenshot", outcome: "ok" }],
      observation: {
        images: [
          { mimeType: "image/jpeg", data: "QUJD", path: "/scratch/step-1.jpg" },
          { mimeType: "image/png" },
        ],
      },
    },
  });
  const result = await run({ actions: [{ type: "screenshot" }] });
  assert.equal(result.ok, true);
  assert.deepEqual(result.content.images, [
    { mimeType: "image/jpeg", data: "QUJD", path: "/scratch/step-1.jpg" },
  ]);
});

test("controller failures keep their code, message, and hint", async () => {
  const { run } = harness({
    callError: Object.assign(new Error("submit needs confirmation"), {
      code: "COMPUTER_CONFIRMATION_REQUIRED",
      hint: "ask the user",
    }),
  });
  const result = await run({ actions: [{ type: "press_element", elementId: "e9" }] });
  assert.equal(result.ok, false);
  assert.equal(result.isError, true);
  assert.equal(result.errorCode, "COMPUTER_CONFIRMATION_REQUIRED");
  assert.match(String(result.content), /submit needs confirmation/);
  assert.match(String(result.content), /ask the user/);
});

test("a cancelled turn does not reach the desktop", async () => {
  const { calls, run } = harness();
  const controller = new AbortController();
  controller.abort();
  const result = await run({ actions: [{ type: "click", x: 1, y: 1 }] }, controller.signal);
  assert.equal(result.ok, false);
  assert.match(String(result.content), /cancelled/);
  assert.deepEqual(calls, []);
});

test("a computer batch is audited with its size, never its coordinates", async () => {
  const { audit, run } = harness();
  await run({
    actions: [
      { type: "press_element", elementId: "e9" },
      { type: "type", text: "secret@example.com" },
    ],
  });
  assert.deepEqual(audit, [
    {
      sessionId: "s1",
      surface: "computer",
      action: "perform",
      outcome: "ok",
      actions: 2,
    },
  ]);
  assert.doesNotMatch(JSON.stringify(audit), /secret@example\.com/);
});

test("a refused batch is audited as failed with its code", async () => {
  const { audit, run } = harness({
    callError: Object.assign(new Error("no grant"), {
      code: "COMPUTER_PERMISSION_DENIED",
    }),
  });
  await run({ actions: [{ type: "screenshot" }] });
  assert.deepEqual(audit, [
    {
      sessionId: "s1",
      surface: "computer",
      action: "perform",
      outcome: "failed",
      errorCode: "COMPUTER_PERMISSION_DENIED",
      actions: 1,
    },
  ]);
});
