import type { AgentEvent, UiMessage } from "@pi-harbor/shared";
import { describe, expect, it } from "vitest";

import {
  appendOptimisticUser,
  applyAgentEvent,
  childToolCallIds,
  emptyTranscript,
  seedFromItems,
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

    const roles = entriesOf(seeded).flatMap((entry) => (entry.kind === "body" ? [entry.role] : []));
    expect(roles).toEqual(["user", "system"]);
  });
});
