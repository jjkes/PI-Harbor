import { describe, expect, it } from "vitest";
import type { AssistantMessage, ToolCall } from "@earendil-works/pi-ai";
import {
  resolveBatchExecutionMode,
  resolveDynamicExecutionMode,
  toolExecutionMode,
  withDynamicBatchExecutionMode,
} from "./tool-execution-policy.js";

/** One model response that calls the named tools in order. */
function batch(...names: string[]): AssistantMessage {
  return {
    role: "assistant", api: "openai-completions", provider: "local", model: "local-model",
    content: names.map((name, index): ToolCall => ({ type: "toolCall", id: `call-${index}`, name, arguments: {} })),
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "toolUse", timestamp: 1,
  };
}

describe("tool execution policy", () => {
  it("lets one TodoWrite share a parallel batch with the next step's tools", () => {
    expect(toolExecutionMode("TodoWrite")).toBe("parallel");
    expect(resolveBatchExecutionMode(batch("Read", "Grep", "TodoWrite"))).toBeUndefined();
    expect(resolveDynamicExecutionMode(batch("Read", "TodoWrite"))).toBe("parallel");
  });

  it("runs a batch with two or more TodoWrite calls sequentially, so the last one sent commits last", () => {
    expect(resolveBatchExecutionMode(batch("TodoWrite", "Read", "TodoWrite"))).toBe("sequential");
    let last: unknown = batch("TodoWrite", "Read");
    const todo = withDynamicBatchExecutionMode(
      { name: "TodoWrite", executionMode: toolExecutionMode("TodoWrite") },
      () => last,
    );
    expect(todo.executionMode).toBe("parallel");
    last = batch("TodoWrite", "TodoWrite");
    expect(todo.executionMode).toBe("sequential");
  });

  it("keeps Task with a file tool sequential and leaves batch-independent tools alone", () => {
    expect(resolveBatchExecutionMode(batch("Task", "Read"))).toBe("sequential");
    expect(resolveBatchExecutionMode(batch("Task", "TodoWrite"))).toBeUndefined();
    const bash = { name: "Bash", executionMode: toolExecutionMode("Bash") };
    expect(withDynamicBatchExecutionMode(bash, () => batch("TodoWrite", "TodoWrite"))).toBe(bash);
    expect(bash.executionMode).toBe("sequential");
    expect(resolveDynamicExecutionMode(undefined)).toBe("parallel");
    expect(resolveDynamicExecutionMode({ role: "user", content: [] })).toBe("parallel");
  });
});
