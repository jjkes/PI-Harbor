import { describe, expect, it } from "vitest";

import {
  conversationRows, processItems, processSegments, type ThinkingEntry, type ToolEntry,
} from "./rows";
import type { TranscriptEntry } from "./transcript";

const body = (id: string, role: "user" | "assistant" = "assistant"): TranscriptEntry => ({
  kind: "body", id, role, text: id, streaming: false, origin: null, attachments: [], modelId: null, providerId: null,
  usage: null, parentToolCallId: null, agentName: null,
});
const thinking = (id: string, streaming = false): ThinkingEntry => ({
  kind: "thinking", id, text: id, streaming, parentToolCallId: null, agentName: null,
});
const tool = (id: string, status: "running" | "done" | "failed" = "done", parentToolCallId: string | null = null): ToolEntry => ({
  kind: "tool", id, toolCallId: id, name: "Read", argsPreview: "", args: "", summary: "", filePath: null,
  status, progress: null, parentToolCallId, agentName: parentToolCallId === null ? null : "explorer",
  output: null, outputTruncated: false, images: [], diff: null, diffTruncated: false, isError: status === "failed",
  delegation: null,
});
const error = (id: string): TranscriptEntry => ({ kind: "error", id, code: "E", message: "boom" });

describe("conversation rows", () => {
  it("groups consecutive thinking and tool entries into one process row", () => {
    const rows = conversationRows([
      body("u", "user"), thinking("t1"), tool("a"), tool("b", "running"), thinking("t2", true),
      body("answer"), tool("c"), error("e"), body("later"),
    ]);
    expect(rows.map((row) => row.kind)).toEqual(["body", "process", "body", "process", "error", "body"]);
    expect(rows[1]).toMatchObject({
      id: "t1", active: true, failed: false, toolCount: 2, thinkingCount: 2,
    });
    expect(rows[3]).toMatchObject({ id: "c", active: false, failed: false, toolCount: 1, thinkingCount: 0 });
  });

  it("marks a settled process with a failed tool as failed", () => {
    const [row] = conversationRows([tool("a", "done"), tool("b", "failed")]);
    expect(row).toMatchObject({ kind: "process", active: false, failed: true, toolCount: 2 });
  });

  it("tucks nested calls under their parent call and keeps orphans visible", () => {
    const items = processItems([
      tool("parent") as never,
      tool("child", "done", "parent") as never,
      tool("orphan", "done", "missing") as never,
    ]);
    expect(items.map(({ entry, depth }) => [entry.id, depth])).toEqual([
      ["parent", 0], ["child", 1], ["orphan", 1],
    ]);
  });

  it("keeps Team-mode grandchildren under the nested Task that started them", () => {
    const items = processItems([
      tool("lead") as never,
      tool("nested", "done", "lead") as never,
      tool("grandchild", "done", "nested") as never,
    ]);
    expect(items.map(({ entry, depth }) => [entry.id, depth])).toEqual([
      ["lead", 0], ["nested", 1], ["grandchild", 2],
    ]);
  });

  it("keeps tool calls in dedicated clusters between thinking rows", () => {
    const segments = processSegments([
      thinking("t1"), tool("a"), tool("b", "done", "a"), thinking("t2"), tool("c"),
    ]);
    expect(segments.map((segment) => segment.kind)).toEqual(["thinking", "tools", "thinking", "tools"]);
    expect(segments[0]?.kind === "thinking" ? segments[0].entries.map((entry) => entry.id) : []).toEqual(["t1"]);
    expect(segments[1]?.kind === "tools" ? segments[1].items.map(({ entry, depth }) => [entry.id, depth]) : []).toEqual([
      ["a", 0], ["b", 1],
    ]);
  });
});
