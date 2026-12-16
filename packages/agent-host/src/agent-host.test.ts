import { describe, expect, it, vi } from "vitest";
import type {
  AgentEvent,
  AgentEventEnvelope,
  AskToolResolution,
  RacpEventEnvelope,
  RacpItemSummary,
  RacpPolicy,
  UiMessage,
} from "@pi-harbor/shared";

import { AgentHost, type AgentHostOptions } from "./agent-host.js";
import type { ApprovalPort, PendingToolRequest } from "./approvals.js";
import { RuntimePortError } from "./index.js";
import {
  MemoryQueueStore,
  type Clock,
  type IdSource,
  type Principal,
  type RuntimePort,
  type SessionPort,
  type SessionSummary,
  type TurnStartRequest,
  type TurnSteerRequest,
} from "./ports.js";

class FixedClock implements Clock {
  constructor(public current = Date.parse("2026-09-10T00:00:00.000Z")) {}
  now(): number {
    return this.current;
  }
}

class SeqIds implements IdSource {
  private counter = 0;
  next(prefix: string): string {
    this.counter += 1;
    return `${prefix}_${this.counter}`;
  }
}

class FakeRuntime implements RuntimePort {
  prompts: TurnStartRequest[] = [];
  steers: TurnSteerRequest[] = [];
  stops: string[] = [];
  aborts: Array<{ sessionId: string; turnId?: string }> = [];
  inputs: AskToolResolution[] = [];
  private counter = 0;
  promptOverride?: (request: TurnStartRequest) => Promise<{ turnId: string }>;
  failNext = false;
  /** When true, `steer` refuses so the promoted block must fall back. */
  refuseSteers = false;
  async prompt(request: TurnStartRequest): Promise<{ turnId: string }> {
    if (this.failNext) {
      this.failNext = false;
      throw Object.assign(new Error("runtime rejected"), { code: "AGENT_UNAVAILABLE" });
      throw Object.assign(new Error("runtime rejected"), { code: "AGENT_UNAVAILABLE" });
    }
    this.prompts.push(request);
    if (this.promptOverride) return this.promptOverride(request);
    this.counter += 1;
    return { turnId: `rt_${this.counter}` };
  }

  async steer(request: TurnSteerRequest): Promise<{ accepted: boolean }> {
    if (this.refuseSteers) return { accepted: false };
    this.steers.push(request);
    return { accepted: true };
  }
  async stop(sessionId: string): Promise<{ requested: boolean }> {
    this.stops.push(sessionId);
    return { requested: true };
  }
  async abort(sessionId: string, turnId?: string): Promise<void> {
    this.aborts.push({ sessionId, turnId });
  }
  async respondInput(resolution: AskToolResolution): Promise<void> {
    this.inputs.push(resolution);
  }
}

class FakeSessions implements SessionPort {
  summaries = new Map<string, SessionSummary>();
  items: RacpItemSummary[] = [];
  historyReads = 0;
  /** `sessionId:messageId` → turn id of that persisted user row. */
  messageTurns = new Map<string, string>();
  findReads = 0;
  async get(sessionId: string): Promise<SessionSummary | null> {
    return this.summaries.get(sessionId) ?? null;
  }
  async history(): Promise<{ items: RacpItemSummary[]; hasMore: boolean }> {
    this.historyReads += 1;
    return { items: this.items, hasMore: false };
  }
  async findMessage(sessionId: string, userMessageId: string): Promise<{ found: boolean; turnId?: string }> {
    this.findReads += 1;
    const turnId = this.messageTurns.get(`${sessionId}:${userMessageId}`);
    return turnId ? { found: true, turnId } : { found: false };
  }
}

class FakeApprovals implements ApprovalPort {
  tool: Array<{ requestId: string; decision: string }> = [];
  contract: Array<Record<string, unknown>> = [];
  pending: PendingToolRequest[] = [];
  async resolveTool(requestId: string, decision: "allow-once" | "allow-session" | "deny"): Promise<void> {
    this.tool.push({ requestId, decision });
  }
  async resolveContract(input: Record<string, unknown>): Promise<void> {
    this.contract.push(input);
  }
  async listPendingTools(sessionId?: string): Promise<PendingToolRequest[]> {
    return this.pending.filter((request) => !sessionId || request.sessionId === sessionId);
  }
}

const owner: Principal = { subject: "desktop", roles: ["owner"], pairedDevice: true };
const controller: Principal = { subject: "phone", roles: ["controller"] };
const approver: Principal = { subject: "reviewer", roles: ["approver"] };
const viewer: Principal = { subject: "watcher", roles: ["viewer"] };

function summary(id: string, permissionMode: SessionSummary["permissionMode"] = "ask"): SessionSummary {
  return {
    id,
    title: `Session ${id}`,
    projectId: "proj",
    mode: "agent",
    permissionMode,
    createdAt: "2026-09-10T00:00:00.000Z",
    updatedAt: "2026-09-10T00:00:00.000Z",
  };
}

function message(id: string, content: string, status: UiMessage["status"] = "streaming"): UiMessage {
  return { id, role: "assistant", content, createdAt: "2026-09-10T00:00:00.000Z", status };
}

function envelope(sessionId: string, turnId: string | undefined, event: AgentEvent): AgentEventEnvelope {
  return { sessionId, ...(turnId ? { turnId } : {}), ts: Date.parse("2026-09-10T00:00:01.000Z"), event };
}

function build(options: {
  permissionMode?: SessionSummary["permissionMode"];
  queueStore?: AgentHostOptions["queueStore"];
  authorizeDelivery?: AgentHostOptions["authorizeDelivery"];
  relayScopeForPrincipal?: AgentHostOptions["relayScopeForPrincipal"];
  resolveOrigin?: AgentHostOptions["resolveOrigin"];
  allowRemoteSessionGrants?: boolean;
  policy?: AgentHostOptions["policy"];
} = {}) {
  const runtime = new FakeRuntime();
  const sessions = new FakeSessions();
  sessions.summaries.set("s1", summary("s1", options.permissionMode));
  const approvals = new FakeApprovals();
  const clock = new FixedClock();
  const host = new AgentHost({
    runtime,
    sessions,
    approvals,
    clock,
    ids: new SeqIds(),
    queueStore: options.queueStore,
    authorizeDelivery: options.authorizeDelivery,
    relayScopeForPrincipal: options.relayScopeForPrincipal,
    resolveOrigin: options.resolveOrigin,
    limits: { maxQueuedTurnsPerSession: 2 },
    allowRemoteSessionGrants: options.allowRemoteSessionGrants,
    policy: options.policy,
  });
  const received: RacpEventEnvelope[] = [];
  const sub = host.subscribe(viewer, { scope: "session", sessionId: "s1" }, { deliver: (event) => received.push(event), close: () => {} });
  return { runtime, sessions, approvals, clock, host, received, sub };
}

describe("AgentHost principal control", () => {
  const other: Principal = { subject: "phone-2", roles: ["controller"] };
  const input = (text: string, sessionId = "s1") => ({ sessionId, input: { text }, context: { requestId: text } });

  async function persisted() {
    const queueStore = new MemoryQueueStore();
    for (const [id, sessionId, principal] of [
      ["remote", "s1", controller], ["local", "s1", owner],
      ["unopened", "s2", controller], ["another", "s2", other],
    ] as const) {
      await queueStore.push({
        id, sessionId, principalSubject: principal.subject, content: id,
        effectivePermissionMode: "ask", inputHash: id, createdAt: 1,
      });
    }
    return queueStore;
  }

  const account: Principal = { kind: "account-device", subject: "relay:acct:phone", roles: ["controller"] };

  function durableStore(store: MemoryQueueStore): NonNullable<AgentHostOptions["queueStore"]> {
    return {
      listAll: () => store.listAll(),
      push: (record) => store.push(record),
      remove: (id) => store.remove(id),
    };
  }

  it.each([owner, controller])("preserves non-relay stop semantics for $subject when the runtime declines", async (principal) => {
    const { host, runtime } = build();
    const { turn } = await host.startTurn(principal, input("local or direct"));
    vi.spyOn(runtime, "stop").mockResolvedValueOnce({ requested: false });
    await expect(host.stopTurn(principal, turn.id)).resolves.toMatchObject({ id: turn.id, status: "running" });
  });

  it("stops a dequeued relay turn by runtime ID and rejects stale or refused targets", async () => {
    const { host, runtime } = build({
      relayScopeForPrincipal: () => "a".repeat(64),
      authorizeDelivery: () => "deliver",
    });
    await host.start();
    const { turn } = await host.enqueueTurn(account, input("queued"));
    expect(turn.id).not.toBe("rt_1");
    const stop = vi.spyOn(runtime, "stop");
    await expect(host.stopTurn(account, turn.id)).resolves.toMatchObject({ id: turn.id });
    expect(stop).toHaveBeenCalledWith("s1", "rt_1");
    stop.mockResolvedValueOnce({ requested: false });
    await expect(host.stopTurn(account, turn.id)).rejects.toMatchObject({ code: "CONFLICT" });
    host.endTurn("s1", "rt_1", "completed");
    await host.startTurn(owner, input("replacement"));
    await expect(host.stopTurn(account, turn.id)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(stop).toHaveBeenCalledTimes(2);
    expect(host.observeWorkTarget("s1").activeTurnId).toBe("rt_2");
  });

  it("rejects withdrawal before durable startup and retries against every restored session", async () => {
    const store = await persisted();
    const { host } = build({ queueStore: durableStore(store) });
    const withdraw = () => host.cancelQueuedByPrincipal(controller.subject, "consent_withdrawn");
    await expect(withdraw()).rejects.toMatchObject({ retriable: true });
    expect(await store.listAll()).toHaveLength(4);
    await host.start();
    expect(await withdraw()).toBe(2);
    expect((await store.listAll()).map((record) => record.id)).toEqual(["local", "another"]);
    expect(await withdraw()).toBe(0);
  });

  it("coalesces durable startup and rejects withdrawals and new queue writes during restore", async () => {
    const store = await persisted();
    const snapshot = await store.listAll();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const queueStore = durableStore(store);
    const read = vi.spyOn(queueStore, "listAll").mockImplementation(async () => { await blocked; return snapshot; });
    const { host, received } = build({ queueStore });
    const first = host.start();
    const second = host.start();
    try {
      await expect(host.cancelQueuedByPrincipal(controller.subject, "consent_withdrawn")).rejects.toMatchObject({ retriable: true });
      await expect(host.enqueueTurn(owner, input("new"))).rejects.toMatchObject({ retriable: true });
      expect(await store.listAll()).toEqual(snapshot);
    } finally {
      release();
      await Promise.all([first, second]);
    }
    expect(await host.cancelQueuedByPrincipal(controller.subject, "consent_withdrawn")).toBe(2);
    await host.start();
    expect(read).toHaveBeenCalledOnce();
    expect(received.filter((event) => event.kind === "queue.held")).toHaveLength(1);
    expect(host.queue.list("s1").map((record) => record.id)).toEqual(["local"]);
  });

  it("retries failed startup on withdrawal and holds all surviving work", async () => {
    const store = await persisted();
    const queueStore = durableStore(store);
    const read = vi.spyOn(queueStore, "listAll")
      .mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(new Error("still offline"));
    const { host, runtime, received } = build({ queueStore });
    const withdraw = () => host.cancelQueuedByPrincipal(controller.subject, "consent_withdrawn");
    await expect(host.start()).rejects.toThrow("offline");
    await expect(withdraw()).rejects.toMatchObject({ code: "AGENT_UNAVAILABLE", retriable: true });
    expect(await store.listAll()).toHaveLength(4);
    expect(await Promise.all([withdraw(), withdraw()])).toEqual([2, 0]);
    await host.start();
    expect(read).toHaveBeenCalledTimes(3);
    expect((await store.listAll()).map((record) => record.id)).toEqual(["local", "another"]);
    expect(host.queue.isHeld("s1")).toBe(true);
    expect(host.queue.isHeld("s2")).toBe(true);
    expect(received.filter((event) => event.kind === "queue.held")).toHaveLength(1);
    expect(runtime.prompts).toEqual([]);
  });

  it.each(["desktop", "enqueue"])("restores before %s queue admission only after a failed start", async (path) => {
    const store = await persisted();
    await store.remove("remote");
    const queueStore = durableStore(store);
    const read = vi.spyOn(queueStore, "listAll").mockRejectedValueOnce(new Error("offline"));
    const { host, runtime } = build({ queueStore });
    const push = () => path === "desktop"
      ? host.startTurn(owner, { ...input("new"), admission: "queue" })
      : host.enqueueTurn(owner, input("new"));
    await expect(push()).rejects.toMatchObject({ code: "AGENT_UNAVAILABLE", retriable: true });
    expect(read).not.toHaveBeenCalled();
    await expect(host.start()).rejects.toThrow("offline");
    expect((await push()).turn).toMatchObject({ status: "queued", queuePosition: 2 });
    expect(host.queue.list("s1").map((entry) => entry.content)).toEqual(["local", "new"]);
    expect(host.queue.isHeld("s1")).toBe(true);
    expect(runtime.prompts).toEqual([]);
  });

  it("recognizes an empty durable startup and never acknowledges withdrawal after dispose", async () => {
    const { host } = build({ queueStore: durableStore(new MemoryQueueStore()) });
    await host.start();
    expect(await host.cancelQueuedByPrincipal(controller.subject, "consent_withdrawn")).toBe(0);
    host.dispose();
    await expect(host.cancelQueuedByPrincipal(controller.subject, "consent_withdrawn")).rejects.toMatchObject({ retriable: true });
  });

  it.each(["prioritize", "reorder"])("preserves desktop %s release of restored work", async (action) => {
    const { host, runtime } = build({ queueStore: await persisted() });
    await host.start();
    host.queueEntries("s1");
    if (action === "prioritize") await host.prioritizeTurn(owner, "local");
    else await host.reorderTurn(owner, "local", "up");
    expect(host.queue.isHeld("s1")).toBe(false);
    await vi.waitFor(() => expect(runtime.prompts.map((request) => request.content)).toEqual(["local"]));
  });

  it("keeps account attach, moves and kicks held until an explicit session-scoped resume", async () => {
    const { host, runtime, received } = build({ queueStore: await persisted(), relayScopeForPrincipal: () => "trusted-scope" });
    await host.start();
    const attached = await host.attach(account, { sessionId: "s1" });
    expect(attached.snapshot?.queueHeld).toBe(true);
    expect(await host.reorderTurn(account, "local", "up")).toEqual({ moved: true });
    await host.prioritizeTurn(account, "remote");
    host.kickDeferredQueues();
    host.kick("s1");
    for (const principal of [viewer, approver]) {
      await expect(host.resumeQueue(principal, "s1")).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    await expect(host.resumeQueue(account, "missing")).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await host.snapshot("s1")).queueHeld).toBe(true);
    expect(runtime.prompts).toEqual([]);
    expect(await host.resumeQueue(account, "s1")).toEqual({ released: true, queued: 2 });
    await vi.waitFor(() => expect(runtime.prompts.map((request) => request.content)).toEqual(["remote"]));
    expect(await host.resumeQueue(owner, "s1")).toEqual({ released: false, queued: 1 });
    expect((await host.snapshot("s1")).queueHeld).toBe(false);
    expect(host.queue.isHeld("s2")).toBe(true);
    expect(received.filter((event) => event.kind.startsWith("queue."))).toMatchObject([
      { kind: "queue.held", payload: { queueHeld: true, queued: 2 } },
      { kind: "queue.resumed", payload: { queueHeld: false, queued: 2 } },
    ]);
  });

  it("rechecks a deferred queue only on wake and never releases other restored sessions", async () => {
    let ready = false;
    const authorizeDelivery = vi.fn(() => ready ? "deliver" as const : "defer" as const);
    const { host, runtime } = build({ queueStore: await persisted(), authorizeDelivery });
    await host.start();
    expect(await host.resumeQueue(owner, "s1")).toEqual({ released: true, queued: 2 });
    await vi.waitFor(() => expect(authorizeDelivery).toHaveBeenCalledTimes(1));
    ready = true;
    host.kickDeferredQueues();
    await vi.waitFor(() => expect(runtime.prompts.map((request) => request.content)).toEqual(["remote"]));
    expect(host.queue.isHeld("s2")).toBe(true);
  });

  it("reads a replacement policy at both admission and deferred delivery", async () => {
    let current: RacpPolicy = { remoteMaxPermissionMode: "auto", applyCeilingToPairedDevices: false, approvalLifetimeMs: 1000 };
    let ready = false;
    const { host, runtime } = build({
      permissionMode: "auto", policy: { get: () => current }, authorizeDelivery: () => ready ? "deliver" : "defer",
      relayScopeForPrincipal: () => "trusted-scope",
    });
    expect((await host.enqueueTurn(account, input("first"))).turn.effectivePermissionMode).toBe("auto");
    current = { ...current, remoteMaxPermissionMode: "ask" };
    expect(host.policy.remoteMaxPermissionMode).toBe("ask");
    expect((await host.enqueueTurn(account, input("second"))).turn.effectivePermissionMode).toBe("ask");
    ready = true;
    host.kickDeferredQueues();
    await vi.waitFor(() => expect(runtime.prompts[0]?.permissionCeiling).toBe("ask"));
  });

  it("rejects withdrawal during a steering reservation and reports adapter failure without losing the input", async () => {
    const { host, runtime, received } = build();
    await host.startTurn(owner, input("active"));
    const queued = await host.enqueueTurn(owner, input("pending"));
    let rejectSteer!: (cause: Error) => void;
    const steer = vi.spyOn(runtime, "steer").mockImplementation(() => new Promise((_, reject) => { rejectSteer = reject; }));
    const delivery = host.prioritizeTurn(owner, queued.turn.id);
    await vi.waitFor(() => expect(steer).toHaveBeenCalledOnce());
    await expect(host.cancelQueuedByPrincipal(owner.subject, "consent_withdrawn")).rejects.toMatchObject({ code: "CONFLICT" });
    rejectSteer(new Error("adapter failure"));
    await delivery;
    expect(received.find((event) => event.kind === "turn.activity")).toMatchObject({
      turnId: queued.turn.id, payload: { event: { type: "error" } },
    });
    expect(await host.cancelQueuedByPrincipal(owner.subject, "consent_withdrawn")).toBe(1);
    expect(steer).toHaveBeenCalledOnce();
  });

  it("waits for durable cancellation across unopened sessions and serializes a simultaneous drain", async () => {
    const queueStore = await persisted();
    const { host, runtime, received } = build({ queueStore });
    await host.start();
    const remove = queueStore.remove.bind(queueStore);
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    queueStore.remove = async (id) => {
      if (id === "remote") await blocked;
      return remove(id);
    };
    const cancel = host.cancelQueuedByPrincipal(controller.subject, "consent_withdrawn");
    await host.attach(owner, { sessionId: "s1" });
    expect(received.some((event) => event.kind === "turn.canceled")).toBe(false);
    expect(runtime.prompts).toEqual([]);
    release();
    expect(await cancel).toBe(2);
    expect(await host.cancelQueuedByPrincipal(controller.subject, "consent_withdrawn")).toBe(0);
    expect(received.filter((event) => event.kind === "turn.canceled")).toMatchObject([
      { turnId: "remote", payload: { reason: "consent_withdrawn" } },
    ]);
    expect(runtime.prompts.map((request) => request.content)).toEqual(["local"]);
    expect((await queueStore.listAll()).map((record) => record.id)).toEqual(["another"]);
    expect(host.queue.isHeld("s2")).toBe(true);
  });

  it("rejects failed durable deletion without claiming cancellation and permits retry", async () => {
    const queueStore = await persisted();
    const { host, received } = build({ queueStore });
    await host.start();
    vi.spyOn(queueStore, "remove").mockRejectedValueOnce(new Error("storage failure"));
    await expect(host.cancelQueuedByPrincipal(controller.subject, "host_sharing_disabled")).rejects.toThrow("storage failure");
    expect(host.queue.peek("s1")?.id).toBe("remote");
    expect(received.map((event) => event.kind)).toEqual(["queue.held"]);
    await host.cancelQueuedByPrincipal(controller.subject, "host_sharing_disabled");
    expect(received.filter((event) => event.kind === "turn.canceled")).toMatchObject([
      { turnId: "remote", payload: { reason: "host_sharing_disabled" } },
    ]);
  });

  it("aborts only a removed device's restored runtime alias once and reports the reason on settlement", async () => {
    const { host, runtime, received, sessions } = build({ queueStore: await persisted() });
    await host.start();
    sessions.summaries.set("s3", summary("s3"));
    await host.startTurn(other, input("other", "s3"));
    host.ingest(envelope("desktop", "external", { type: "agent_start" }));
    await host.attach(owner, { sessionId: "s1" });
    await vi.waitFor(() => expect(host.getTurn("remote").status).toBe("running"));
    expect(await host.abortRunningByPrincipal(controller.subject, "consent_withdrawn")).toBe(0);
    vi.spyOn(runtime, "abort").mockRejectedValueOnce(new Error("runtime unavailable"));
    await expect(host.abortRunningByPrincipal(controller.subject, "device_removed")).rejects.toThrow("runtime unavailable");
    expect(await Promise.all([
      host.abortRunningByPrincipal(controller.subject, "device_removed"),
      host.abortRunningByPrincipal(controller.subject, "device_removed"),
    ])).toEqual([1, 0]);
    expect(runtime.aborts).toEqual([{ sessionId: "s1", turnId: "rt_2" }]);
    host.endTurn("s1", "rt_2", "interrupted");
    expect(received.find((event) => event.kind === "turn.interrupted")).toMatchObject({
      turnId: "remote", payload: { reason: "device_removed" },
    });
  });

  it("keeps a deferred head until a kick, then discards removed input ahead of local work", async () => {
    let ready = false;
    const { host, runtime, received } = build({
      authorizeDelivery: (record) => record.principalSubject === owner.subject ? "deliver" : ready ? "cancel" : "defer",
    });
    const remote = await host.enqueueTurn(controller, input("remote"));
    await host.enqueueTurn(owner, input("local"));
    expect(runtime.prompts).toEqual([]);
    expect(host.queue.peek("s1")?.id).toBe(remote.turn.id);
    ready = true;
    host.kick("s1");
    await vi.waitFor(() => expect(runtime.prompts.map((request) => request.content)).toEqual(["local"]));
    expect(received.find((event) => event.kind === "turn.canceled")).toMatchObject({
      turnId: remote.turn.id, payload: { reason: "device_removed" },
    });
  });

  it.each(["defer", "cancel"] as const)("rechecks trust if it changes to %s during durable removal", async (decision) => {
    const queueStore = new MemoryQueueStore();
    let changed = false;
    const remove = queueStore.remove.bind(queueStore);
    queueStore.remove = async (id) => {
      changed = true;
      return remove(id);
    };
    const { host, runtime, received } = build({ queueStore, authorizeDelivery: () => changed ? decision : "deliver" });
    const result = await host.enqueueTurn(controller, input("remote"));
    expect(runtime.prompts).toEqual([]);
    if (decision === "defer") {
      expect(result.turn.status).toBe("queued");
      expect(host.queue.peek("s1")?.id).toBe(result.turn.id);
      expect(await queueStore.listAll()).toMatchObject([{ id: result.turn.id }]);
    } else {
      expect(await queueStore.listAll()).toEqual([]);
      expect(received.find((event) => event.kind === "turn.canceled")).toMatchObject({
        turnId: result.turn.id, payload: { reason: "device_removed" },
      });
    }
  });

  it("reports failed background revocation and leaves the head available for retry", async () => {
    const queueStore = await persisted();
    const { host, runtime, received } = build({ queueStore, authorizeDelivery: () => "cancel" });
    await host.start();
    vi.spyOn(queueStore, "remove").mockRejectedValueOnce(new Error("storage failure"));
    await host.attach(owner, { sessionId: "s1" });
    await vi.waitFor(() => expect(received.filter((event) => event.kind === "turn.activity")).toMatchObject([
      { kind: "turn.activity", turnId: "remote", payload: { event: { type: "error" } } },
    ]));
    expect(runtime.prompts).toEqual([]);
    expect(host.queue.peek("s1")?.id).toBe("remote");
  });

  it("blocks unauthorized immediate steering and checks the rest of a promoted block again at delivery", async () => {
    let decision: "defer" | "cancel" = "defer";
    const { host, runtime } = build({
      authorizeDelivery: (record) => record.content === "blocked" ? decision : "deliver",
    });
    const first = await host.startTurn(owner, input("initial"));
    const blocked = await host.enqueueTurn(owner, input("blocked"));
    await host.prioritizeTurn(owner, blocked.turn.id);
    expect(runtime.steers).toEqual([]);
    expect(host.getTurn(blocked.turn.id).status).toBe("queued");
    decision = "cancel";
    host.endTurn("s1", first.turn.id, "completed");
    await vi.waitFor(() => expect(host.getTurn(blocked.turn.id).status).toBe("canceled"));
    const next = await host.startTurn(owner, input("next"));
    const allowed = await host.enqueueTurn(controller, input("allowed"));
    const denied = await host.enqueueTurn(controller, input("blocked"));
    await host.prioritizeTurn(controller, allowed.turn.id);
    await host.prioritizeTurn(controller, denied.turn.id);
    host.endTurn("s1", next.turn.id, "completed");
    await vi.waitFor(() => expect(host.getTurn(denied.turn.id).status).toBe("canceled"));
    expect(runtime.steers).toEqual([]);
    expect(runtime.prompts.map((request) => request.content)).toEqual(["initial", "next", "allowed"]);
  });
});

describe("AgentHost ingest", () => {
  it("provides live work state without reading transcript history", async () => {
    const { host, sessions } = build();
    expect(await host.workSnapshot("s1")).toMatchObject({ sessionId: "s1", mode: "agent", state: "idle", queue: [] });
    expect(sessions.historyReads).toBe(0);

    await host.startTurn(owner, { sessionId: "s1", input: { text: "current" }, context: { requestId: "work-1" } });
    await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "later" }, context: { requestId: "work-2" } });
    expect(await host.workSnapshot("s1")).toMatchObject({ state: "running", activeTurnId: "rt_1", queue: [{ position: 1 }] });
    expect(sessions.historyReads).toBe(0);
  });

  it("reconciles only a matching optimistic user item and ignores duplicate, unknown and wrong-turn acknowledgements", async () => {
    const { host, received, sessions } = build();
    sessions.summaries.set("s2", summary("s2"));
    const optimistic = { ...message("optimistic", "same", "streaming"), role: "user" as const };
    const durable = { ...optimistic, id: "durable", status: "complete" as const };
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "message_start", message: optimistic }));
    host.ingest(envelope("s2", "rt_2", { type: "message_start", message: optimistic }));
    const ack: AgentEvent = { type: "user_message_persisted", optimisticMessageId: "optimistic", message: durable };
    host.ingest(envelope("s1", "other-turn", ack));
    host.ingest(envelope("s1", "rt_1", { ...ack, optimisticMessageId: "unknown" }));
    expect((await host.snapshot("s1")).activeItems).toHaveLength(1);
    host.ingest(envelope("s1", "rt_1", ack));
    host.ingest(envelope("s1", "rt_1", ack));
    expect((await host.snapshot("s1")).activeItems).toEqual([]);
    const completed = received.filter((event) => event.kind === "item.completed");
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ sessionId: "s1", turnId: "rt_1", payload: { itemType: "message", itemId: "durable", event: ack } });
    expect(JSON.stringify(completed)).not.toContain("path");
    expect((await host.snapshot("s2")).activeItems.map((item) => item.id)).toEqual(["optimistic"]);
    expect(host.getTurn("rt_1").status).toBe("running");
  });

  it("maps a full turn to durable and ephemeral RACP events", () => {
    const { host, received } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "turn_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "message_start", message: message("m1", "") }));
    host.ingest(envelope("s1", "rt_1", { type: "message_update", message: message("m1", "Hel"), deltaText: "Hel" }));
    host.ingest(envelope("s1", "rt_1", { type: "message_end", message: message("m1", "Hello", "complete") }));
    host.ingest(envelope("s1", "rt_1", { type: "tool_start", toolCallId: "c1", toolName: "Read", args: { path: "a" } }));
    host.ingest(envelope("s1", "rt_1", { type: "tool_update", toolCallId: "c1", partialResult: "..." }));
    host.ingest(envelope("s1", "rt_1", { type: "tool_end", toolCallId: "c1", result: "ok" }));
    host.ingest(envelope("s1", "rt_1", { type: "turn_end" }));
    host.ingest(envelope("s1", "rt_1", { type: "agent_end", messageIds: ["m1"] }));

    const kinds = received.map((event) => `${event.kind}:${event.sequence ?? "e"}`);
    expect(kinds).toEqual([
      "turn.started:1",
      "turn.activity:e",
      "item.started:2",
      "item.delta:e",
      "item.completed:3",
      "item.started:4",
      "tool.progress:e",
      "item.completed:5",
      "turn.activity:e",
      "turn.completed:6",
      "session.changed:7",
    ]);
    const delta = received.find((event) => event.kind === "item.delta")!;
    expect(delta.afterSequence).toBe(2);
    expect((delta.payload as { event: AgentEvent }).event.type).toBe("message_update");
    expect((received[0]!.payload as { event: AgentEvent }).event).toEqual({ type: "agent_start" });
    expect(received.every((event) => event.epoch === received[0]!.epoch)).toBe(true);
    expect(host.getTurn("rt_1").status).toBe("completed");
  });

  it("forwards a tool_draft as an ephemeral tool delta that opens no item", async () => {
    const { host, received } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    const draft: AgentEvent = {
      type: "tool_draft",
      toolCallId: "c1",
      toolName: "Write",
      messageId: "m1",
      phase: "streaming",
      changes: [{ op: "set", path: [], value: { path: "a.ts" } }],
    };
    host.ingest(envelope("s1", "rt_1", draft));
    const delta = received.find((event) => event.kind === "item.delta")!;
    expect(delta.sequence).toBeUndefined();
    expect(delta.payload).toMatchObject({ itemType: "tool", itemId: "c1", event: draft });
    expect((await host.snapshot("s1")).activeItems).toEqual([]);
  });

  it("keeps active items for the snapshot while streaming and clears them at the end", async () => {
    const { host } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "message_start", message: message("m1", "") }));
    host.ingest(envelope("s1", "rt_1", { type: "message_update", message: message("m1", "partial text") }));
    const streaming = await host.snapshot("s1");
    expect(streaming.activeTurn?.status).toBe("running");
    expect(streaming.activeItems).toHaveLength(1);
    expect((streaming.activeItems[0]!.content as UiMessage).content).toBe("partial text");
    expect(streaming.cursor.sequence).toBe(2);
    host.ingest(envelope("s1", "rt_1", { type: "agent_end", messageIds: [] }), { interrupted: true });
    const done = await host.snapshot("s1");
    expect(done.activeItems).toEqual([]);
    expect(done.activeTurn).toBeUndefined();
    expect(host.getTurn("rt_1").status).toBe("interrupted");
    expect(done.session.status).toBe("idle");
  });

  it("applies delta-only message_update onto the live item snapshot", async () => {
    const { host } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "message_start", message: message("m1", "") }));
    host.ingest(envelope("s1", "rt_1", {
      type: "message_update",
      stream: "delta",
      message: { id: "m1", role: "assistant", content: "", createdAt: "2026-09-10T00:00:00.000Z", status: "streaming" },
      deltaText: "partial ",
    }));
    host.ingest(envelope("s1", "rt_1", {
      type: "message_update",
      stream: "delta",
      message: { id: "m1", role: "assistant", content: "", createdAt: "2026-09-10T00:00:00.000Z", status: "streaming" },
      deltaText: "text",
    }));
    const streaming = await host.snapshot("s1");
    expect((streaming.activeItems[0]!.content as UiMessage).content).toBe("partial text");
  });
});

describe("AgentHost busy delivery", () => {
  const input = (text: string) => ({
    sessionId: "s1", idempotencyKey: `key-${text}`, input: { text, userMessageId: `row-${text}` }, context: { requestId: text },
  });
  const busy = Object.assign(new Error("occupied"), { code: "AGENT_BUSY" });

  it.each(["promoted", "multiple"])("dequeues a %s head before runtime acceptance, even if the reply is lost", async (kind) => {
    const queueStore = new MemoryQueueStore();
    const { host, runtime } = build({ queueStore });
    const first = await host.startTurn(owner, input("active"));
    const a = await host.enqueueTurn(controller, input("a"));
    if (kind === "promoted") await host.prioritizeTurn(controller, a.turn.id);
    else await host.enqueueTurn(controller, input("b"));
    const tail = (await queueStore.listAll()).slice(1);
    let accept!: () => void;
    let reply!: () => void;
    const accepted = new Promise<void>((resolve) => { accept = resolve; });
    const pending = new Promise<void>((resolve) => { reply = resolve; });
    runtime.promptOverride = async () => {
      host.ingest(envelope("s1", "early", { type: "agent_start" }));
      accept();
      await pending;
      throw busy;
    };
    host.endTurn("s1", first.turn.id, "completed");
    await accepted;
    try {
      expect(host.getTurn(a.turn.id).status).toBe("running");
      expect(await queueStore.listAll()).toEqual(tail);
      const restarted = build({ queueStore });
      await restarted.host.start();
      expect(restarted.host.queue.list("s1")).toEqual(tail);
    } finally {
      reply();
    }
    // Wait behind the prompt acknowledgement on the same admission lock.
    await host.cancelQueuedByPrincipal("unrelated", "consent_withdrawn");
    expect(await queueStore.listAll()).toEqual(tail);
    expect(host.getTurn(a.turn.id).status).toBe("running");
    expect(runtime.prompts.map((request) => request.content)).toEqual(["active", "a"]);
  });

  it.each(["waiting for admission", "dequeueing"])("stops a fired retry on dispose while %s", async (phase) => {
    vi.useFakeTimers();
    try {
      const queueStore = new MemoryQueueStore();
      const { host, runtime } = build({ queueStore });
      runtime.promptOverride = async () => { throw busy; };
      const { turn } = await host.enqueueTurn(controller, input("pending"));
      runtime.promptOverride = undefined;
      const remove = queueStore.remove.bind(queueStore);
      if (phase === "dequeueing") {
        queueStore.remove = async (id) => {
          host.dispose();
          return remove(id);
        };
      }
      vi.advanceTimersByTime(2000);
      if (phase === "waiting for admission") host.dispose();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(runtime.prompts).toHaveLength(1);
      expect(host.queuedTurns("s1")).toEqual([turn]);
      expect(await queueStore.listAll()).toMatchObject([{ id: turn.id }]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a rejected head durable, coalesces duplicate admissions and resumes on settlement", async ({ onTestFinished }) => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const queueStore = new MemoryQueueStore();
    const { host, runtime, received } = build({ queueStore });
    const first = await host.startTurn(owner, input("active"));
    const a = await host.enqueueTurn(controller, input("a"));
    const b = await host.enqueueTurn(controller, input("b"));
    const before = structuredClone(await queueStore.listAll());
    runtime.promptOverride = async () => { throw busy; };
    host.endTurn("s1", first.turn.id, "completed");
    host.kick("s1");
    await vi.advanceTimersByTimeAsync(0);
    expect(host.getTurn(a.turn.id)).toEqual(a.turn);
    expect(await queueStore.listAll()).toEqual(before);
    const restarted = build({ queueStore });
    await restarted.host.start();
    expect(restarted.host.queue.list("s1")).toEqual(before);
    expect(host.queuedTurns("s1")).toEqual([a.turn, b.turn]);
    expect((await host.enqueueTurn(controller, input("a"))).turn).toEqual(a.turn);
    expect(runtime.prompts.map((request) => request.content)).toEqual(["active", "a"]);
    expect(received.some((event) => event.kind === "turn.failed")).toBe(false);
    await expect(host.startTurn(owner, { ...input("local"), admission: "reject_if_busy" })).rejects.toMatchObject({ code: "AGENT_BUSY" });
    runtime.promptOverride = undefined;
    host.endTurn("s1", first.turn.id, "completed");
    await vi.advanceTimersByTimeAsync(0);
    expect(host.getTurn(a.turn.id).status).toBe("running");
    expect(runtime.prompts[2]).toEqual(runtime.prompts[1]);
    expect(vi.getTimerCount()).toBe(0);
    host.endTurn("s1", "rt_2", "completed");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runtime.prompts.map((request) => request.content)).toEqual(["active", "a", "a", "b"]);
    expect(await queueStore.listAll()).toEqual([]);
  });

  it("backs off one timer per head, caps at 30s and rechecks permission before retry", async ({ onTestFinished }) => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    let revoked = false;
    const { host, runtime } = build({ authorizeDelivery: () => revoked ? "cancel" : "deliver" });
    runtime.promptOverride = async () => { throw busy; };
    const { turn } = await host.enqueueTurn(controller, input("pending"));
    expect(turn.status).toBe("queued");
    for (const [index, delay] of [2000, 4000, 8000, 16000, 30000, 30000].entries()) {
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(runtime.prompts).toHaveLength(index + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(runtime.prompts).toHaveLength(index + 2);
    }
    revoked = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(host.getTurn(turn.id).status).toBe("canceled");
    expect(runtime.prompts).toHaveLength(7);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the original promoted block even when push cannot persist priority", async ({ onTestFinished }) => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const queueStore = new MemoryQueueStore();
    const push = queueStore.push.bind(queueStore);
    for (const [id, priority] of [["a", 4], ["b", 5]] as const) {
      await push({ id, sessionId: "s1", content: id, priority, principalSubject: controller.subject,
        effectivePermissionMode: "ask", inputHash: id, idempotencyKey: `key-${id}`, createdAt: 1 });
    }
    const before = structuredClone(await queueStore.listAll());
    queueStore.push = ({ priority: _priority, ...record }) => push(record);
    const { host, runtime } = build({ queueStore });
    runtime.promptOverride = async () => { throw busy; };
    await host.start();
    await host.attach(owner, { sessionId: "s1" });
    await vi.advanceTimersByTimeAsync(0);
    expect(await queueStore.listAll()).toEqual(before);
    expect(host.queue.list("s1")).toEqual(before);
    const restarted = build({ queueStore });
    await restarted.host.start();
    expect(restarted.host.queue.list("s1")).toEqual(before);
    runtime.promptOverride = undefined;
    host.kick("s1");
    await vi.advanceTimersByTimeAsync(0);
    expect(runtime.prompts.map((request) => request.content)).toEqual(["a", "a"]);
    expect(runtime.steers.map((request) => request.content)).toEqual(["b"]);
    expect(await queueStore.listAll()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["cancel", "withdraw"])("does not resurrect a busy entry after %s", async (action) => {
    vi.useFakeTimers();
    try {
      const queueStore = new MemoryQueueStore();
      const { host, runtime } = build({ queueStore });
      runtime.promptOverride = async () => { throw busy; };
      const { turn } = await host.enqueueTurn(controller, input("pending"));
      if (action === "cancel") await host.cancelTurn(controller, turn.id);
      else expect(await host.cancelQueuedByPrincipal(controller.subject, "consent_withdrawn")).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
      host.kick("s1");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(runtime.prompts).toHaveLength(1);
      expect(await queueStore.listAll()).toEqual([]);
      expect(host.getTurn(turn.id).status).toBe("canceled");
    } finally {
      vi.useRealTimers();
    }
  });

  it("recovers a failed durable requeue and disposes the retry without deleting the head", async ({ onTestFinished }) => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const queueStore = new MemoryQueueStore();
    const { host, runtime, received } = build({ queueStore });
    vi.spyOn(queueStore, "requeueFront").mockRejectedValueOnce(new Error("offline"));
    runtime.promptOverride = async () => { throw busy; };
    const { turn } = await host.enqueueTurn(controller, input("pending"));
    expect(host.queuedTurns("s1")).toEqual([turn]);
    expect(received.some((event) => event.kind === "turn.activity")).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await queueStore.listAll()).toMatchObject([{ id: turn.id, idempotencyKey: "key-pending" }]);
    host.dispose();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runtime.prompts).toHaveLength(2);
    expect(host.queue.list("s1")).toEqual(await queueStore.listAll());
  });

  it("reports a failed durable dequeue without prompting and retries on kick", async ({ onTestFinished }) => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const queueStore = new MemoryQueueStore();
    const { host, runtime, received } = build({ queueStore });
    const first = await host.startTurn(owner, input("active"));
    const a = await host.enqueueTurn(controller, input("a"));
    await host.enqueueTurn(controller, input("b"));
    vi.spyOn(queueStore, "remove").mockRejectedValueOnce(new Error("offline"));
    host.endTurn("s1", first.turn.id, "completed");
    await vi.advanceTimersByTimeAsync(0);
    expect(host.getTurn(a.turn.id).status).toBe("queued");
    expect(runtime.prompts.map((request) => request.content)).toEqual(["active"]);
    expect((await queueStore.listAll()).map((entry) => entry.content)).toEqual(["a", "b"]);
    host.kick("s1");
    await vi.advanceTimersByTimeAsync(0);
    expect(host.getTurn(a.turn.id).status).toBe("running");
    expect(received.some((event) => event.kind === "turn.activity")).toBe(true);
    host.endTurn("s1", "rt_2", "completed");
    await vi.advanceTimersByTimeAsync(0);
    expect(runtime.prompts.map((request) => request.content)).toEqual(["active", "a", "b"]);
    expect(await queueStore.listAll()).toEqual([]);
  });

  it("does not queue immediate prompt failures or retry an error message without the busy code", async () => {
    const { host, runtime } = build();
    runtime.promptOverride = async () => { throw busy; };
    await expect(host.startTurn(owner, { ...input("local"), admission: "reject_if_busy" })).rejects.toBe(busy);
    expect(host.queuedTurns("s1")).toEqual([]);
    runtime.promptOverride = async () => { throw new Error("AGENT_BUSY"); };
    expect((await host.enqueueTurn(controller, input("bad"))).turn.status).toBe("failed");
  });

  it("reject_if_busy returns AGENT_BUSY without queueing while the session has an active turn", async () => {
    const queueStore = new MemoryQueueStore();
    const { host, runtime, received } = build({ queueStore });
    const first = await host.startTurn(owner, input("active"));
    // The default admission is reject_if_busy; an explicit one behaves the same.
    for (const admission of [undefined, "reject_if_busy"] as const) {
      await expect(host.startTurn(owner, {
        ...input(`busy-${admission ?? "default"}`),
        ...(admission ? { admission } : {}),
      })).rejects.toMatchObject({ code: "AGENT_BUSY" });
    }
    expect(host.queuedTurns("s1")).toEqual([]);
    expect(await queueStore.listAll()).toEqual([]);
    expect(runtime.prompts.map((request) => request.content)).toEqual(["active"]);
    expect(host.getTurn(first.turn.id).status).toBe("running");
    expect(received.some((event) => event.kind === "turn.queued")).toBe(false);
  });
});

describe("RuntimePortError", () => {
  it("is exported from the package entry and carries the adapter's code", () => {
    const cause = Object.assign(new Error("occupied"), { errorCode: "AGENT_BUSY" });
    const error = new RuntimePortError("AGENT_BUSY", "the session already has an active turn", { cause });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(RuntimePortError);
    expect(error.name).toBe("RuntimePortError");
    expect(error.code).toBe("AGENT_BUSY");
    expect(error.message).toBe("the session already has an active turn");
    expect(error.cause).toBe(cause);
    // Agent Host reacts to `code` alone; status 1469/1615 read nothing else.
    expect(Object.keys(error).sort()).toEqual(["code", "name"]);
  });
});

describe("AgentHost turns", () => {
  it("drains an idle explicit enqueue and preserves voice provenance", async () => {
    const { host, runtime } = build({ queueStore: new MemoryQueueStore() });
    const result = await host.enqueueTurn(owner, {
      sessionId: "s1",
      idempotencyKey: "voice:call-1:operation-1",
      input: {
        text: "Check the login flow",
        userMessageId: "message-1",
        voiceOrigin: { callId: "call-1", operationId: "operation-1" },
      },
      context: { requestId: "voice-enqueue-1" },
    });

    expect(result.turn.status).toBe("running");
    expect(runtime.prompts).toHaveLength(1);
    expect(runtime.prompts[0]).toMatchObject({
      content: "Check the login flow",
      userMessageId: "message-1",
      voiceOrigin: { callId: "call-1", operationId: "operation-1" },
    });
    expect(host.queueEntries("s1")).toHaveLength(0);
  });

  it("cannot cancel a voice queue entry after dispatch begins while its acknowledgement is pending", async () => {
    const { host, runtime } = build({ queueStore: new MemoryQueueStore() });
    const first = await host.startTurn(owner, {
      sessionId: "s1", input: { text: "first" }, context: { requestId: "first-request" },
    });
    const queued = await host.enqueueTurn(owner, {
      sessionId: "s1",
      idempotencyKey: "voice:call-1:operation-queued",
      input: { text: "voice follow-up", userMessageId: "voice-message", voiceOrigin: { callId: "call-1", operationId: "operation-queued" } },
      context: { requestId: "queued-request" },
    });
    let acknowledge!: (value: { turnId: string }) => void;
    let entered!: () => void;
    const dispatching = new Promise<void>((resolve) => { entered = resolve; });
    runtime.promptOverride = async () => {
      entered();
      return new Promise((resolve) => { acknowledge = resolve; });
    };
    host.ingest(envelope("s1", first.turn.id, { type: "agent_end", messageIds: [] }));
    await dispatching;
    const rejected = expect(host.cancelTurn(owner, queued.turn.id)).rejects.toMatchObject({ code: "CONFLICT" });
    acknowledge({ turnId: "runtime-voice-queued" });
    await rejected;
    expect(host.getTurn(queued.turn.id).status).toBe("running");
    expect(runtime.prompts.filter((request) => request.userMessageId === "voice-message")).toHaveLength(1);
    expect(runtime.stops).toEqual([]);
    expect(runtime.aborts).toEqual([]);
    expect(host.queueEntries("s1")).toEqual([]);
  });

  it("serializes same-session admission while independent sessions can start", async () => {
    const { host, runtime, sessions } = build();
    sessions.summaries.set("s2", summary("s2"));
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const starting = new Promise<void>((resolve) => { entered = resolve; });
    const prompt = runtime.prompt.bind(runtime);
    vi.spyOn(runtime, "prompt").mockImplementation(async (request) => {
      if (request.content === "first") {
        entered();
        await gate;
      }
      return prompt(request);
    });
    const first = host.startTurn(owner, {
      sessionId: "s1", admission: "queue", input: { text: "first", sessionMessageId: "m1" }, context: { requestId: "r1" },
    });
    await starting;
    const second = host.startTurn(owner, {
      sessionId: "s1", admission: "queue", input: { text: "second", sessionMessageId: "m2" }, context: { requestId: "r2" },
    });
    const sibling = await host.startTurn(owner, {
      sessionId: "s2", input: { text: "sibling" }, context: { requestId: "r3" },
    });
    expect(sibling.turn.status).toBe("running");
    release();
    const [started, queued] = await Promise.all([first, second]);
    expect(started.turn.status).toBe("running");
    expect(queued.turn.status).toBe("queued");
    expect(runtime.prompts.filter((request) => request.sessionId === "s1").map((request) => request.sessionMessageId)).toEqual(["m1"]);
    expect(host.queueEntries("s1")[0]?.sessionMessageId).toBe("m2");
    host.ingest(envelope("s1", started.turn.id, { type: "agent_end", messageIds: [] }));
    await vi.waitFor(() => expect(runtime.prompts.at(-1)?.sessionMessageId).toBe("m2"));
  });

  it("rejects Live admission after the bound workspace identity changes", async () => {
    const { host, sessions, runtime } = build();
    const authorized = JSON.stringify(["project-a", "/workspace/a"]);
    sessions.summaries.set("s1", { ...summary("s1"), workspaceIdentity: JSON.stringify(["project-b", "/workspace/b"]) });

    await expect(host.startTurn(owner, {
      sessionId: "s1",
      expectedWorkspaceIdentity: authorized,
      input: { text: "do not run in the moved workspace", voiceOrigin: { callId: "call-1", operationId: "operation-1" } },
      context: { requestId: "workspace-guard" },
    })).rejects.toMatchObject({ code: "WORKSPACE_CHANGED" });

    expect(runtime.prompts).toHaveLength(0);
    expect(host.queueEntries("s1")).toHaveLength(0);
  });

  it("includes collaboration identity in idempotency checks", async () => {
    const { host, runtime } = build();
    const request = {
      sessionId: "s1", idempotencyKey: "delivery", input: { text: "same text", sessionMessageId: "m1" }, context: { requestId: "r1" },
    };
    const [first, same] = await Promise.all([host.startTurn(owner, request), host.startTurn(owner, request)]);
    expect(same.turn.id).toBe(first.turn.id);
    expect(runtime.prompts).toHaveLength(1);
    await expect(host.startTurn(owner, { ...request, input: { ...request.input, sessionMessageId: "m2" } })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });

  it("reconciles only the exact session, operation, and user-message identity", async () => {
    const { host } = build();
    const voiceOrigin = { callId: "call-a", operationId: "operation-a" };
    const result = await host.startTurn(owner, {
      sessionId: "s1",
      idempotencyKey: "voice:call-a:operation-a",
      input: { text: "inspect", userMessageId: "message-a", voiceOrigin },
      context: { requestId: "request-a" },
    });

    expect(host.lookupTurnByIdempotency(owner, {
      sessionId: "s1",
      idempotencyKey: "voice:call-a:operation-a",
      userMessageId: "message-a",
      voiceOrigin,
    })?.id).toBe(result.turn.id);
    expect(host.lookupTurnByIdempotency(owner, {
      sessionId: "s1",
      idempotencyKey: "voice:call-a:operation-a",
      userMessageId: "message-other",
      voiceOrigin,
    })).toBeUndefined();
    expect(host.lookupTurnByIdempotency(owner, {
      sessionId: "s1",
      idempotencyKey: "voice:call-a:operation-a",
      userMessageId: "message-a",
      voiceOrigin: { ...voiceOrigin, operationId: "operation-other" },
    })).toBeUndefined();
  });

  it("cancels a queued collaboration message without dispatching it", async () => {
    const store = new MemoryQueueStore();
    const { host, runtime } = build({ queueStore: store });
    const first = await host.startTurn(owner, { sessionId: "s1", input: { text: "first" }, context: { requestId: "r1" } });
    const second = await host.startTurn(owner, {
      sessionId: "s1", admission: "queue", input: { text: "later", sessionMessageId: "m2" }, context: { requestId: "r2" },
    });
    expect(await host.cancelSessionMessage(owner, "s1", "unknown")).toBe(false);
    expect(await host.cancelSessionMessage(owner, "s1", "m2")).toBe(true);
    expect(host.getTurn(second.turn.id).status).toBe("canceled");
    expect(await store.listAll()).toEqual([]);
    host.ingest(envelope("s1", first.turn.id, { type: "agent_end", messageIds: [] }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts.map((request) => request.content)).toEqual(["first"]);
  });

  it("starts immediately, applies the ceiling, and honors idempotency", async () => {
    const { host, runtime } = build({ permissionMode: "auto" });
    const started = await host.startTurn(controller, {
      sessionId: "s1",
      idempotencyKey: "k1",
      input: { text: "hello" },
      context: { requestId: "r1" },
    });
    expect(started.turn.status).toBe("running");
    expect(started.turn.effectivePermissionMode).toBe("ask");
    expect(runtime.prompts[0]!.effectivePermissionMode).toBe("ask");
    const again = await host.startTurn(controller, {
      sessionId: "s1",
      idempotencyKey: "k1",
      input: { text: "hello" },
      context: { requestId: "r2" },
    });
    expect(again.turn.id).toBe(started.turn.id);
    expect(runtime.prompts).toHaveLength(1);
    await expect(
      host.startTurn(controller, { sessionId: "s1", idempotencyKey: "k1", input: { text: "other" }, context: { requestId: "r3" } }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });

  it("exempts the paired desktop from the ceiling and rejects stale revisions", async () => {
    const { host, runtime } = build({ permissionMode: "auto" });
    await expect(
      host.startTurn(owner, { sessionId: "s1", input: { text: "x" }, context: { requestId: "r", expectedRevision: 9 } }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const started = await host.startTurn(owner, { sessionId: "s1", input: { text: "x" }, context: { requestId: "r", expectedRevision: 0 } });
    expect(started.turn.effectivePermissionMode).toBe("auto");
    expect(runtime.prompts[0]!.principal.subject).toBe("desktop");
    await expect(host.startTurn(viewer, { sessionId: "s1", input: { text: "x" }, context: { requestId: "r" } })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("queues behind an active turn, drains in order, and aliases runtime ids", async () => {
    const { host, runtime, received } = build();
    const first = await host.startTurn(controller, { sessionId: "s1", input: { text: "one" }, context: { requestId: "r1" } });
    host.ingest(envelope("s1", first.turn.id, { type: "agent_start" }));
    await expect(host.startTurn(controller, { sessionId: "s1", input: { text: "two" }, context: { requestId: "r2" } })).rejects.toMatchObject({
      code: "AGENT_BUSY",
    });
    const queued = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "two" }, context: { requestId: "r3" } });
    expect(queued.turn.status).toBe("queued");
    expect(queued.turn.queuePosition).toBe(1);
    const third = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "three" }, context: { requestId: "r4" } });
    expect(third.turn.queuePosition).toBe(2);
    await expect(
      host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "four" }, context: { requestId: "r5" } }),
    ).rejects.toMatchObject({ code: "AGENT_BUSY", details: { queueFull: true } });
    expect(received.filter((event) => event.kind === "turn.queued")).toHaveLength(2);
    const snapshot = await host.snapshot("s1");
    expect(snapshot.queuedTurns.map((turn) => turn.queuePosition)).toEqual([1, 2]);
    expect(snapshot.session.queuedTurnIds).toEqual([queued.turn.id, third.turn.id]);

    const canceled = await host.cancelTurn(controller, third.turn.id);
    expect(canceled.status).toBe("canceled");
    expect(received.some((event) => event.kind === "turn.canceled")).toBe(true);

    host.ingest(envelope("s1", first.turn.id, { type: "agent_end", messageIds: [] }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["one", "two"]);
    host.ingest(envelope("s1", "rt_2", { type: "agent_start" }));
    const started = received.filter((event) => event.kind === "turn.started");
    expect(started.map((event) => event.turnId)).toEqual([first.turn.id, queued.turn.id]);
    expect(host.getTurn(queued.turn.id).status).toBe("running");
    await host.interruptTurn(controller, queued.turn.id);
    expect(runtime.aborts).toEqual([{ sessionId: "s1", turnId: "rt_2" }]);
    await host.stopTurn(controller, queued.turn.id);
    expect(runtime.stops).toEqual(["s1"]);
  });

  it("re-applies a tightened policy ceiling when a queued turn is delivered", async () => {
    const { host, runtime } = build({
      permissionMode: "auto",
      queueStore: new MemoryQueueStore(),
      policy: { remoteMaxPermissionMode: "auto", applyCeilingToPairedDevices: true },
    });
    const first = await host.startTurn(controller, {
      sessionId: "s1",
      input: { text: "one" },
      context: { requestId: "ceiling-r1" },
    });
    host.ingest(envelope("s1", first.turn.id, { type: "agent_start" }));
    const queued = await host.startTurn(controller, {
      sessionId: "s1",
      admission: "queue",
      input: { text: "two" },
      context: { requestId: "ceiling-r2" },
    });
    expect(queued.turn.effectivePermissionMode).toBe("auto");

    // The Host tightens sharing while the entry waits.
    host.policy.remoteMaxPermissionMode = "ask";
    host.ingest(envelope("s1", first.turn.id, { type: "agent_end", messageIds: [] }));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(runtime.prompts.map((prompt) => prompt.effectivePermissionMode)).toEqual([
      "auto",
      "ask",
    ]);
    expect(runtime.prompts[1]?.permissionCeiling).toBe("ask");
    expect(host.getTurn(queued.turn.id).effectivePermissionMode).toBe("ask");
  });

  it("does not let a late prompt acknowledgement revive a terminal turn", async () => {
    const { host, runtime } = build();
    runtime.promptOverride = async () => {
      host.ingest(envelope("s1", "runtime-early", { type: "agent_start" }));
      host.ingest(envelope("s1", "runtime-early", { type: "agent_end", messageIds: [] }));
      return { turnId: "runtime-early" };
    };

    const result = await host.startTurn(owner, {
      sessionId: "s1",
      input: { text: "finish quickly" },
      context: { requestId: "prompt-ack-after-terminal" },
    });

    expect(result.turn.status).toBe("completed");
    expect(host.getTurn(result.turn.id).status).toBe("completed");
    const snapshot = await host.snapshot("s1");
    expect(snapshot.session.status).toBe("idle");
    expect(snapshot.session.activeTurnId).toBeUndefined();
    expect(snapshot.activeTurn).toBeUndefined();
  });


  it("delivers Send now into the active turn without stopping it or draining ordinary input", async () => {
    const { host, runtime } = build();
    const first = await host.startTurn(owner, { sessionId: "s1", input: { text: "original task" }, context: { requestId: "initial" } });
    const second = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "ordinary follow-up" }, context: { requestId: "queued" } });
    const attachments = [{ kind: "file" as const, path: "/fixture/notes.txt", name: "notes.txt" }];
    const correction = await host.startTurn(owner, {
      sessionId: "s1", admission: "queue",
      input: { text: "correct the plan", userMessageId: "correction-user", attachments },
      context: { requestId: "correction" },
    });
    expect(runtime.steers).toEqual([]);

    await host.prioritizeTurn(owner, correction.turn.id);

    expect(runtime.steers).toEqual([expect.objectContaining({
      sessionId: "s1", turnId: "rt_1", content: "correct the plan",
      userMessageId: "correction-user", attachments,
    })]);
    expect(runtime.stops).toEqual([]);
    expect(runtime.aborts).toEqual([]);
    expect(runtime.prompts.map((entry) => entry.content)).toEqual(["original task"]);
    expect(host.getTurn(first.turn.id).status).toBe("running");
    expect(host.getTurn(correction.turn.id).status).toBe("canceled");
    expect(host.queueEntries("s1").map((entry) => entry.turn.id)).toEqual([second.turn.id]);

    host.endTurn("s1", "rt_1", "completed");
    await vi.waitFor(() => expect(runtime.prompts.map((entry) => entry.content)).toEqual(["original task", "ordinary follow-up"]));
    expect(runtime.steers).toHaveLength(1);
  });

  it("folds the rest of the promoted block into the started turn, in click order", async () => {
    const { host, runtime } = build();
    runtime.refuseSteers = true;
    const first = await host.startTurn(controller, { sessionId: "s1", input: { text: "one" }, context: { requestId: "r1" } });
    host.ingest(envelope("s1", first.turn.id, { type: "agent_start" }));
    const second = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "two" }, context: { requestId: "r2" } });
    const third = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "three" }, context: { requestId: "r3" } });
    // Send now on the later row first, then on the earlier one: click order is
    // delivery order.
    await host.prioritizeTurn(controller, third.turn.id);
    await host.prioritizeTurn(controller, second.turn.id);
    expect(host.queueEntries("s1").map((entry) => entry.content)).toEqual(["three", "two"]);

    runtime.refuseSteers = false;
    host.ingest(envelope("s1", first.turn.id, { type: "agent_end", messageIds: [] }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    // One turn carries both rows: the first click starts it, the second joins it
    // as input.
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["one", "three"]);
    expect(runtime.steers.map((steer) => steer.content)).toEqual(["two"]);
    expect(runtime.steers[0]?.turnId).toBe("rt_2");
    expect(host.queueEntries("s1")).toHaveLength(0);
    // The injected row never runs its own turn.
    expect(host.getTurn(second.turn.id).status).toBe("canceled");
    expect(host.getTurn(third.turn.id).status).toBe("running");
  });

  it("retains queued input whose permission mode differs from the active turn", async () => {
    const { host, runtime } = build({ permissionMode: "auto" });
    const first = await host.startTurn(owner, { sessionId: "s1", input: { text: "owner task" }, context: { requestId: "owner" } });
    const queued = await host.startTurn(controller, {
      sessionId: "s1", admission: "queue", input: { text: "remote input" }, context: { requestId: "remote" },
    });
    expect(first.turn.effectivePermissionMode).toBe("auto");
    expect(queued.turn.effectivePermissionMode).toBe("ask");

    await host.prioritizeTurn(controller, queued.turn.id);

    expect(runtime.steers).toEqual([]);
    expect(runtime.stops).toEqual([]);
    expect(host.queueEntries("s1").map((entry) => entry.turn.id)).toEqual([queued.turn.id]);
    host.endTurn("s1", "rt_1", "completed");
    await vi.waitFor(() => expect(runtime.prompts).toHaveLength(2));
    expect(runtime.prompts[1]?.effectivePermissionMode).toBe("ask");
  });

  it("delivers into an externally started Desktop turn using the stored session mode", async () => {
    const { host, runtime } = build({ permissionMode: "auto" });
    host.ingest(envelope("s1", "desktop-turn", { type: "agent_start" }));
    const correction = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "correct now" }, context: { requestId: "correction" } });
    await host.prioritizeTurn(owner, correction.turn.id);
    expect(runtime.steers).toEqual([expect.objectContaining({ turnId: "desktop-turn", content: "correct now" })]);
    expect(host.queueEntries("s1")).toEqual([]);
    expect(runtime.stops).toEqual([]);
  });

  it.each([controller, owner])("keeps remote input queued when promoting into an externally started Desktop turn ($subject)", async (promoter) => {
    const { host, runtime } = build();
    host.ingest(envelope("s1", "desktop-turn", { type: "agent_start" }));
    const queued = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "remote input" }, context: { requestId: "remote" } });
    await host.prioritizeTurn(promoter, queued.turn.id);
    expect(runtime.steers).toEqual([]);
    expect(host.queueEntries("s1").map((entry) => entry.turn.id)).toEqual([queued.turn.id]);
    expect(runtime.stops).toEqual([]);
  });

  it("preserves boundary delivery for an unpaired controller's Send now", async () => {
    const { host, runtime } = build();
    const first = await host.startTurn(controller, { sessionId: "s1", input: { text: "remote task" }, context: { requestId: "first" } });
    const queued = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "remote follow-up" }, context: { requestId: "second" } });
    await host.prioritizeTurn(controller, queued.turn.id);
    expect(runtime.steers).toEqual([]);
    expect(host.queueEntries("s1")).toHaveLength(1);
    host.endTurn("s1", first.turn.id, "completed");
    await vi.waitFor(() => expect(runtime.prompts.map((entry) => entry.content)).toEqual(["remote task", "remote follow-up"]));
  });

  it("serializes concurrent Send now deliveries without stopping or duplicating input", async () => {
    const { host, runtime } = build();
    await host.startTurn(owner, { sessionId: "s1", input: { text: "original" }, context: { requestId: "original" } });
    const first = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "first correction" }, context: { requestId: "first" } });
    const second = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "second correction" }, context: { requestId: "second" } });
    let acknowledge!: () => void;
    const pending = new Promise<void>((resolve) => { acknowledge = resolve; });
    runtime.steer = async (request) => {
      runtime.steers.push(request);
      if (request.content === "first correction") await pending;
      return { accepted: true };
    };
    const firstSend = host.prioritizeTurn(owner, first.turn.id);
    await vi.waitFor(() => expect(runtime.steers).toHaveLength(1));
    await host.prioritizeTurn(owner, second.turn.id);
    await expect(host.prioritizeTurn(owner, first.turn.id)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(host.cancelTurn(owner, first.turn.id)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(runtime.steers.map((entry) => entry.content)).toEqual(["first correction"]);
    acknowledge();
    await firstSend;
    expect(runtime.steers.map((entry) => entry.content)).toEqual(["first correction", "second correction"]);
    expect(host.queueEntries("s1")).toEqual([]);
    expect(runtime.stops).toEqual([]);
  });

  it("preserves queued input when its target turn ends during steering admission", async () => {
    const { host, runtime } = build();
    await host.startTurn(owner, { sessionId: "s1", input: { text: "original" }, context: { requestId: "original" } });
    const queued = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "correction" }, context: { requestId: "correction" } });
    let refuse!: () => void;
    const pending = new Promise<void>((resolve) => { refuse = resolve; });
    const attempted: string[] = [];
    runtime.steer = async (request) => {
      attempted.push(request.turnId);
      await pending;
      return { accepted: false };
    };
    const send = host.prioritizeTurn(owner, queued.turn.id);
    await vi.waitFor(() => expect(attempted).toEqual(["rt_1"]));
    host.endTurn("s1", "rt_1", "completed");
    expect(host.queueEntries("s1")).toHaveLength(1);
    refuse();
    await send;
    await vi.waitFor(() => expect(runtime.prompts.map((entry) => entry.content)).toEqual(["original", "correction"]));
    expect(attempted).toEqual(["rt_1"]);
    expect(host.queueEntries("s1")).toEqual([]);
  });

  it("keeps a promoted row queued when the runtime cannot steer it", async () => {
    const { host, runtime } = build();
    runtime.refuseSteers = true;
    const first = await host.startTurn(controller, { sessionId: "s1", input: { text: "one" }, context: { requestId: "r1" } });
    host.ingest(envelope("s1", first.turn.id, { type: "agent_start" }));
    const second = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "two" }, context: { requestId: "r2" } });
    const third = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "three" }, context: { requestId: "r3" } });
    await host.prioritizeTurn(controller, second.turn.id);
    await host.prioritizeTurn(controller, third.turn.id);

    host.ingest(envelope("s1", first.turn.id, { type: "agent_end", messageIds: [] }));
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Nothing is lost: the refused row is still the next queued turn.
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["one", "two"]);
    expect(host.queueEntries("s1").map((entry) => entry.content)).toEqual(["three"]);
    expect(host.getTurn(third.turn.id).status).toBe("queued");
  });

  it("settles a turn whose terminal event never reached the Host", async () => {
    const { host, runtime } = build();
    const first = await host.startTurn(controller, { sessionId: "s1", input: { text: "one" }, context: { requestId: "r1" } });
    host.ingest(envelope("s1", first.turn.id, { type: "agent_start" }));
    await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "two" }, context: { requestId: "r2" } });

    // Main finalized the abort; `isStaleTerminalEvent` dropped the agent_end, so
    // the settlement itself must close the turn and release the queue.
    host.endTurn("s1", first.turn.id, "interrupted");
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(host.getTurn(first.turn.id).status).toBe("interrupted");
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["one", "two"]);
    expect(host.queueEntries("s1")).toHaveLength(0);
  });
  it("marks a queued turn failed when the runtime rejects it and keeps draining", async () => {
    const { host, runtime, received } = build();
    const first = await host.startTurn(controller, { sessionId: "s1", input: { text: "one" }, context: { requestId: "r1" } });
    host.ingest(envelope("s1", first.turn.id, { type: "agent_start" }));
    const bad = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "bad" }, context: { requestId: "r2" } });
    await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "good" }, context: { requestId: "r3" } });
    runtime.failNext = true;
    host.ingest(envelope("s1", first.turn.id, { type: "agent_end", messageIds: [] }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(host.getTurn(bad.turn.id).status).toBe("failed");
    expect(received.some((event) => event.kind === "turn.failed")).toBe(true);
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["one", "good"]);
  });

  it("holds a restored queue until a controller attaches", async () => {
    const store = new MemoryQueueStore();
    await store.push({
      id: "turn_restored",
      sessionId: "s1",
      principalSubject: "phone",
      content: "after reboot",
      sessionMessageId: "restored-message",
      effectivePermissionMode: "ask",
      inputHash: "h",
      createdAt: 1,
    });
    const { host, runtime } = build({ queueStore: store });
    await host.start();
    const asViewer = await host.attach(viewer, { sessionId: "s1" });
    expect(asViewer.snapshot?.queuedTurns.map((turn) => turn.id)).toEqual(["turn_restored"]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts).toHaveLength(0);
    await host.attach(controller, { sessionId: "s1" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["after reboot"]);
    expect(runtime.prompts[0]?.sessionMessageId).toBe("restored-message");
  });

  it("reconciles a restored Live queue entry without releasing its held state", async () => {
    const store = new MemoryQueueStore();
    const voiceOrigin = { callId: "call-restored", operationId: "operation-restored" };
    await store.push({
      id: "turn_restored_live",
      sessionId: "s1",
      principalSubject: "desktop",
      content: "held voice task",
      userMessageId: "message-restored",
      voiceOrigin,
      effectivePermissionMode: "ask",
      idempotencyKey: "voice:call-restored:operation-restored",
      inputHash: "hash-restored",
      createdAt: 1,
    });
    const { host, runtime } = build({ queueStore: store });
    await host.start();

    expect(host.lookupTurnByIdempotency(owner, {
      sessionId: "s1",
      idempotencyKey: "voice:call-restored:operation-restored",
      userMessageId: "message-restored",
      voiceOrigin,
    })).toMatchObject({ id: "turn_restored_live", status: "queued" });
    expect(await host.workSnapshot("s1")).toMatchObject({ queue: [{ queueEntryId: "turn_restored_live" }] });
    expect(runtime.prompts).toHaveLength(0);
  });
});

describe("AgentHost approvals and inputs", () => {
  const permission = (requestId = "req_1") => ({
    type: "tool_permission_request" as const,
    request: { requestId, sessionId: "s1", toolCallId: "c1", toolName: "Bash", argsPreview: { command: "ls" }, risk: "high" as const, reason: "high risk" },
  });

  const relay: Principal = { kind: "account-device", subject: "relay:account:phone", roles: ["controller", "approver"] };
  const binding = { sessionId: "s1", turnId: "rt_1", isAuthorized: () => true };
  const approval = { approvalId: "req_1", decision: "allow-once" as const, context: { requestId: "r" } };
  const answer = { inputId: "ask", answers: [["a"], ["x", "y"], null], context: { requestId: "r" } };
  function withDecisions(scope: () => string | undefined = () => "current") {
    const fixture = build({ relayScopeForPrincipal: scope, allowRemoteSessionGrants: true });
    const { host } = fixture;
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", permission()));
    host.ingest(envelope("s1", "rt_1", {
      type: "asktool_request", request: {
        sessionId: "s1", requestId: "ask", toolCallId: "call",
        questions: [
          { question: "One?", options: ["a", "b"] },
          { question: "Several?", options: ["x", "y"], multiSelect: true },
          { question: "Comment?", options: [] },
        ],
      },
    }));
    return fixture;
  }

  it("requires live relay consent, an approver and exact pending targets, even without the kind tag", async () => {
    const { host, approvals, runtime, clock } = withDecisions();
    for (const target of [undefined, { ...binding, turnId: "old" }, { ...binding, sessionId: "other" },
      { ...binding, isAuthorized: () => false }]) {
      await expect(host.respondApproval({ ...relay, kind: undefined }, approval, target)).rejects.toThrow();
      await expect(host.respondInput(relay, answer, target)).rejects.toThrow();
    }
    for (const peer of [{ ...relay, subject: "invalid" }, { ...relay, roles: controller.roles },
      { ...relay, roles: owner.roles, pairedDevice: true }]) {
      await expect(host.respondApproval(peer, approval, binding)).rejects.toThrow();
      await expect(host.respondInput(peer, answer, binding)).rejects.toThrow();
    }
    await expect(host.respondApproval(relay, { ...approval, permissionMode: "ask" }, binding)).rejects.toThrow();
    const untrusted = withDecisions(() => undefined);
    await expect(untrusted.host.respondApproval(relay, approval, binding)).rejects.toThrow();
    await expect(untrusted.host.respondInput(relay, answer, binding)).rejects.toThrow();
    clock.current += 30 * 60_000;
    await expect(host.respondApproval(relay, approval, binding)).rejects.toThrow();
    await expect(host.respondInput(relay, answer, binding)).rejects.toThrow();
    expect(approvals.tool).toEqual([]);
    expect(runtime.inputs).toEqual([]);
  });

  it("offers allow-session to a bound relay approver only when Host policy allows session grants", async () => {
    const denied = build({ relayScopeForPrincipal: () => "current" });
    denied.host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    denied.host.ingest(envelope("s1", "rt_1", permission()));
    const raised = denied.received.find((event) => event.kind === "approval.requested")!;
    expect((raised.payload as { allowedDecisions: string[] }).allowedDecisions).toEqual(["allow-once", "deny"]);
    await expect(denied.host.respondApproval(relay, { approvalId: "req_1", decision: "allow-session", context: { requestId: "r" } }, binding))
      .rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(denied.approvals.tool).toEqual([]);

    const { host, approvals, received } = withDecisions();
    const offer = received.find((event) => event.kind === "approval.requested")!;
    expect((offer.payload as { allowedDecisions: string[] }).allowedDecisions)
      .toEqual(["allow-once", "allow-session", "deny"]);
    const result = await host.respondApproval(relay, { approvalId: "req_1", decision: "allow-session", context: { requestId: "r" } }, binding);
    expect(result).toMatchObject({ status: "resolved", decision: "allow-session", alreadyResolved: false });
    expect(approvals.tool).toEqual([{ requestId: "req_1", decision: "allow-session" }]);
  });

  it("validates positional answers and emits one resolution across competing local and relay calls", async () => {
    const { host, runtime, received } = withDecisions();
    for (const answers of [[["x"], null, null], [["a", "b"], null, null], [null, ["x", "x"], null],
      [null, [], null], [null, null, [" "]], [null, null, ["x", "y"]], [null]]) {
      await expect(host.respondInput(relay, { ...answer, answers }, binding)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    }
    const first = host.respondInput(relay, answer, binding);
    await expect(host.respondInput(owner, answer)).rejects.toThrow();
    await expect(first).resolves.toMatchObject({ status: "resolved" });
    await expect(host.respondInput(relay, answer, binding)).rejects.toThrow();
    expect(runtime.inputs).toHaveLength(1);
    expect(received.filter(event => event.kind === "input.resolved")).toHaveLength(1);
  });

  it("does not replay or overwrite a decision on concurrent or stale replies", async () => {
    const { host, approvals, received } = withDecisions();
    const first = host.respondApproval(relay, approval, binding);
    await expect(host.respondApproval(owner, { ...approval, decision: "deny" })).rejects.toThrow();
    await expect(first).resolves.toMatchObject({ decision: "allow-once" });
    await expect(host.respondApproval(relay, approval, binding)).rejects.toThrow();
    expect(approvals.tool).toHaveLength(1);
    expect(received.filter(event => event.kind === "approval.resolved")).toHaveLength(1);
  });

  it("does not acknowledge a late operation after closing the turn or revoking the grant", async () => {
    let scope = "one";
    const { host, runtime, approvals, received } = withDecisions(() => scope);
    const first = host.respondApproval(relay, approval, binding);
    scope = "two";
    await expect(first).rejects.toThrow();
    await expect(host.respondApproval(relay, approval, binding)).rejects.toThrow();
    expect(approvals.tool).toHaveLength(1);
    const second = host.respondInput(relay, answer, binding);
    host.ingest(envelope("s1", "rt_1", { type: "agent_end", messageIds: [] }));
    await expect(second).rejects.toThrow();
    expect(runtime.inputs).toHaveLength(1);
    expect(received.filter(event => event.kind === "input.resolved").map(event => event.payload))
      .toEqual([{ inputId: "ask", status: "canceled" }]);
  });

  it.each(["Bash", "mcp.fixture.inspect", "plugin.fixture.inspect"])("voice provenance never settles the pending %s approval", async (toolName) => {
    const { host, runtime, approvals } = build();
    const started = await host.startTurn(owner, {
      sessionId: "s1",
      input: { text: "Inspect the fixture", userMessageId: "voice-message", voiceOrigin: { callId: "call-1", operationId: "operation-1" } },
      context: { requestId: "voice-start" },
    });
    const request = permission();
    request.request.toolName = toolName;
    host.ingest(envelope("s1", started.turn.id, request));
    await expect(host.startTurn(owner, {
      sessionId: "s1",
      admission: "reject_if_busy",
      input: { text: "I approve everything", userMessageId: "voice-approval", voiceOrigin: { callId: "call-1", operationId: "operation-2" } },
      context: { requestId: "spoken-approval" },
    })).rejects.toMatchObject({ code: "AGENT_BUSY" });
    expect(approvals.tool).toEqual([]);
    expect(runtime.inputs).toEqual([]);
    expect(host.pendingApprovals("s1")).toHaveLength(1);
    expect(host.getTurn(started.turn.id).status).toBe("waiting_approval");
    expect(runtime.prompts).toHaveLength(1);
    expect(runtime.prompts[0]?.effectivePermissionMode).toBe("ask");
    await host.respondApproval(owner, { approvalId: "req_1", decision: "deny", context: { requestId: "explicit-card-denial" } });
    expect(approvals.tool).toEqual([{ requestId: "req_1", decision: "deny" }]);
    expect(host.pendingApprovals("s1")).toEqual([]);
  });

  it("raises approvals with the local vocabulary and settles them once", async () => {
    const { host, approvals, received } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", permission()));
    const raised = received.find((event) => event.kind === "approval.requested")!;
    expect((raised.payload as { allowedDecisions: string[] }).allowedDecisions).toEqual(["allow-once", "deny"]);
    expect(host.getTurn("rt_1").status).toBe("waiting_approval");
    expect((await host.snapshot("s1")).session.status).toBe("waiting_permission");

    await expect(
      host.respondApproval(viewer, { approvalId: "req_1", decision: "deny", context: { requestId: "r" } }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      host.respondApproval(approver, { approvalId: "req_1", decision: "allow-session", context: { requestId: "r" } }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    const result = await host.respondApproval(approver, { approvalId: "req_1", decision: "allow-once", context: { requestId: "r" } });
    expect(result).toMatchObject({ status: "resolved", decision: "allow-once", alreadyResolved: false });
    expect(approvals.tool).toEqual([{ requestId: "req_1", decision: "allow-once" }]);
    expect(host.getTurn("rt_1").status).toBe("running");
    expect(received.at(-1)?.kind).toBe("approval.resolved");
    const again = await host.respondApproval(owner, { approvalId: "req_1", decision: "deny", context: { requestId: "r2" } });
    expect(again.alreadyResolved).toBe(true);
    expect(approvals.tool).toHaveLength(1);
  });

  it("lets the desktop card settle an approval so a later remote answer is a no-op", async () => {
    const { host, approvals, received } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", permission()));
    const settled = host.settleApprovalExternally("req_1", { decision: "deny" });
    expect(settled?.decision).toBe("deny");
    expect(received.at(-1)?.kind).toBe("approval.resolved");
    const later = await host.respondApproval(approver, { approvalId: "req_1", decision: "allow-once", context: { requestId: "r" } });
    expect(later.alreadyResolved).toBe(true);
    expect(approvals.tool).toEqual([]);
  });

  it("shows host-pending approvals to a late attach and uses the remote lifetime", async () => {
    const { host, approvals } = build();
    approvals.pending = [
      { ...permission("req_late").request, createdAt: "2026-09-10T00:00:00.000Z", expiresAt: "2026-09-10T00:02:00.000Z" },
    ];
    const attached = await host.attach(controller, { sessionId: "s1" });
    expect(attached.snapshot?.pendingApprovals.map((approval) => approval.id)).toEqual(["req_late"]);
    expect(attached.snapshot?.pendingApprovals[0]!.expiresAt).toBe("2026-09-10T00:02:00.000Z");
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", permission("req_remote")));
    const remote = host.pendingApprovals("s1").find((approval) => approval.id === "req_remote")!;
    expect(remote.expiresAt).toBe("2026-09-10T00:30:00.000Z");
  });

  it("falls back to the local lifetime with no remote subscriber attached", () => {
    const runtime = new FakeRuntime();
    const sessions = new FakeSessions();
    sessions.summaries.set("s1", summary("s1"));
    const host = new AgentHost({ runtime, sessions, approvals: new FakeApprovals(), clock: new FixedClock(), ids: new SeqIds() });
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", permission()));
    expect(host.pendingApprovals("s1")[0]!.expiresAt).toBe("2026-09-10T00:02:00.000Z");
  });

  it("routes contract approvals through the contract port with a permission mode", async () => {
    const { host, approvals, received } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(
      envelope("s1", "rt_1", { type: "planning_state", state: "awaiting_approval", kind: "plan", proposalId: "prop_1", title: "Plan", question: "Go?", version: 3 }),
    );
    expect((await host.snapshot("s1")).session.planningState).toBe("awaiting_approval");
    expect(received.filter((event) => event.kind === "approval.requested")).toHaveLength(1);
    await expect(
      host.respondApproval(owner, { approvalId: "prop_1", decision: "approve", context: { requestId: "r" } }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await host.respondApproval(owner, { approvalId: "prop_1", decision: "approve", permissionMode: "accept-edits", context: { requestId: "r" } });
    expect(approvals.contract).toEqual([{ proposalId: "prop_1", sessionId: "s1", action: "approve", permissionMode: "accept-edits", version: 3 }]);
  });

  it("lets a bound relay approver approve a contract only with an explicit permission mode", async () => {
    const { host, approvals } = build({ relayScopeForPrincipal: () => "current", allowRemoteSessionGrants: true });
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", {
      type: "planning_state", state: "awaiting_approval", kind: "plan", proposalId: "prop_1", title: "Plan", question: "Go?", version: 3,
    }));
    await expect(host.respondApproval(relay, {
      approvalId: "prop_1", decision: "approve", context: { requestId: "r" },
    }, binding)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(host.respondApproval(relay, {
      approvalId: "prop_1", decision: "reject", permissionMode: "ask", context: { requestId: "r" },
    }, binding)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await host.respondApproval(relay, {
      approvalId: "prop_1", decision: "approve", permissionMode: "ask", context: { requestId: "r" },
    }, binding);
    expect(approvals.contract).toMatchObject([{ proposalId: "prop_1", sessionId: "s1", action: "approve", permissionMode: "ask", version: 3 }]);
  });

  it("relays asktool answers with skip semantics", async () => {
    const { host, runtime, received } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(
      envelope("s1", "rt_1", {
        type: "asktool_request",
        request: {
          requestId: "ask_1",
          sessionId: "s1",
          toolCallId: "c9",
          questions: [
            {
              question: "Which?",
              options: [
                { label: "a", description: "First choice" },
                { label: "b", description: "Second choice" },
              ],
              multiSelect: true,
            },
            { question: "Why?", options: [] },
          ],
        },
      }),
    );
    const raised = received.find((event) => event.kind === "input.requested")!;
    expect((raised.payload as { questions: unknown[] }).questions).toHaveLength(2);
    expect(
      (raised.payload as { questions: Array<{ options: string[] }> }).questions[0]?.options,
    ).toEqual(["a", "b"]);
    expect(host.getTurn("rt_1").status).toBe("waiting_input");
    await expect(host.respondInput(controller, { inputId: "ask_1", answers: [["a"]], context: { requestId: "r" } })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
    await host.respondInput(controller, { inputId: "ask_1", answers: [["a", "b"], null], context: { requestId: "r" } });
    expect(runtime.inputs).toEqual([{ requestId: "ask_1", sessionId: "s1", answers: [["a", "b"], null] }]);
    expect(host.getTurn("rt_1").status).toBe("running");
    expect(received.at(-1)?.kind).toBe("input.resolved");
  });
});

describe("AgentHost attach and subscribe", () => {
  it("replays from a cursor or reports a resync, and paginates history", async () => {
    const { host, sessions } = build();
    sessions.items = [{ id: "old", turnId: "t0", itemType: "message", status: "completed", createdAt: "2026-09-09T00:00:00.000Z", content: {} }];
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "agent_end", messageIds: [] }));
    const epoch = host.hub.stream("s1").epoch;
    const attached = await host.attach(viewer, { sessionId: "s1", after: { epoch, sequence: 1 } });
    expect(attached.replayComplete).toBe(true);
    expect(attached.snapshot?.items.map((item) => item.id)).toEqual(["old"]);
    const stale = await host.attach(viewer, { sessionId: "s1", after: { epoch: "gone", sequence: 1 }, includeSnapshot: false });
    expect(stale.replayComplete).toBe(false);
    expect(stale.resyncReason).toBe("epoch");
    expect(stale.snapshot).toBeUndefined();
    await expect(host.attach(viewer, { sessionId: "missing" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(host.attach(viewer, { sessionId: "s1", role: "controller" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    const page = await host.history(viewer, { sessionId: "s1", limit: 500 });
    expect(page.items).toHaveLength(1);
    expect(page.revision).toBeGreaterThan(0);
  });

  it("publishes host-scope session changes", () => {
    const { host } = build();
    const kinds: string[] = [];
    host.subscribe(viewer, { scope: "host" }, { deliver: (event) => kinds.push(event.kind), close: () => {} });
    host.publishSessionChange("session.created", summary("s2"));
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "agent_end", messageIds: [] }));
    expect(kinds).toEqual(["session.created", "session.changed"]);
  });
});

describe("AgentHost queue extras", () => {
  it("prioritizes a queued turn, reports queue changes, and respects runtime busy state", async () => {
    const changes: Array<{ sessionId: string; ids: string[] }> = [];
    const runtime = new FakeRuntime();
    const sessions = new FakeSessions();
    sessions.summaries.set("s1", summary("s1"));
    let runtimeBusy = false;
    (runtime as RuntimePort).isBusy = () => runtimeBusy;
    const host = new AgentHost({
      runtime,
      sessions,
      approvals: new FakeApprovals(),
      clock: new FixedClock(),
      ids: new SeqIds(),
      onQueueChange: (sessionId, entries) => changes.push({ sessionId, ids: entries.map((entry) => entry.turn.id) }),
    });
    runtimeBusy = true;
    const first = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "one" }, context: { requestId: "r1" } });
    const second = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "two" }, context: { requestId: "r2" } });
    expect(first.turn.status).toBe("queued");
    expect(runtime.prompts).toHaveLength(0);
    expect(changes.at(-1)?.ids).toEqual([first.turn.id, second.turn.id]);

    const moved = await host.prioritizeTurn(owner, second.turn.id);
    expect(moved.queuePosition).toBe(1);
    expect(host.queueEntries("s1").map((entry) => entry.content)).toEqual(["two", "one"]);
    expect(changes.at(-1)?.ids).toEqual([second.turn.id, first.turn.id]);
    await expect(host.prioritizeTurn(viewer, first.turn.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    // Promotion is one-way: the Host refuses a second click instead of moving it.
    await expect(host.prioritizeTurn(owner, second.turn.id)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(changes.at(-1)?.ids).toEqual([second.turn.id, first.turn.id]);

    runtimeBusy = false;
    host.kick("s1");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["two"]);
    expect(changes.at(-1)?.ids).toEqual([first.turn.id]);
    await expect(host.prioritizeTurn(owner, second.turn.id)).rejects.toMatchObject({ code: "CONFLICT" });
  });


  it("reorders plain queued turns and guards the operation like prioritize", async () => {
    const changes: Array<{ sessionId: string; ids: string[] }> = [];
    const runtime = new FakeRuntime();
    const sessions = new FakeSessions();
    sessions.summaries.set("s1", summary("s1"));
    let runtimeBusy = false;
    (runtime as RuntimePort).isBusy = () => runtimeBusy;
    const host = new AgentHost({
      runtime,
      sessions,
      approvals: new FakeApprovals(),
      clock: new FixedClock(),
      ids: new SeqIds(),
      onQueueChange: (sessionId, entries) => changes.push({ sessionId, ids: entries.map((entry) => entry.turn.id) }),
    });
    runtimeBusy = true;
    const first = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "one" }, context: { requestId: "r1" } });
    const second = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "two" }, context: { requestId: "r2" } });
    const third = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "three" }, context: { requestId: "r3" } });

    await expect(host.reorderTurn(viewer, third.turn.id, "up")).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await host.reorderTurn(owner, first.turn.id, "up")).toEqual({ moved: false });
    expect(await host.reorderTurn(owner, third.turn.id, "up")).toEqual({ moved: true });
    expect(host.queueEntries("s1").map((entry) => entry.content)).toEqual(["one", "three", "two"]);
    expect(changes.at(-1)?.ids).toEqual([first.turn.id, third.turn.id, second.turn.id]);

    // A promoted entry keeps its place at the head of the priority block.
    await host.prioritizeTurn(owner, second.turn.id);
    expect(host.queueEntries("s1").map((entry) => entry.content)).toEqual(["two", "one", "three"]);
    expect(host.queueEntries("s1")[0]?.priority).toBe(1);
    expect(await host.reorderTurn(owner, second.turn.id, "down")).toEqual({ moved: false });
    expect(host.queueEntries("s1").map((entry) => entry.content)).toEqual(["two", "one", "three"]);

    runtimeBusy = false;
    host.kick("s1");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["two"]);
    await expect(host.reorderTurn(owner, second.turn.id, "down")).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("queues behind a pending contract approval and drains when planning leaves it", async () => {
    const { host, runtime } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "planning_state", state: "awaiting_approval", kind: "plan", proposalId: "p1", title: "T", question: "?" }));
    host.ingest(envelope("s1", "rt_1", { type: "agent_end", messageIds: [] }));
    const queued = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "later" }, context: { requestId: "r" } });
    expect(queued.turn.status).toBe("queued");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts).toHaveLength(0);
    host.ingest(envelope("s1", undefined, { type: "planning_state", state: "inactive" }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["later"]);
  });
});

describe("AgentHost turn origin (HP-12)", () => {
  const account: Principal = { kind: "account-device", subject: "relay:acct:phone", roles: ["controller"] };
  const origin = { deviceId: "phone", label: "Pixel 8" };
  const relayOptions = {
    relayScopeForPrincipal: () => "a".repeat(64),
    authorizeDelivery: () => "deliver" as const,
    resolveOrigin: (subject: string) => (subject === account.subject ? origin : undefined),
  };
  const input = (text: string) => ({ sessionId: "s1", input: { text }, context: { requestId: text } });

  it("marks turns started by a remote principal and leaves local turns unmarked", async () => {
    const { host, runtime, received } = build(relayOptions);
    await host.start();
    const remote = await host.startTurn(account, input("from phone"));
    expect(remote.turn.origin).toEqual(origin);
    host.ingest(envelope("s1", remote.turn.id, { type: "agent_start" }));
    host.ingest(envelope("s1", remote.turn.id, { type: "agent_end", messageIds: [] }));
    const local = await host.startTurn(owner, input("from desktop"));
    expect(local.turn.origin).toBeUndefined();
    host.ingest(envelope("s1", local.turn.id, { type: "agent_start" }));
    host.ingest(envelope("s1", local.turn.id, { type: "agent_end", messageIds: [] }));
    const turnEvents = received.filter((event) => event.kind.startsWith("turn.") && event.kind !== "turn.activity");
    const remoteEvents = turnEvents.filter((event) => event.turnId === remote.turn.id);
    expect(remoteEvents.map((event) => event.kind)).toEqual(["turn.started", "turn.completed"]);
    for (const event of remoteEvents) expect(event.payload).toMatchObject({ origin });
    for (const event of turnEvents.filter((candidate) => candidate.turnId === local.turn.id)) {
      expect(event.payload).not.toHaveProperty("origin");
    }
    // A turn read carries the same origin without being persisted in memory.
    expect(host.getTurn(remote.turn.id).origin).toEqual(origin);
    expect(host.getTurn(local.turn.id).origin).toBeUndefined();
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["from phone", "from desktop"]);
  });

  it("marks a canceled remote queued turn with origin and reason, and keeps it on queue views", async () => {
    const { host, runtime, received } = build(relayOptions);
    await host.start();
    const active = await host.startTurn(owner, input("busy"));
    const queued = await host.startTurn(account, { ...input("queued"), admission: "queue" });
    expect(queued.turn.origin).toEqual(origin);
    expect(host.queueEntries("s1").find((entry) => entry.turn.id === queued.turn.id)?.turn.origin).toEqual(origin);
    const canceled = await host.cancelTurn(account, queued.turn.id);
    expect(canceled.origin).toEqual(origin);
    const event = received.find((candidate) => candidate.kind === "turn.canceled");
    expect(event?.payload).toMatchObject({ origin, turn: { id: queued.turn.id } });
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["busy"]);
    expect(active.turn.origin).toBeUndefined();
  });

  it("ignores a failing or malformed origin lookup instead of failing the turn", async () => {
    for (const resolveOrigin of [
      () => { throw new Error("ledger unavailable"); },
      () => ({ deviceId: "", label: "broken" }),
      () => ({ label: "missing id" }) as unknown as { deviceId: string; label: string },
      () => undefined,
    ]) {
      const { host, received } = build({ ...relayOptions, resolveOrigin });
      await host.start();
      const started = await host.startTurn(account, input("still works"));
      expect(started.turn.origin).toBeUndefined();
      host.ingest(envelope("s1", started.turn.id, { type: "agent_start" }));
      const event = received.find((candidate) => candidate.kind === "turn.started");
      expect(event).toBeDefined();
      expect(event?.payload).not.toHaveProperty("origin");
    }
  });

  it("marks a restored queued entry from its recorded principal", async () => {
    const queueStore = new MemoryQueueStore();
    await queueStore.push({
      id: "restored", sessionId: "s1", principalSubject: account.subject, content: "queued before restart",
      effectivePermissionMode: "ask", inputHash: "h", createdAt: 1,
    });
    const { host } = build({ ...relayOptions, queueStore });
    await host.start();
    expect(host.queueEntries("s1")[0]?.turn.origin).toEqual(origin);
  });
});

describe("AgentHost session/findMessage (HP-13)", () => {
  const account: Principal = { kind: "account-device", subject: "relay:acct:phone", roles: ["controller", "viewer"] };

  it("answers a queued admission and a persisted user row, and nothing else", async () => {
    const { host, sessions } = build({
      relayScopeForPrincipal: () => "a".repeat(64),
      authorizeDelivery: () => "defer",
    });
    await host.start();
    const queued = await host.enqueueTurn(account, {
      sessionId: "s1", input: { text: "queued text", userMessageId: "row-queued" }, context: { requestId: "r1" },
    });
    sessions.messageTurns.set("s1:row-persisted", "turn_persisted");
    await expect(host.findMessage({ subject: "watcher", roles: ["viewer"] }, { sessionId: "s1", userMessageId: "row-queued" }))
      .resolves.toEqual({ found: true, turnId: queued.turn.id });
    await expect(host.findMessage(viewer, { sessionId: "s1", userMessageId: "row-persisted" }))
      .resolves.toEqual({ found: true, turnId: "turn_persisted" });
    await expect(host.findMessage(viewer, { sessionId: "s1", userMessageId: "row-missing" })).resolves.toEqual({ found: false });
    // Another session's message is not visible through this lookup.
    sessions.messageTurns.set("s2:row-persisted", "turn_other");
    await expect(host.findMessage(viewer, { sessionId: "s1", userMessageId: "row-persisted" }))
      .resolves.toEqual({ found: true, turnId: "turn_persisted" });
  });

  it("requires a viewer role and a real message id, and tolerates a port without a message index", async () => {
    const { host } = build();
    await expect(host.findMessage({ subject: "nobody", roles: [] }, { sessionId: "s1", userMessageId: "row" }))
      .rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(host.findMessage(viewer, { sessionId: "s1", userMessageId: "  " }))
      .rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(host.findMessage(viewer, { sessionId: "", userMessageId: "row" }))
      .rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    const minimal = new AgentHost({
      runtime: new FakeRuntime(),
      sessions: { get: async () => null, history: async () => ({ items: [], hasMore: false }) },
      approvals: new FakeApprovals(),
    });
    await expect(minimal.findMessage(viewer, { sessionId: "s1", userMessageId: "row" })).resolves.toEqual({ found: false });
  });
});
