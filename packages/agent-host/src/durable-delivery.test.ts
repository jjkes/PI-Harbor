import { describe, expect, it, vi } from "vitest";
import { AgentHost, type AgentHostOptions } from "./agent-host.js";
import type { Principal, QueuedTurnRecord, QueueStore, TurnStartRequest, TurnSteerRequest } from "./ports.js";

const owner: Principal = { subject: "local", roles: ["owner"], pairedDevice: true };
const relay: Principal = { kind: "account-device", subject: "relay:acct:phone", roles: ["controller"] };
const input = (text: string) => ({ sessionId: "s", input: { text }, context: { requestId: text }, idempotencyKey: `key-${text}` });
const busy = Object.assign(new Error("occupied"), { code: "AGENT_BUSY" });

// Copy at the storage boundary: the live mirror must never mutate persisted rows by reference.
function durableStore() {
  const rows: QueuedTurnRecord[] = [];
  let counter = 0;
  const store = {
    async listAll() { return structuredClone(rows); },
    async push(record: QueuedTurnRecord) { rows.push(structuredClone(record)); },
    async remove(id: string) {
      const index = rows.findIndex(row => row.id === id && !row.deliveryToken);
      if (index === -1) return false;
      rows.splice(index, 1);
      return true;
    },
    async prioritize(id: string) {
      const row = rows.find(entry => entry.id === id)!;
      row.priority = 1;
    },
    async claim(sessionId: string, id: string) {
      const head = rows[0];
      if (!head || head.id !== id || head.sessionId !== sessionId || head.deliveryToken) return null;
      head.deliveryToken = `private-token-${++counter}`;
      return head.deliveryToken;
    },
    async settle(id: string, token: string, outcome: "complete" | "release") {
      const head = rows[0];
      if (!head || head.id !== id || token !== head.deliveryToken) return false;
      if (outcome === "complete") rows.shift();
      else delete head.deliveryToken;
      return true;
    },
  } satisfies QueueStore;
  return store;
}

async function createHost(store: QueueStore, options: Pick<AgentHostOptions, "relayScopeForPrincipal" | "authorizeDelivery" | "onQueueChange"> = {}) {
  const prompt = vi.fn(async (_request: TurnStartRequest) => ({ turnId: "active" }));
  const steer = vi.fn(async (_request: TurnSteerRequest) => ({ accepted: true }));
  const abort = vi.fn(async () => {});
  const stop = vi.fn(async (_sessionId: string) => ({ requested: true }));
  const host = new AgentHost({
    queueStore: store,
    ...options,
    runtime: { prompt, steer, abort, stop, async respondInput() {} },
    sessions: {
      async get(id) { return { id, title: id, mode: "agent", permissionMode: "ask", createdAt: "", updatedAt: "" }; },
      async history() { return { items: [], hasMore: false }; },
    },
    approvals: { async listPendingTools() { return []; }, async resolveTool() {}, async resolveContract() {} },
  });
  await host.start();
  return { host, prompt, steer, abort, stop };
}

describe("durable queue delivery", () => {
  it.each(["lost acknowledgement", "failed completion", "failed release"])("quarantines a prompt on %s without replay or fake cancellation", async (failure) => {
    const store = durableStore();
    const { host, prompt } = await createHost(store);
    let during: QueuedTurnRecord[] = [];
    prompt.mockImplementationOnce(async () => {
      during = await store.listAll();
      if (failure === "lost acknowledgement") throw new Error("private transport details");
      if (failure === "failed release") throw busy;
      return { turnId: "active" };
    });
    if (failure !== "lost acknowledgement") vi.spyOn(store, "settle").mockResolvedValueOnce(false);
    const { turn } = await host.enqueueTurn(owner, input("first"));
    expect(during).toMatchObject([{ id: turn.id, deliveryToken: "private-token-1" }]);
    expect(await store.listAll()).toEqual(during);
    expect(host.queue.size("s")).toBe(1);
    expect(JSON.stringify(await host.snapshot("s"))).not.toMatch(/private-token|private transport/);
    host.kick("s");
    expect(await host.cancelQueuedByPrincipal(owner.subject, "consent_withdrawn")).toBe(0);
    expect(prompt).toHaveBeenCalledOnce();
    host.dispose();

    const restored = await createHost(store);
    expect((await restored.host.enqueueTurn(owner, input("first"))).turn.id).toBe(turn.id);
    await expect(restored.host.enqueueTurn(owner, { ...input("first"), input: { text: "changed" } })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    const tail = await restored.host.enqueueTurn(owner, input("second"));
    expect(await restored.host.resumeQueue(owner, "s")).toEqual({ released: true, queued: 2 });
    restored.host.kick("s");
    await expect(restored.host.cancelTurn(owner, turn.id)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(restored.host.prioritizeTurn(owner, turn.id)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(restored.host.prioritizeTurn(owner, tail.turn.id)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await restored.host.reorderTurn(owner, tail.turn.id, "up")).toEqual({ moved: false });
    expect(await restored.host.cancelQueuedByPrincipal(owner.subject, "consent_withdrawn")).toBe(1);
    expect(await store.listAll()).toEqual(during);
    expect(restored.prompt).not.toHaveBeenCalled();
    expect(restored.steer).not.toHaveBeenCalled();
  });

  it("does not send without a claim and never falls back to remove or front insertion", async () => {
    const store = durableStore();
    const remove = vi.spyOn(store, "remove");
    const { host, prompt } = await createHost(store);
    vi.spyOn(store, "claim").mockResolvedValueOnce(null);
    await host.enqueueTurn(owner, input("first"));
    const [record] = await store.listAll();
    expect(prompt).not.toHaveBeenCalled();
    expect(record?.content).toBe("first");
    await expect(host.queue.requeueFront(record!)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(remove).not.toHaveBeenCalled();
  });

  it("releases only a definite busy reply and requires a fresh claim to complete", async () => {
    const store = durableStore();
    const { host, prompt } = await createHost(store);
    const settle = vi.spyOn(store, "settle");
    prompt.mockRejectedValueOnce(busy);
    const { turn } = await host.enqueueTurn(owner, input("first"));
    expect(settle).toHaveBeenCalledWith(turn.id, "private-token-1", "release");
    expect((await store.listAll())[0]?.deliveryToken).toBeUndefined();
    host.kick("s");
    await host.cancelQueuedByPrincipal("unrelated", "consent_withdrawn");
    expect(settle).toHaveBeenCalledWith(turn.id, "private-token-2", "complete");
    expect(prompt).toHaveBeenCalledTimes(2);
    expect(await store.listAll()).toEqual([]);
    host.dispose();
  });

  it.each(["lost acknowledgement", "failed completion"])("keeps promoted steering isolated after %s and restart", async (failure) => {
    const store = durableStore();
    const { host, steer } = await createHost(store);
    await host.startTurn(owner, input("running"));
    const { turn } = await host.enqueueTurn(owner, input("promoted"));
    let during: QueuedTurnRecord[] = [];
    steer.mockImplementationOnce(async () => {
      during = await store.listAll();
      if (failure === "lost acknowledgement") throw new Error("transport");
      return { accepted: true };
    });
    if (failure === "failed completion") vi.spyOn(store, "settle").mockRejectedValueOnce(new Error("offline"));
    await host.prioritizeTurn(owner, turn.id);
    expect(during).toMatchObject([{ id: turn.id, priority: 1, deliveryToken: "private-token-1" }]);
    host.endTurn("s", "active", "completed");
    expect(await host.cancelQueuedByPrincipal(owner.subject, "consent_withdrawn")).toBe(0);
    expect(await store.listAll()).toEqual(during);
    const restarted = await createHost(store);
    await restarted.host.attach(owner, { sessionId: "s" });
    restarted.host.kick("s");
    expect(await restarted.host.cancelQueuedByPrincipal(owner.subject, "device_removed")).toBe(0);
    expect(restarted.prompt).not.toHaveBeenCalled();
    expect(await store.listAll()).toEqual(during);
  });

  it("releases a refused steer before the next bounded attempt", async ({ onTestFinished }) => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const store = durableStore();
    const { host, steer } = await createHost(store);
    await host.startTurn(owner, input("running"));
    const { turn } = await host.enqueueTurn(owner, input("promoted"));
    steer.mockResolvedValueOnce({ accepted: false });
    const settle = vi.spyOn(store, "settle");
    const delivery = host.prioritizeTurn(owner, turn.id);
    await vi.advanceTimersByTimeAsync(0);
    expect(settle).toHaveBeenCalledWith(turn.id, "private-token-1", "release");
    expect((await store.listAll())[0]?.deliveryToken).toBeUndefined();
    await vi.advanceTimersByTimeAsync(150);
    await delivery;
    expect(settle).toHaveBeenCalledWith(turn.id, "private-token-2", "complete");
    expect(await store.listAll()).toEqual([]);
  });

  it.each(["prompt", "steer"])("rechecks trust after claiming before %s", async path => {
    let trusted = true;
    const store = durableStore();
    const { host, prompt, steer } = await createHost(store, { authorizeDelivery: () => trusted ? "deliver" : "defer" });
    const claim = store.claim.bind(store);
    vi.spyOn(store, "claim").mockImplementation(async (session, id) => {
      const token = await claim(session, id);
      trusted = false;
      return token;
    });
    if (path === "steer") await host.startTurn(owner, input("running"));
    const { turn } = await host.enqueueTurn(owner, input("first"));
    if (path === "steer") await host.prioritizeTurn(owner, turn.id);
    expect(store.claim).toHaveBeenCalledOnce();
    expect(await store.listAll()).toMatchObject([{ id: turn.id }]);
    expect((await store.listAll())[0]?.deliveryToken).toBeUndefined();
    expect(prompt).toHaveBeenCalledTimes(path === "steer" ? 1 : 0);
    expect(steer).not.toHaveBeenCalled();
  });

  it("binds only a private local scope and fences withdrawal and delivery across account epochs", async () => {
    const store = durableStore();
    let scope = "private-scope";
    const options = { relayScopeForPrincipal: () => scope, authorizeDelivery: () => "deliver" as const };
    const { host } = await createHost(store, options);
    await host.startTurn(owner, input("running"));
    const forged = { ...input("queued"), relayScope: "forged", deliveryToken: "forged" };
    const { turn } = await host.enqueueTurn(relay, forged);
    const [row] = await store.listAll();
    expect(row?.relayScope).toBe(scope);
    expect(row?.deliveryToken).toBeUndefined();
    expect(JSON.stringify([await host.snapshot("s"), host.queueEntries("s")])).not.toMatch(/private-scope|relay:acct|forged/);
    scope = "new-scope";
    const restored = await createHost(store, options);
    await restored.host.resumeQueue(owner, "s");
    expect(await restored.host.cancelQueuedByPrincipal(relay.subject, "consent_withdrawn", scope)).toBe(0);
    expect(restored.prompt).not.toHaveBeenCalled();
    expect(await store.listAll()).toMatchObject([{ id: turn.id }]);
    expect(await restored.host.cancelQueuedByPrincipal(relay.subject, "host_sharing_disabled", "private-scope")).toBe(1);
    expect(await store.listAll()).toEqual([]);
  });

  it("never invents missing relay provenance and rejects relay admission without local authorization", async () => {
    const store = durableStore();
    await store.push({ id: "old", sessionId: "s", content: "legacy", principalSubject: relay.subject,
      effectivePermissionMode: "ask", inputHash: "old", createdAt: 0 });
    const { host, prompt } = await createHost(store, { authorizeDelivery: () => "deliver" });
    await host.resumeQueue(owner, "s");
    await expect(host.enqueueTurn(relay, input("forged"))).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await host.cancelQueuedByPrincipal(relay.subject, "consent_withdrawn", "new-scope")).toBe(0);
    expect(prompt).not.toHaveBeenCalled();
    expect(await store.listAll()).toMatchObject([{ id: "old" }]);
  });

  it("does not acknowledge a withdrawal while same-scope delivery is unresolved", async () => {
    const store = durableStore();
    const { host, prompt } = await createHost(store, {
      relayScopeForPrincipal: () => "current", authorizeDelivery: () => "deliver",
    });
    prompt.mockRejectedValueOnce(new Error("unknown delivery"));
    const first = await host.enqueueTurn(relay, input("first"));
    const later = await host.enqueueTurn(relay, input("later"));
    expect(await host.cancelQueuedByPrincipal(relay.subject, "consent_withdrawn", "another")).toBe(0);
    await expect(host.cancelQueuedByPrincipal(relay.subject, "consent_withdrawn", "current")).rejects.toMatchObject({ code: "CONFLICT" });
    expect(host.getTurn(later.turn.id).status).toBe("canceled");
    expect(await store.listAll()).toMatchObject([{ id: first.turn.id, deliveryToken: "private-token-1" }]);
    expect(prompt).toHaveBeenCalledOnce();
  });

  it("retains an idempotency key after completing a restored admission", async () => {
    const store = durableStore();
    const original = await createHost(store, { authorizeDelivery: () => "defer" });
    const { turn } = await original.host.enqueueTurn(owner, input("first"));
    original.host.dispose();
    const { host, prompt } = await createHost(store);
    await host.resumeQueue(owner, "s");
    await host.cancelQueuedByPrincipal("unrelated", "consent_withdrawn");
    expect(await store.listAll()).toEqual([]);
    const duplicate = await host.enqueueTurn(owner, input("first"));
    expect(duplicate.turn).toMatchObject({ id: turn.id, status: "running" });
    expect(await store.listAll()).toEqual([]);
    expect(prompt).toHaveBeenCalledOnce();
  });
});

const desktop: Principal = { subject: "desktop", roles: ["owner"], pairedDevice: true };

describe("desktop queue review", () => {
  it.each(["prompt", "steer"])("hides an in-flight %s and only refreshes review after uncertainty", async path => {
    const store = durableStore();
    const changes: Array<string | undefined> = [];
    const { host, prompt, steer } = await createHost(store, {
      onQueueChange: (sessionId, entries) => {
        if (entries[0]) changes.push(host.queueReview(sessionId, entries[0].turn.id));
      },
    });
    let review: string | undefined = "not checked";
    let attempted: Promise<void> | undefined;
    const loseAck = async () => {
      const [row] = await store.listAll();
      review = host.queueReview("s", row!.id);
      attempted = expect(host.dismissReviewedTurn(desktop, "s", row!.id, "unresolved")).rejects.toMatchObject({ code: "CONFLICT" });
      throw new Error("unknown receipt");
    };
    if (path === "steer") {
      await host.startTurn(owner, input("active"));
      steer.mockImplementationOnce(loseAck);
    } else prompt.mockImplementationOnce(loseAck);
    const { turn } = await host.enqueueTurn(owner, input("first"));
    if (path === "steer") await host.prioritizeTurn(owner, turn.id);
    await attempted;
    expect(review).toBeUndefined();
    expect(changes.at(-1)).toBe("unresolved");
    expect(host.queueReview("other", turn.id)).toBeUndefined();
    const next = await host.enqueueTurn(owner, input("next"));
    expect(host.queueReview("s", next.turn.id)).toBeUndefined();
    await expect(host.dismissReviewedTurn(desktop, "s", next.turn.id, "unresolved")).rejects.toMatchObject({ code: "CONFLICT" });
    await host.dismissReviewedTurn(desktop, "s", turn.id, "unresolved");
    const duplicate = await host.enqueueTurn(owner, input("first"));
    expect(duplicate.turn).toMatchObject({ id: turn.id, status: "failed" });
    expect(host.queueReview("s", turn.id)).toBeUndefined();
    expect(prompt.mock.calls.map(([request]) => request.content)).toEqual(path === "steer" ? ["active"] : ["first", "next"]);
    expect(steer).toHaveBeenCalledTimes(path === "steer" ? 1 : 0);
  });

  it("checks desktop identity, session and kind and retries only the original claim without releasing a hold", async () => {
    const store = durableStore();
    const original = await createHost(store);
    original.prompt.mockRejectedValueOnce(new Error("lost"));
    const { turn } = await original.host.enqueueTurn(owner, input("first"));
    original.host.dispose();
    const { host, prompt } = await createHost(store);
    await host.enqueueTurn(owner, input("next"));
    const settle = vi.spyOn(store, "settle");
    for (const principal of [owner, relay, { ...desktop, connectionId: "remote" }, { ...desktop, kind: "account-device" as const }]) {
      await expect(host.dismissReviewedTurn(principal, "s", turn.id, "unresolved")).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    await expect(host.dismissReviewedTurn(desktop, "other", turn.id, "unresolved")).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(host.dismissReviewedTurn(desktop, "s", turn.id, "legacy")).rejects.toMatchObject({ code: "CONFLICT" });
    expect(settle).not.toHaveBeenCalled();
    const dismiss = () => host.dismissReviewedTurn(desktop, "s", turn.id, "unresolved");
    settle.mockRejectedValueOnce(new Error("private-token-1")).mockResolvedValueOnce(false);
    await expect(dismiss()).rejects.toMatchObject({ retriable: true, message: expect.not.stringContaining("private-token") });
    await expect(dismiss()).rejects.toMatchObject({ code: "CONFLICT" });
    expect(host.queueReview("s", turn.id)).toBe("unresolved");
    expect(host.getTurn(turn.id).status).toBe("queued");
    expect((await Promise.allSettled([dismiss(), dismiss()])).map(result => result.status)).toEqual(["fulfilled", "rejected"]);
    expect(settle).toHaveBeenCalledTimes(3);
    expect(settle).toHaveBeenLastCalledWith(turn.id, "private-token-1", "complete");
    expect((await host.enqueueTurn(owner, input("first"))).turn.id).toBe(turn.id);
    expect(host.queue.isHeld("s")).toBe(true);
    expect((await store.listAll()).map(row => row.content)).toEqual(["next"]);
    expect(prompt).not.toHaveBeenCalled();
  });

  it.each(["running", "completed"])("preserves the confirmed %s turn after failed storage completion", async status => {
    const store = durableStore();
    const { host } = await createHost(store);
    vi.spyOn(store, "settle").mockResolvedValueOnce(false);
    const { turn } = await host.enqueueTurn(owner, input("first"));
    if (status === "completed") host.endTurn("s", "active", "completed");
    const before = host.getTurn(turn.id);
    expect(before.status).toBe(status);
    await host.dismissReviewedTurn(desktop, "s", turn.id, "unresolved");
    expect(host.getTurn(turn.id)).toEqual(before);
    expect(await store.listAll()).toEqual([]);
  });

  it("removes only an unbound old relay row via ordinary deletion", async () => {
    const store = durableStore();
    const row = { id: "old", sessionId: "s", content: "old", principalSubject: relay.subject,
      effectivePermissionMode: "ask", inputHash: "old", createdAt: 0 } as const;
    await store.push(row);
    await store.push({ ...row, id: "bound", relayScope: "other" });
    const { host, prompt } = await createHost(store);
    expect(host.queueReview("s", "old")).toBe("legacy");
    expect(host.queueReview("s", "bound")).toBeUndefined();
    const remove = vi.spyOn(store, "remove").mockResolvedValueOnce(false);
    await expect(host.dismissReviewedTurn(desktop, "s", "old", "legacy")).rejects.toMatchObject({ code: "CONFLICT" });
    expect(host.queueReview("s", "old")).toBe("legacy");
    await host.dismissReviewedTurn(desktop, "s", "old", "legacy");
    expect(remove).toHaveBeenCalledWith("old");
    expect(host.getTurn("old").status).toBe("canceled");
    expect(prompt).not.toHaveBeenCalled();
  });

  it("rechecks relay authority on resume and limits stop to the exact active turn", async () => {
    const store = durableStore();
    let scope: string | undefined = "scope";
    const { host, stop } = await createHost(store, { relayScopeForPrincipal: () => scope });
    const { turn } = await host.startTurn(owner, input("active"));
    const queued = await host.enqueueTurn(owner, input("next"));
    await expect(host.stopTurn(relay, queued.turn.id)).rejects.toMatchObject({ code: "CONFLICT" });
    const resume = host.resumeQueue(relay, "s");
    scope = "new";
    await expect(resume).rejects.toMatchObject({ code: "FORBIDDEN" });
    scope = undefined;
    await expect(host.stopTurn(relay, turn.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(host.resumeQueue(relay, "s")).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(stop).not.toHaveBeenCalled();
    scope = "scope";
    await host.stopTurn(relay, turn.id);
    expect(stop).toHaveBeenCalledWith("s", turn.id);
    host.endTurn("s", turn.id, "completed");
    await expect(host.stopTurn(relay, turn.id)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(stop).toHaveBeenCalledOnce();
  });
});
