import type { AgentEvent, UiMessage } from "@pi-harbor/shared";
import { describe, expect, it } from "vitest";

import { buildAgentGraph } from "./agent-graph";
import { applyAgentEvent, emptyTranscript, type EventContext, type Transcript } from "./transcript";

const createdAt = "2026-12-01T00:00:00.000Z";
const assistant = (id: string, content: string): UiMessage => ({ id, role: "assistant", content, createdAt });

function fold(events: readonly { readonly event: AgentEvent; readonly context?: EventContext }[]): Transcript {
  return events.reduce<Transcript>(
    (transcript, { event, context }) => applyAgentEvent(transcript, event, context ?? {}),
    emptyTranscript,
  );
}

function startedTask(toolCallId: string, agent: string, description: string, task: string, context: EventContext = {}) {
  return [
    { event: { type: "tool_start", toolCallId, toolName: "Task", args: { agent, description, task } } as AgentEvent, context },
    {
      event: {
        type: "tool_end", toolCallId,
        result: { content: [{ type: "text", text: "started" }], details: {
          delegationId: `del-${toolCallId}`, agent, modelId: `model-${agent}`, thinkingLevel: "high",
          status: "running", startedAt: 100, depth: context.parentToolCallId ? 2 : 1,
        } },
      } as AgentEvent,
      context,
    },
  ];
}

describe("agent call graph", () => {
  it("builds the root, delegates, nested Team calls and nested tool activity", () => {
    const transcript = fold([
      ...startedTask("t1", "explorer", "Inspect code", "Read the source tree"),
      {
        event: { type: "tool_start", toolCallId: "n1", toolName: "Read", args: { path: "src/main.ts" } },
        context: { parentToolCallId: "t1", agentName: "explorer" },
      },
      {
        event: { type: "tool_end", toolCallId: "n1", result: { content: [{ type: "text", text: "file" }] } },
        context: { parentToolCallId: "t1", agentName: "explorer" },
      },
      ...startedTask("t2", "code-reviewer", "Review patch", "Check the patch", {
        parentToolCallId: "t1", agentName: "explorer",
      }),
      {
        event: { type: "tool_start", toolCallId: "wait", toolName: "TaskWait", args: { delegationIds: ["del-t1", "del-t2"] } },
      },
      {
        event: {
          type: "tool_end", toolCallId: "wait",
          result: { content: [{ type: "text", text: "settled" }], details: { delegations: [
            { delegationId: "del-t1", status: "completed", completedAt: 500 },
            { delegationId: "del-t2", status: "completed", completedAt: 600 },
          ] } },
        },
      },
    ]);

    const graph = buildAgentGraph(transcript.entries, { active: false });
    expect(graph.total).toBe(2);
    expect(graph.completed).toBe(2);
    expect(graph.running).toBe(0);
    expect(graph.issues).toBe(0);
    const explorer = graph.root.children[0]!;
    expect(explorer).toMatchObject({
      agentName: "explorer", description: "Inspect code", task: "Read the source tree",
      status: "completed", modelId: "model-explorer", thinkingLevel: "high", toolCount: 1,
    });
    expect(explorer.tools).toEqual([{
      id: "tool:n1", toolCallId: "n1", name: "Read", status: "done", summary: "src/main.ts", agentName: "explorer",
    }]);
    const reviewer = explorer.children[0]!;
    expect(reviewer).toMatchObject({
      agentName: "code-reviewer", description: "Review patch", status: "completed", parentId: "t1", depth: 2,
    });
  });

  it("keeps a running delegate while the session is active and settles it when idle", () => {
    const transcript = fold(startedTask("t1", "explorer", "Inspect", "Read"));
    expect(buildAgentGraph(transcript.entries, { active: true }).root.children[0]!.status).toBe("running");
    const idle = buildAgentGraph(transcript.entries, { active: false });
    expect(idle.root.children[0]!.status).toBe("aborted");
    expect(idle.issues).toBe(1);
  });

  it("merges a resumed delegation into one node and keeps its new tool rows", () => {
    const transcript = fold([
      ...startedTask("t1", "explorer", "Inspect", "First pass"),
      {
        event: { type: "tool_start", toolCallId: "t2", toolName: "Task", args: { resume: "del-t1", description: "Continue" } },
      },
      {
        event: {
          type: "tool_end", toolCallId: "t2",
          result: { content: [{ type: "text", text: "resumed" }], details: {
            delegationId: "del-t1", agent: "explorer", status: "running",
          } },
        },
      },
      {
        event: { type: "tool_start", toolCallId: "n2", toolName: "Read", args: { path: "src/resumed.ts" } },
        context: { parentToolCallId: "t2", agentName: "explorer" },
      },
    ]);
    const graph = buildAgentGraph(transcript.entries, { active: true });
    expect(graph.total).toBe(1);
    expect(graph.root.children).toHaveLength(1);
    expect(graph.root.children[0]!.tools.map((tool) => tool.toolCallId)).toEqual(["n2"]);
  });

  it("attributes a nested tool whose Task row fell outside the loaded window", () => {
    const transcript = fold([
      {
        event: { type: "tool_start", toolCallId: "orphan-read", toolName: "Read", args: { path: "lib/a.ts" } },
        context: { parentToolCallId: "missing-task", agentName: "test-runner" },
      },
      {
        event: { type: "message_end", message: assistant("sub-message", "Report") },
        context: { parentToolCallId: "missing-task", agentName: "test-runner" },
      },
    ]);
    const graph = buildAgentGraph(transcript.entries, { active: false });
    expect(graph.total).toBe(1);
    expect(graph.root.children[0]).toMatchObject({
      id: "missing-task", agentName: "test-runner", tools: [{ toolCallId: "orphan-read", summary: "lib/a.ts" }],
    });
    expect(graph.root.children[0]!.status).toBe("aborted");
  });

  it("recognizes a failed Task result without a delegation id", () => {
    const transcript = fold([
      { event: { type: "tool_start", toolCallId: "t1", toolName: "Task", args: { agent: "explorer", description: "Inspect" } } },
      { event: { type: "tool_end", toolCallId: "t1", result: "forbidden", isError: true } },
    ]);
    const graph = buildAgentGraph(transcript.entries, { active: false });
    expect(graph.total).toBe(1);
    expect(graph.root.children[0]!.status).toBe("failed");
    expect(graph.issues).toBe(1);
  });
});
