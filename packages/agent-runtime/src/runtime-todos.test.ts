import { describe, expect, it, vi } from "vitest";
import { createAssistantMessageEventStream, getCurrentSystemMessage, type AssistantMessage, type Context, type ToolCall } from "@earendil-works/pi-ai";
import { DesktopAgentRuntime } from "./runtime.js";
import { TODO_PROGRESS_SECTION, todoProgressActive } from "./system-transcript.js";

describe("TodoWrite Agent user path", () => {
  it("passes overlong Unicode content to the authoritative host and returns its truncation warning", async () => {
    const content = "😀".repeat(501);
    const requests: Context[] = [];
    const hostCall = vi.fn(async (method: string) => method === "tools.execute"
      ? { ok: true, content: { content: [{ type: "text", text: "Checklist updated: 0/1 completed [1 item(s) were truncated to 500 characters]" }], details: { revision: 1 } } }
      : undefined);
    const runtime = new DesktopAgentRuntime({
      host: { call: hostCall as never },
      sessionId: "todo-session",
      mode: "agent",
      provider: { id: "local", name: "Local", baseUrl: "http://127.0.0.1:11434/v1", modelId: "local-model", apiKey: "", authKind: "none", supportsReasoning: false, supportedThinkingLevels: ["off"] },
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      thinkingLevel: "off",
      onEvent: () => undefined,
    });
    let round = 0;
    const streamSimple = (_model: unknown, context: Context) => {
      requests.push({ ...context, messages: [...context.messages] });
      round += 1;
      const toolCall: ToolCall | undefined = round === 1
        ? { type: "toolCall" as const, id: "discover-todos", name: "ToolSearch", arguments: { query: "TodoWrite" } }
        : round === 2
          ? { type: "toolCall" as const, id: "write-todos", name: "TodoWrite", arguments: { todos: [{ content, status: "in_progress" }] } }
          : undefined;
      const message: AssistantMessage = {
        role: "assistant", api: "openai-completions", provider: "local", model: "local-model",
        content: toolCall ? [toolCall] : [{ type: "text", text: "Checklist updated." }],
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: toolCall ? "toolUse" : "stop", timestamp: round,
      };
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push({ type: "start", partial: message });
        stream.push({ type: "done", reason: toolCall ? "toolUse" : "stop", message });
        stream.end(message);
      });
      return stream;
    };
    // Replace only the external provider transport; keep discovery, validation,
    // execution, host forwarding, and tool-result replay on the real runtime.
    (runtime as unknown as { models: { streamSimple: typeof streamSimple } }).models = { streamSimple };
    try {
      await runtime.prompt("Track the implementation steps.", "user-todo", "turn-todo");
      const result = requests.at(-1)?.messages.find((message) => message.role === "toolResult" && message.toolCallId === "write-todos");
      expect(result).toMatchObject({ isError: false, content: [{ type: "text", text: expect.stringContaining("truncated to 500 characters") }] });
      expect(hostCall).toHaveBeenCalledWith("tools.execute", expect.objectContaining({
        sessionId: "todo-session", turnId: "turn-todo", toolName: "TodoWrite",
        args: { todos: [{ content, status: "in_progress" }] },
      }));
    } finally {
      await runtime.dispose();
    }
  });
});

/*
 * The silent checklist reminder (ADR 0352) on the real runtime, with only the
 * provider transport replaced. A run that goes eight tool batches without a
 * committed TodoWrite sends one hidden `todo_progress` note on its next
 * request; every later request, in the same run or the next, has it revoked.
 * A note counts only once its request succeeds; a failed one is sent again.
 */
type Dropped = { type: "dropped" };
type Step = ToolCall | string | Dropped;
type HostCall = (method: string, params?: unknown) => Promise<unknown>;

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const writeOk = { ok: true, content: { content: [{ type: "text", text: "Checklist updated: 1/3 completed" }], details: { revision: 1 } } };
const open = [
  { content: "Map the dock", status: "completed" },
  { content: "Wire the reminder", status: "in_progress" },
  { content: "Write the ADR", status: "pending" },
];

const search = (id: string): ToolCall => ({ type: "toolCall", id, name: "ToolSearch", arguments: { query: "TodoWrite" } });
const write = (id: string, todos: readonly { content: string; status: string }[] = open): ToolCall =>
  ({ type: "toolCall", id, name: "TodoWrite", arguments: { todos } });
/** Tool batches that never touch the checklist. */
const fillers = (prefix: string, count: number): ToolCall[] =>
  Array.from({ length: count }, (_, index) => search(`${prefix}-${index}`));
/** A request whose response starts and then fails; the runtime retries it. */
const dropped: Dropped = { type: "dropped" };

function scriptedRuntime(steps: readonly Step[], options: { hostCall?: HostCall; todoProgressReminderEnabled?: boolean } = {}) {
  const requests: Context[] = [];
  const events: unknown[] = [];
  const call: HostCall = options.hostCall ?? (async (method) => (method === "tools.execute" ? writeOk : undefined));
  const hostCall = vi.fn(async (method: string, params?: unknown) => call(method, params));
  const runtime = new DesktopAgentRuntime({
    host: { call: hostCall as never },
    sessionId: "todo-reminder-session",
    mode: "agent",
    provider: { id: "local", name: "Local", baseUrl: "http://127.0.0.1:11434/v1", modelId: "local-model", apiKey: "", authKind: "none", supportsReasoning: false, supportedThinkingLevels: ["off"] },
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    thinkingLevel: "off",
    ...(options.todoProgressReminderEnabled === undefined ? {} : { todoProgressReminderEnabled: options.todoProgressReminderEnabled }),
    onEvent: (event) => {
      events.push(event);
    },
  });
  let round = 0;
  const streamSimple = (_model: unknown, context: Context) => {
    requests.push({ ...context, messages: [...context.messages] });
    const step = steps[round] ?? "Done.";
    round += 1;
    const stream = createAssistantMessageEventStream();
    if (typeof step !== "string" && step.type === "dropped") {
      // The response starts, then the connection drops: a failed stream, which
      // the runtime retries with a freshly built request.
      const failed: AssistantMessage = {
        role: "assistant", api: "openai-completions", provider: "local", model: "local-model",
        content: [], usage, stopReason: "error", errorMessage: "terminated", timestamp: round,
      };
      queueMicrotask(() => {
        stream.push({ type: "start", partial: failed });
        stream.push({ type: "error", reason: "error", error: failed });
        stream.end(failed);
      });
      return stream;
    }
    const toolCall = typeof step === "string" ? undefined : step;
    const message: AssistantMessage = {
      role: "assistant", api: "openai-completions", provider: "local", model: "local-model",
      content: typeof step === "string" ? [{ type: "text", text: step }] : [step],
      usage, stopReason: toolCall ? "toolUse" : "stop", timestamp: round,
    };
    queueMicrotask(() => {
      stream.push({ type: "start", partial: message });
      stream.push({ type: "done", reason: toolCall ? "toolUse" : "stop", message });
      stream.end(message);
    });
    return stream;
  };
  (runtime as unknown as { models: { streamSimple: typeof streamSimple } }).models = { streamSimple };
  return { runtime, requests, hostCall, events };
}

/** Whether each captured request's folded system state still carries the note. */
const active = (requests: readonly Context[]) => requests.map((request) => todoProgressActive(request.messages));
const noteIn = (request: Context | undefined) =>
  request ? getCurrentSystemMessage(request.messages)?.sections?.[TODO_PROGRESS_SECTION] : undefined;

describe("silent checklist reminder (ADR 0352)", () => {
  it("attaches one hidden note after eight unwritten batches and revokes it on every later request", async () => {
    const { runtime, requests, hostCall, events } = scriptedRuntime([
      search("discover"),
      write("write-open"),
      ...fillers("work", 8),
      write("write-after", open.map((item) => (item.status === "in_progress" ? { ...item, status: "completed" } : item))),
      "Done.",
      "Nothing else.",
    ]);
    try {
      await runtime.prompt("Track the implementation steps.", "user-1", "turn-1");
      // Only the request after the eighth unwritten batch carries the note.
      expect(active(requests)).toEqual([...Array<boolean>(10).fill(false), true, false]);
      const note = noteIn(requests[10]);
      expect(note).toContain("<todo_progress_reminder>");
      expect(note).toContain("8 tool steps");
      // Item text is quoted as a JSON string so it cannot close the note's tag.
      expect(note).toContain('[in_progress] "Wire the reminder"');
      // It is recorded as a hidden model system row and never reaches the conversation.
      const appended = hostCall.mock.calls.filter(([method]) => method === "session.appendMessage");
      expect(JSON.stringify(appended)).toContain("todo_progress_reminder");
      // Recorded once: a revoked note is never written again.
      expect(JSON.stringify(appended).split("<todo_progress_reminder>")).toHaveLength(2);
      expect(JSON.stringify(events)).not.toContain("todo_progress_reminder");

      // The next run starts from the user's message and still sends no note.
      await runtime.prompt("Anything else?", "user-2", "turn-2");
      expect(active(requests)).toEqual([...Array<boolean>(10).fill(false), true, false, false]);
    } finally {
      await runtime.dispose();
    }
  });

  it("stays silent while switched off and applies the switch from the next request", async () => {
    const { runtime, requests } = scriptedRuntime([
      search("discover"), write("write-open"), ...fillers("off", 8), "Done.",
      ...fillers("on", 8), "Done again.",
    ], { todoProgressReminderEnabled: false });
    try {
      await runtime.prompt("Track the implementation steps.", "user-1", "turn-1");
      expect(requests).toHaveLength(11);
      expect(active(requests)).not.toContain(true);

      runtime.setTodoProgressReminder(true);
      await runtime.prompt("Keep going.", "user-2", "turn-2");
      // A new run opens a fresh window; the step count still runs from the last write.
      expect(active(requests)).toEqual([...Array<boolean>(19).fill(false), true]);
      expect(noteIn(requests[19])).toContain("16 tool steps");
    } finally {
      await runtime.dispose();
    }
  });

  it("forgets the checklist after a rejected write and stays silent until the next committed one", async () => {
    const rejectedList = [{ content: "Rejected step", status: "in_progress" }];
    const { runtime, requests } = scriptedRuntime([
      search("discover"), write("write-open"), write("write-rejected", rejectedList), ...fillers("work", 8), "Done.",
    ], {
      // The host refuses the second write, as it does outside a running Agent turn.
      hostCall: async (method, params) => {
        if (method !== "tools.execute") return undefined;
        return JSON.stringify(params).includes("Rejected step")
          ? { ok: false, errorCode: "TOOL_DISABLED_IN_PLAN", content: { content: [{ type: "text", text: "TodoWrite is not available in this turn" }] } }
          : writeOk;
      },
    });
    try {
      await runtime.prompt("Track the implementation steps.", "user-1", "turn-1");
      const result = requests.at(-1)?.messages.find((message) => message.role === "toolResult" && message.toolCallId === "write-rejected");
      expect(result).toMatchObject({ isError: true });
      // Eight unwritten batches would remind with a remembered list; the rejection left none.
      expect(requests).toHaveLength(12);
      expect(active(requests)).not.toContain(true);
    } finally {
      await runtime.dispose();
    }
  });

  it("forgets the checklist when the host call throws, as for a rejected write", async () => {
    const thrownList = [{ content: "Thrown step", status: "in_progress" }];
    const { runtime, requests } = scriptedRuntime([
      search("discover"), write("write-open"), write("write-thrown", thrownList), ...fillers("work", 8), "Done.",
    ], {
      // The host connection drops while the second write is in flight.
      hostCall: async (method, params) => {
        if (method !== "tools.execute") return undefined;
        if (JSON.stringify(params).includes("Thrown step")) throw new Error("host connection lost");
        return writeOk;
      },
    });
    try {
      await runtime.prompt("Track the implementation steps.", "user-1", "turn-1");
      const result = requests.at(-1)?.messages.find((message) => message.role === "toolResult" && message.toolCallId === "write-thrown");
      expect(result).toMatchObject({ isError: true });
      expect(requests).toHaveLength(12);
      expect(active(requests)).not.toContain(true);
    } finally {
      await runtime.dispose();
    }
  });

  it("sends the note again when the request that carried it fails, and counts only delivered notes", async () => {
    const { runtime, requests } = scriptedRuntime([
      search("discover"), write("write-open"), ...fillers("work", 8),
      // The request that carries the note fails mid-stream. The runtime
      // retries it after its real one-second backoff.
      dropped,
      ...fillers("more", 16), "Done.",
    ]);
    try {
      await runtime.prompt("Track the implementation steps.", "user-1", "turn-1");
      expect(requests).toHaveLength(28);
      // The retry carries the note again. The failed attempt was not counted,
      // so the run still gets two delivered notes before it stops reminding.
      expect(active(requests).flatMap((on, index) => (on ? [index] : []))).toEqual([10, 11, 19]);
      expect(noteIn(requests[10])).toContain("8 tool steps");
      expect(noteIn(requests[11])).toContain("8 tool steps");
      expect(noteIn(requests[19])).toContain("16 tool steps");
    } finally {
      await runtime.dispose();
    }
  }, 10_000);
});

describe("silent checklist reminder and side questions (ADR 0352)", () => {
  it("keeps a recorded note out of a side question's snapshot", async () => {
    const { runtime, requests } = scriptedRuntime([search("discover"), write("write-open"), ...fillers("work", 9), "Done."]);
    const internals = runtime as unknown as {
      models: { streamSimple: (...args: never[]) => unknown };
      agent: { state: { messages: Parameters<typeof todoProgressActive>[0] } };
    };
    const scripted = internals.models.streamSimple;
    let inState: boolean | undefined;
    let inSnapshot: boolean | undefined;
    internals.models.streamSimple = (...args) => {
      const stream = scripted(...args);
      // The request after the note: the rebuilt context still holds the
      // recorded note, and a side question asked now must not inherit it.
      if (requests.length === 12) {
        inState = todoProgressActive(internals.agent.state.messages);
        inSnapshot = todoProgressActive(runtime.sideQuestionSnapshot().messages);
      }
      return stream;
    };
    try {
      await runtime.prompt("Track the implementation steps.", "user-1", "turn-1");
      expect(active(requests)).toEqual([...Array<boolean>(10).fill(false), true, false]);
      expect(inState).toBe(true);
      expect(inSnapshot).toBe(false);
    } finally {
      await runtime.dispose();
    }
  });
});
