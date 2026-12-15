import type { RacpEventEnvelope, RacpSessionSnapshot } from "@pi-harbor/shared";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { HostLinkState, Subscription } from "../hosts/host-link";
import { type ConversationLink, type ConversationView, watchConversation } from "./reader";

const createdAt = "2026-12-01T00:00:00.000Z";
const message = { id: "answer", role: "assistant", content: "Hi", createdAt };
const snapshot: RacpSessionSnapshot = {
  session: {
    id: "s", title: "Test", mode: "agent", status: "running", permissionMode: "ask",
    planningState: "inactive", queuedTurnIds: [], revision: 1, createdAt, updatedAt: createdAt,
  },
  items: [{ id: "i", itemType: "message", status: "completed", turnId: "t", content: message, createdAt }],
  activeItems: [], pendingApprovals: [], pendingInputs: [], queuedTurns: [], hasMoreHistory: false,
  cursor: { epoch: "e", sequence: 3 }, revision: 1, generatedAt: createdAt,
};
const delta: RacpEventEnvelope = {
  eventId: "delta", scope: "session", sessionId: "s", kind: "item.delta", revision: 1, occurredAt: createdAt,
  epoch: "e", afterSequence: 3, payload: { event: { type: "message_update", message, stream: "delta", deltaText: "!" } },
};

function fixture() {
  const views: ConversationView[] = [];
  const events = new Set<(event: RacpEventEnvelope) => void>();
  const states = new Set<(state: HostLinkState) => void>();
  const subscription: Subscription = {
    subscriptionId: "sub", ack: vi.fn(async () => {}), unsubscribe: vi.fn(async () => {}),
  };
  const attach = vi.fn<ConversationLink["attach"]>().mockResolvedValue(snapshot);
  const subscribe = vi.fn<ConversationLink["subscribe"]>().mockResolvedValue(subscription);
  const link: ConversationLink = {
    state: "connected", attach, subscribe,
    onEvent(handler) {
      events.add(handler);
      return () => events.delete(handler);
    },
    onStateChange(handler) {
      states.add(handler);
      return () => states.delete(handler);
    },
  };
  return {
    views, events, states, attach, subscribe, subscription,
    open: () => watchConversation(link, "s", (view) => views.push(view)),
    emit: (event: RacpEventEnvelope) => events.forEach((listener) => listener(event)),
  };
}

afterEach(() => { vi.useRealTimers(); });

describe("A-07 read-only conversation", () => {
  it("attaches, folds replay before the subscription response and batches only this session's live events", async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.subscribe.mockImplementationOnce(async () => {
      f.emit(delta);
      return f.subscription;
    });
    const stop = f.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.attach).toHaveBeenCalledWith("s");
    expect(f.subscribe).toHaveBeenCalledWith("s", snapshot.cursor);
    expect(f.views.at(-1)).toMatchObject({ status: "ready", transcript: { entries: [{ text: "Hi!" }] } });
    f.emit(delta);
    f.emit({ ...delta, eventId: "other", sessionId: "other" });
    f.emit({ ...delta, eventId: "host", scope: "host" });
    f.emit({ ...delta, eventId: "bad", payload: { event: { type: "message_update", message: null } } });
    f.emit({ ...delta, eventId: "next", payload: { event: { type: "message_update", message, stream: "delta", deltaText: "?" } } });
    await vi.advanceTimersByTimeAsync(50);
    expect(f.views.at(-1)).toMatchObject({ transcript: { entries: [{ text: "Hi!?" }] } });
    f.emit({ ...delta, eventId: "end", kind: "item.completed", sequence: 4, afterSequence: undefined,
      payload: { event: { type: "message_end", message } } });
    expect(f.subscription.ack).toHaveBeenCalledWith(4);
    stop();
    stop();
    await vi.advanceTimersByTimeAsync(50);
    expect(f.views.at(-1)).toMatchObject({ transcript: { entries: [{ text: "Hi!?" }] } });
    expect(f.events.size + f.states.size).toBe(0);
    expect(f.subscription.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("does not subscribe after leaving during attach, and releases a subscription that arrives late", async () => {
    const f = fixture();
    f.open()();
    await Promise.resolve();
    expect(f.subscribe).not.toHaveBeenCalled();
    const stop = f.open();
    await Promise.resolve();
    expect(f.events.size).toBe(1);
    stop();
    await Promise.resolve();
    expect(f.subscription.unsubscribe).toHaveBeenCalledTimes(1);
    expect(f.views.map((view) => view.status)).toEqual(["loading", "loading"]);
    expect(f.events.size + f.states.size).toBe(0);
  });

  it("cleans up a failed subscription, retries with a fresh snapshot and stops on disconnect", async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.subscribe.mockRejectedValueOnce(new Error("unreachable"));
    f.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.views.at(-1)?.status).toBe("failed");
    expect(f.events.size + f.states.size).toBe(0);
    f.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.views.at(-1)?.status).toBe("ready");
    f.emit(delta);
    f.states.forEach((listener) => listener("connecting"));
    await vi.advanceTimersByTimeAsync(50);
    expect(f.views.at(-1)?.status).toBe("offline");
    expect(f.events.size + f.states.size).toBe(0);
    expect(f.subscription.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("never shows another session's snapshot or a fabricated connection", async () => {
    vi.useFakeTimers();
    const f = fixture();
    watchConversation(null, "s", (view) => f.views.push(view));
    f.attach.mockResolvedValueOnce({ ...snapshot, session: { ...snapshot.session, id: "other" } });
    f.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.views.map((view) => view.status)).toEqual(["offline", "loading", "failed"]);
    expect(f.subscribe).not.toHaveBeenCalled();
  });
});

it("folds snapshot, replay and scoped live prompts before publishing read-only actions", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(createdAt));
  const f = fixture();
  const target = { sessionId: "s", turnId: "t", expiresAt: "2026-12-01T00:01:00Z" };
  const request = { ...target, id: "tool", kind: "tool", summary: "Review", revision: 1, allowedDecisions: ["deny"] } as const;
  const input = { ...target, id: "input", questions: [{ id: "q", question: "Name?", multiSelect: false, options: [] }] };
  f.attach.mockResolvedValueOnce({ ...snapshot,
    pendingApprovals: [{ ...request, allowedDecisions: ["deny"] }], pendingInputs: [input],
  });
  const event = { ...delta, turnId: "t", afterSequence: undefined };
  f.subscribe.mockImplementationOnce(async () => {
    f.emit({ ...event, sequence: 4, kind: "approval.requested", payload: { ...request, summary: "Updated", revision: 2 } });
    f.emit({ ...event, sequence: 5, kind: "input.resolved", payload: { inputId: "input" } });
    return f.subscription;
  });
  const stop = f.open();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.views.at(-1)).toMatchObject({ prompts: { approvals: [{ summary: "Updated", readOnly: true }], inputs: [] } });
  f.emit({ ...event, sequence: 6, kind: "input.requested", payload: { ...input, id: "next" } });
  f.emit({ ...event, sequence: 7, kind: "input.requested", payload: { ...input, sessionId: "other" } });
  f.emit({ ...event, sequence: 8, kind: "input.requested", payload: { ...input, turnId: "other" } });
  f.emit({ ...event, sequence: 9, kind: "input.requested", payload: { ...input, questions: [null] } });
  f.emit({ ...event, sequence: 10, kind: "approval.resolved", payload: { approvalId: "tool" } });
  expect(f.views.at(-1)).toMatchObject({ prompts: { approvals: [], inputs: [{ id: "next", readOnly: true }] } });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(f.views.at(-1)).toMatchObject({ prompts: { approvals: [], inputs: [] } });
  stop();
  expect(vi.getTimerCount()).toBe(0);
});
