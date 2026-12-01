/** Logical tool policy. Only Host can prove that file resources are independent. */
import type { AssistantMessage } from "@earendil-works/pi-ai";

export type ToolExecutionSpec = { mode: "parallel" | "sequential"; file?: true };
export const TOOL_EXECUTION_SPECS: Readonly<Record<string, ToolExecutionSpec>> = {
  Read: { mode: "parallel", file: true },
  Glob: { mode: "parallel", file: true },
  Grep: { mode: "parallel", file: true },
  Write: { mode: "parallel", file: true },
  Edit: { mode: "parallel", file: true },
  Task: { mode: "parallel" },
  // Writes only this session's checklist through Host and touches no file, so
  // it can share a batch with the next step's tools (ADR 0355).
  TodoWrite: { mode: "parallel" },
};

/** Tools whose execution mode depends on the other calls in their batch. */
const BATCH_DEPENDENT_TOOLS: ReadonlySet<string> = new Set(["Task", "TodoWrite"]);

export function toolExecutionMode(name: string, hostFileBatches = false): "parallel" | "sequential" {
  if (!hostFileBatches && (name === "Write" || name === "Edit")) return "sequential";
  return TOOL_EXECUTION_SPECS[name]?.mode ?? "sequential";
}

/**
 * Batch ordering that no single tool can see. Task mixed with any file tool
 * runs sequentially, and so does a batch with two or more TodoWrite calls:
 * each call replaces the whole list, so the one committed last must be the
 * one the model sent last.
 */
export function resolveBatchExecutionMode(message: AssistantMessage): "parallel" | "sequential" | undefined {
  const names = message.content.filter((b) => b.type === "toolCall").map((b) => b.name);
  if (names.includes("Task") && names.some((name) => TOOL_EXECUTION_SPECS[name]?.file)) return "sequential";
  if (names.filter((name) => name === "TodoWrite").length > 1) return "sequential";
  return undefined;
}

export function resolveDynamicExecutionMode(lastMessage: unknown): "parallel" | "sequential" {
  if (typeof lastMessage === "object" && lastMessage !== null
    && (lastMessage as { role?: unknown }).role === "assistant"
    && Array.isArray((lastMessage as { content?: unknown }).content)
    && resolveBatchExecutionMode(lastMessage as AssistantMessage) === "sequential") return "sequential";
  return "parallel";
}

/** Let a batch-dependent tool turn its whole batch sequential (`resolveBatchExecutionMode`). */
export function withDynamicBatchExecutionMode<T extends { name: string; executionMode?: "parallel" | "sequential" }>(
  tool: T, getLastMessage: () => unknown,
): T {
  if (!BATCH_DEPENDENT_TOOLS.has(tool.name) || tool.executionMode !== "parallel") return tool;
  return Object.defineProperty(tool, "executionMode", {
    enumerable: true, configurable: true, get: () => resolveDynamicExecutionMode(getLastMessage()),
  });
}
