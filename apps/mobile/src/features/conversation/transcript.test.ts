import type { AgentEvent, UiMessage } from "@pi-harbor/shared";
import { describe, expect, it } from "vitest";

import {
  appendOptimisticUser,
  applyAgentEvent,
  childToolCallIds,
  emptyTranscript,
  seedFromItems,
  TOOL_IMAGE_LIMIT,
  TOOL_OUTPUT_LIMIT,
  type Transcript,
  type TranscriptEntry,
} from "./transcript";

/*
 * The reducer half of T-MC-05 (android app design §5.4): one recorded event stream
 * in, one entry sequence out. The events are the ones the Host emits and Desktop's
 * remote bridge forwards, so what is pinned here is the phone's reading of them.
 */

function message(id: string, role: UiMessage["role"], content: string, thinking?: string): UiMessage {
  const createdAt = "2026-12-01T00:00:00.000Z";
  return { id, role, content, createdAt, ...(thinking === undefined ? {} : { thinking }) };
}

function fold(events: readonly AgentEvent[], context: { parentToolCallId?: string; agentName?: string } = {}): Transcript {
  return events.reduce<Transcript>((state, event) => applyAgentEvent(state, event, context), emptyTranscript);
}

function entriesOf(transcript: Transcript): readonly TranscriptEntry[] {
  return transcript.entries;
}

describe("streaming text", () => {
  it("accumulates deltas and closes the row when the message ends", () => {
    const stream = fold([
      { type: "message_start", message: message("m1", "assistant", "") },
      { type: "message_update", message: message("m1", "assistant", ""), stream: "delta", deltaText: "Hel" },
      { type: "message_update", message: message("m1", "assistant", ""), stream: "delta", deltaText: "lo" },
      { type: "message_end", message: message("m1", "assistant", "Hello") },
    ]);

    expect(entriesOf(stream)).toHaveLength(1);
    expect(entriesOf(stream)[0]).toMatchObject({ kind: "body", role: "assistant", text: "Hello", streaming: false });
  });

  it("replaces the row on a snapshot frame instead of appending it again", () => {
    // The Host re-sends the whole message when it reconnects; appending would double
    // every answer that was delivered twice.
    const stream = fold([
      { type: "message_start", message: message("m1", "assistant", "") },
      { type: "message_update", message: message("m1", "assistant", ""), stream: "delta", deltaText: "Hello" },
      { type: "message_update", message: message("m1", "assistant", "Hello world") },
    ]);

    expect(entriesOf(stream)[0]).toMatchObject({ text: "Hello world" });
  });

  it("keeps thinking in its own row and finishes it with the message", () => {
    const stream = fold([
      { type: "message_start", message: message("m1", "assistant", "", "Thinking") },
      {
        type: "message_update",
        message: message("m1", "assistant", "", ""),
        stream: "delta",
        deltaThinking: " about it",
      },
      { type: "message_end", message: message("m1", "assistant", "Answer", "Thinking about it") },
    ]);

    const thinking = entriesOf(stream).filter((entry) => entry.kind === "thinking");
    expect(thinking).toHaveLength(1);
    expect(thinking[0]).toMatchObject({ text: "Thinking about it", streaming: false });
  });

  it("replaces the optimistic user row when the Host confirms it", () => {
    const optimistic = appendOptimisticUser(emptyTranscript, { id: "local-1", text: "run the tests" });
    const confirmed = applyAgentEvent(optimistic, {
      type: "user_message_persisted",
      optimisticMessageId: "local-1",
      message: message("u1", "user", "run the tests"),
    });

    expect(entriesOf(confirmed)).toHaveLength(1);
    expect(entriesOf(confirmed)[0]).toMatchObject({ kind: "body", role: "user", text: "run the tests" });
    expect(entriesOf(confirmed)[0]?.id).toBe("body:u1");
  });

  it("replaces the row a retried answer supersedes", () => {
    const stream = fold([
      { type: "message_end", message: message("m1", "assistant", "first try") },
      { type: "message_end", message: message("m2", "assistant", "second try"), replacesMessageId: "m1" },
    ]);

    expect(entriesOf(stream)).toHaveLength(1);
    expect(entriesOf(stream)[0]).toMatchObject({ id: "body:m2", text: "second try" });
  });
});

describe("tool calls", () => {
  it("runs a card from start through progress to a finished output", () => {
    const stream = fold([
      { type: "tool_start", toolCallId: "t1", toolName: "bash", args: { command: "pnpm test" } },
      { type: "tool_update", toolCallId: "t1", partialResult: "1 test passed" },
      { type: "tool_end", toolCallId: "t1", result: "ok" },
    ]);

    expect(entriesOf(stream)).toHaveLength(1);
    expect(entriesOf(stream)[0]).toMatchObject({
      kind: "tool",
      name: "bash",
      argsPreview: '{"command":"pnpm test"}',
      progress: "1 test passed",
      status: "done",
      output: "ok",
      isError: false,
    });
  });

  it("marks a failed call and keeps the error result", () => {
    const stream = fold([
      { type: "tool_start", toolCallId: "t1", toolName: "bash", args: "npm test" },
      { type: "tool_end", toolCallId: "t1", result: "command not found", isError: true },
    ]);

    expect(entriesOf(stream)[0]).toMatchObject({ status: "failed", isError: true, output: "command not found" });
  });

  it("truncates a large output in the model so the renderer never sees it all", () => {
    const huge = "x".repeat(TOOL_OUTPUT_LIMIT + 500);
    const stream = fold([
      { type: "tool_start", toolCallId: "t1", toolName: "bash", args: "cat log" },
      { type: "tool_end", toolCallId: "t1", result: huge },
    ]);

    const entry = entriesOf(stream)[0];
    expect(entry?.kind).toBe("tool");
    if (entry?.kind !== "tool") throw new Error("expected a tool row");
    expect(entry.output).toHaveLength(TOOL_OUTPUT_LIMIT);
    expect(entry.outputTruncated).toBe(true);
  });

  it("unwraps a JSON-encoded tool result envelope into its text blocks", () => {
    const envelope = {
      content: [{ type: "text", text: "{\n \"count\": 0,\n \"matches\": [],\n \"truncated\": false\n}" }],
      details: { count: 0, matches: [], truncated: false },
      isError: false,
    };
    const stream = fold([
      { type: "tool_start", toolCallId: "t1", toolName: "Grep", args: { pattern: "needle" } },
      { type: "tool_end", toolCallId: "t1", result: JSON.stringify(envelope) },
    ]);
    const entry = entriesOf(stream)[0];
    if (entry?.kind !== "tool") throw new Error("expected a tool row");
    expect(entry.output).toBe("{\n \"count\": 0,\n \"matches\": [],\n \"truncated\": false\n}");
    expect(entry.output).not.toContain("\"content\"");
  });

  it("records the envelope's nesting so A-07 can collapse a sub-agent's calls", () => {
    const stream = fold(
      [
        { type: "tool_start", toolCallId: "child", toolName: "read", args: { path: "a.ts" } },
      ],
      { parentToolCallId: "parent", agentName: "explorer" },
    );

    const entry = entriesOf(stream)[0];
    expect(entry).toMatchObject({ parentToolCallId: "parent", agentName: "explorer" });
    expect(entry).toBeDefined();
    if (entry === undefined) throw new Error("expected a tool row");
    expect(childToolCallIds(entriesOf(stream)).get("parent")).toEqual(["child"]);
  });
});

describe("the rest of the stream", () => {
  it("adds an error row and keeps the conversation before it", () => {
    const stream = fold([
      { type: "message_end", message: message("m1", "assistant", "before") },
      { type: "error", error: { code: "PROVIDER_FAILED", message: "model unavailable" } },
    ]);

    expect(entriesOf(stream).map((entry) => entry.kind)).toEqual(["body", "error"]);
  });

  it("ignores events that A-07 does not render", () => {
    const stream = fold([
      { type: "turn_start" },
      { type: "usage", usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, total: 3 } as never },
      { type: "turn_end" },
    ]);

    expect(entriesOf(stream)).toEqual([]);
  });

  it("seeds the transcript from the items a session attach returns", () => {
    const seeded = seedFromItems([
      { id: "i1", content: message("u1", "user", "hello") },
      // A tool message is model-facing; its card carries the visible row.
      { id: "i2", content: message("t1", "tool", "result") },
    ]);

    expect(entriesOf(seeded).map((entry) => entry.kind)).toEqual(["body", "tool"]);
    expect(entriesOf(seeded)[1]).toMatchObject({ kind: "tool", toolCallId: "t1", output: "result" });
  });

  it("rebuilds a persisted tool row as a card instead of showing its raw result JSON", () => {
    const result = {
      content: [{ type: "text", text: "{\n \"count\": 0,\n \"matches\": [],\n \"truncated\": false\n}" }],
      details: { count: 0, matches: [], truncated: false },
      isError: false,
    };
    const seeded = seedFromItems([{
      id: "call-1",
      content: {
        ...message("call-1", "tool", JSON.stringify(result)),
        toolCallId: "call-1",
        toolName: "Grep",
        toolArgs: { pattern: "needle", path: "src" },
        toolStatus: "success",
        toolResult: result,
      } as never,
    }]);
    expect(entriesOf(seeded).map((entry) => entry.kind)).toEqual(["tool"]);
    const tool = entriesOf(seeded)[0];
    if (tool?.kind !== "tool") throw new Error("expected a tool row");
    expect(tool).toMatchObject({
      kind: "tool", name: "Grep", status: "done", summary: "needle",
      output: "{\n \"count\": 0,\n \"matches\": [],\n \"truncated\": false\n}",
    });
    expect(tool.output).not.toContain("\"content\"");
    expect(tool.output).not.toContain("\"details\"");
  });
});

describe("attachments, images, files and model metadata", () => {
  it("keeps tool summaries, bounded arguments and file paths on the call row", () => {
    const stream = fold([
      { type: "tool_start", toolCallId: "t1", toolName: "Edit", args: {
        path: "src/app.ts", oldText: "before", newText: "after",
      } },
    ]);
    const entry = entriesOf(stream)[0];
    expect(entry).toMatchObject({
      kind: "tool", argsPreview: expect.any(String), summary: "src/app.ts", filePath: "src/app.ts",
    });
    if (entry?.kind !== "tool") throw new Error("expected a tool row");
    expect(entry.args).toContain("\"oldText\": \"before\"");
    expect(entry.diff).toContain("-before");
    expect(entry.diff).toContain("+after");
  });

  it("extracts inline image blocks and removes raw base64 from the output", () => {
    const stream = fold([
      { type: "tool_start", toolCallId: "t1", toolName: "read_image", args: { path: "shot.png" } },
      { type: "tool_end", toolCallId: "t1", result: {
        content: [
          { type: "text", text: "caption" },
          { type: "image", data: "QUJD", mimeType: "image/png" },
          { type: "image", data: "QUJD", mimeType: "image/png" },
        ],
      } },
    ]);
    const entry = entriesOf(stream)[0];
    if (entry?.kind !== "tool") throw new Error("expected a tool row");
    expect(entry.images).toEqual([{ dataUrl: "data:image/png;base64,QUJD", mimeType: "image/png", name: null }]);
    expect(entry.output).toContain("caption");
    expect(entry.output).not.toContain("QUJD");
    expect(entry.filePath).toBe("shot.png");
  });

  it("caps the number of images and ignores non-image mime types", () => {
    const content = Array.from({ length: TOOL_IMAGE_LIMIT + 2 }, (_, index) => ({
      type: "image", data: `AAAA${index}`, mimeType: "image/png",
    }));
    const stream = fold([
      { type: "tool_start", toolCallId: "t1", toolName: "read_image", args: {} },
      { type: "tool_end", toolCallId: "t1", result: { content: [
        ...content,
        { type: "image", data: "QUJD", mimeType: "text/plain" },
        { type: "image_url", image_url: { url: "data:image/jpeg;base64,QUJD" } },
      ] } },
    ]);
    const entry = entriesOf(stream)[0];
    if (entry?.kind !== "tool") throw new Error("expected a tool row");
    expect(entry.images).toHaveLength(TOOL_IMAGE_LIMIT);
    expect(entry.images.every((image) => image.dataUrl.startsWith("data:image/"))).toBe(true);
  });

  it("keeps bounded attachments and the producing model on a body row", () => {
    const stream = fold([
      { type: "message_end", message: {
        ...message("m1", "assistant", "Here it is"),
        modelId: "m1", providerId: "p1",
        attachments: [
          { kind: "image", name: "pic.png", ref: "pic.png", mimeType: "image/png", size: 4, data: "data:image/png;base64,QUJD" },
          { kind: "file", name: "notes.txt", ref: "docs/notes.txt" },
          { kind: "bad", name: "x", ref: "x" },
        ],
      } as never },
    ]);
    const entry = entriesOf(stream)[0];
    expect(entry).toMatchObject({
      kind: "body", modelId: "m1", providerId: "p1",
      attachments: [
        { kind: "image", name: "pic.png", ref: "pic.png", mimeType: "image/png", size: 4, dataUrl: "data:image/png;base64,QUJD" },
        { kind: "file", name: "notes.txt", ref: "docs/notes.txt", mimeType: null, size: null, dataUrl: null },
      ],
    });
  });

  it("keeps attachments when a later snapshot frame omits the field", () => {
    const start = applyAgentEvent(emptyTranscript, { type: "message_end", message: {
      ...message("m1", "user", "look"),
      attachments: [{ kind: "file", name: "a.ts", ref: "src/a.ts" }],
    } as never });
    const updated = applyAgentEvent(start, { type: "message_update", message: message("m1", "user", "look again"), stream: "delta", deltaText: " again" });
    const entry = entriesOf(updated)[0];
    expect(entry?.kind === "body" ? entry.attachments : []).toHaveLength(1);
  });

  it("keeps provider token usage on assistant rows and preserves it across deltas", () => {
    const stream = fold([
      { type: "message_end", message: {
        ...message("m1", "assistant", "answer"),
        providerId: "p1", modelId: "m1",
        usage: { inputTokens: 120, outputTokens: 30, cacheReadTokens: 40, totalTokens: 190 },
      } as never },
      { type: "message_update", message: message("m1", "assistant", "answer more"), stream: "delta", deltaText: " more" },
    ]);
    const entry = entriesOf(stream)[0];
    expect(entry).toMatchObject({
      kind: "body",
      usage: { inputTokens: 120, outputTokens: 30, cacheReadTokens: 40, cacheWriteTokens: 0, totalTokens: 190 },
    });
  });
});
