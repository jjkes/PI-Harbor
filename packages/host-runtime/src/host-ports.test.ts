import { describe, expect, it } from "vitest";

import { createHostQueueStore, createHostSessionPort, fromHostQueueEntry, toSessionSummary } from "./host-ports.js";

describe("host ports", () => {
  it("maps a host session record to the Agent Host summary without leaking the absolute path", () => {
    const summary = toSessionSummary({
      id: "s1",
      title: "Fix build",
      projectId: "proj",
      projectPath: "/home/user/work/pi",
      mode: "plan",
      permissionMode: "accept-edits",
      planningState: "awaiting_approval",
      createdAt: "2026-09-18T00:00:00.000Z",
    });
    expect(summary).toEqual({
      id: "s1",
      title: "Fix build",
      projectId: "proj",
      workspaceIdentity: expect.stringMatching(/^[a-f0-9]{64}$/u),
      workspaceLabel: "pi",
      mode: "plan",
      permissionMode: "accept-edits",
      planningState: "awaiting_approval",
      createdAt: "2026-09-18T00:00:00.000Z",
      updatedAt: "2026-09-18T00:00:00.000Z",
    });
    expect(JSON.stringify(summary)).not.toContain("/home/user/work/pi");
    expect(toSessionSummary({ id: "x", mode: "weird", permissionMode: "yolo", planningState: "?" })).toMatchObject({
      mode: "agent",
      permissionMode: "ask",
      planningState: "inactive",
    });
  });

  it("pages history backwards from an item id", async () => {
    const messages = ["m1", "m2", "m3", "m4"].map((id) => ({
      id,
      role: "assistant" as const,
      content: id,
      createdAt: "2026-09-18T00:00:00.000Z",
      status: "complete" as const,
    }));
    const port = createHostSessionPort(() => ({
      async call<T>() {
        return { session: { id: "s1", messages } } as T;
      },
    }));
    const page = await port.history("s1", { limit: 2, beforeItemId: "m4" });
    expect(page.items.map((item) => item.id)).toEqual(["m2", "m3"]);
    expect(page.hasMore).toBe(true);
    const tail = await port.history("s1", { limit: 10 });
    expect(tail.items.map((item) => item.id)).toEqual(["m1", "m2", "m3", "m4"]);
    expect(tail.hasMore).toBe(false);
    expect(await createHostSessionPort(() => null).get("s1")).toBeNull();
  });

  it("round-trips queue records through the host-core RPC shape", async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const store = createHostQueueStore(() => ({
      async call<T>(method: string, params: Record<string, unknown> = {}) {
        calls.push({ method, params });
        if (method === "session.queueList") {
          return {
            entries: [
              {
                id: "q1",
                sessionId: "s1",
                principal: "phone",
                inputHash: "h",
                content: "later",
                permissionMode: "auto",
                position: 1,
                priority: 2,
                createdAt: "2026-09-18T00:00:00.000Z",
              },
            ],
          } as T;
        }
        if (method === "session.queuePush") {
          return { entry: { ...params, position: 1, createdAt: "2026-09-18T00:00:00.000Z" } } as T;
        }
        if (method === "session.queueRemove") return { removed: true } as T;
        if (method === "session.queueReorder") return { moved: false } as T;
        return {} as T;
      },
    }));
    const [record] = await store.listAll();
    expect(record).toMatchObject({ id: "q1", principalSubject: "phone", effectivePermissionMode: "auto", priority: 2 });
    expect(record?.createdAt).toBe(Date.parse("2026-09-18T00:00:00.000Z"));
    await store.push({ ...record!, attachments: [{ path: "/x", name: "x", kind: "file" }] });
    expect(calls.at(-1)?.params).toMatchObject({ id: "q1", principal: "phone", permissionMode: "auto" });
    expect(await store.remove("q1")).toBe(true);
    expect(await store.reorder!("q1", "up")).toBe(false);
    expect(fromHostQueueEntry({ id: "q", sessionId: "s", principal: "p", inputHash: "h", content: "c", permissionMode: "nope", position: 1, createdAt: "bad" })).toMatchObject({
      effectivePermissionMode: "ask",
      createdAt: 0,
    });
  });

  it("sends scope but never supplies a delivery token, priority or position on admission", async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const store = createHostQueueStore(() => ({
      async call<T>(method: string, params: Record<string, unknown> = {}) {
        calls.push({ method, params });
        return { entry: { ...params, position: 1, createdAt: "2026-09-18T00:00:00.000Z" } } as T;
      },
    }));
    const payload = {
      id: "turn",
      sessionId: "session",
      principal: "relay:acct:phone",
      relayScope: "scope-a",
      idempotencyKey: "key",
      content: "deferred",
      inputHash: "hash",
      sessionMessageId: "session-message",
      userMessageId: "user-message",
      voiceOrigin: { callId: "call", operationId: "operation" },
      attachments: [{ path: "/x", name: "x", kind: "file" }],
      permissionMode: "accept-edits",
    };
    const record = fromHostQueueEntry({ ...payload, position: 17, createdAt: "2026-09-18T00:00:00.000Z" });
    await store.push({ ...record, priority: 2, deliveryToken: "not-from-rust" });
    expect(calls).toEqual([{ method: "session.queuePush", params: payload }]);
    expect(store).not.toHaveProperty("requeueFront");
  });

  it("refuses to mirror another or already claimed entry on idempotent push", async () => {
    const entry = {
      id: "turn", sessionId: "s", principal: "relay:acct:phone", relayScope: "scope-a",
      content: "deferred", idempotencyKey: "key", inputHash: "hash", permissionMode: "ask",
      position: 1, createdAt: "2026-09-18T00:00:00.000Z",
    };
    const record = fromHostQueueEntry(entry);
    let response: unknown;
    const store = createHostQueueStore(() => ({ async call<T>() { return response as T; } }));
    for (const change of [
      { id: "other" }, { sessionId: "other" }, { principal: "other" }, { relayScope: undefined },
      { relayScope: "other" }, { deliveryToken: "claimed" }, { idempotencyKey: "other" },
      { inputHash: "other" }, { content: "other" }, { permissionMode: "auto" },
    ]) {
      response = { entry: { ...entry, ...change } };
      await expect(store.push(record)).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    }
    for (response of [null, {}, { entry: null }, { entry: { ...entry, deliveryToken: false } }]) {
      await expect(store.push(record)).rejects.toMatchObject({ code: "AGENT_UNAVAILABLE", retriable: true });
    }
    response = { entry };
    await expect(store.push(record)).resolves.toBeUndefined();
  });

  it("maps Rust idempotency errors to the same conflict as mismatched push responses", async () => {
    const store = createHostQueueStore(() => ({
      async call() { throw Object.assign(new Error("conflict"), { errorCode: "IDEMPOTENCY_CONFLICT" }); },
    }));
    await expect(store.push({
      id: "turn", sessionId: "s", principalSubject: "phone", content: "deferred",
      idempotencyKey: "key", inputHash: "hash", effectivePermissionMode: "ask", createdAt: 123,
    })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });

  it("claims only through Rust and distinguishes an explicit miss from a malformed reply", async () => {
    let response: unknown;
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const store = createHostQueueStore(() => ({
      async call<T>(method: string, params?: Record<string, unknown>) {
        calls.push({ method, params });
        return response as T;
      },
    }));
    response = { deliveryToken: "issued" };
    expect(await store.claim!("s", "q")).toBe("issued");
    response = { settled: true };
    expect(await store.settle!("q", "issued", "release")).toBe(true);
    response = { settled: false };
    expect(await store.settle!("q", "issued", "complete")).toBe(false);
    expect(calls).toEqual([
      { method: "session.queueClaim", params: { sessionId: "s", id: "q" } },
      { method: "session.queueSettle", params: { id: "q", deliveryToken: "issued", outcome: "release" } },
      { method: "session.queueSettle", params: { id: "q", deliveryToken: "issued", outcome: "complete" } },
    ]);
    response = { deliveryToken: null };
    expect(await store.claim!("s", "q")).toBeNull();
    const unavailable = { code: "AGENT_UNAVAILABLE", retriable: true };
    for (response of [null, {}, { deliveryToken: "" }, { deliveryToken: "  " }, { deliveryToken: 1 }]) {
      await expect(store.claim!("s", "q")).rejects.toMatchObject(unavailable);
    }
    for (response of [null, {}, { settled: "false" }, { settled: 1 }, { settled: null }]) {
      await expect(store.settle!("q", "issued", "release")).rejects.toMatchObject(unavailable);
    }
    response = {};
    await expect(store.remove("q")).rejects.toMatchObject(unavailable);
    await expect(store.prioritize!("q")).rejects.toMatchObject(unavailable);
    await expect(store.reorder!("q", "down")).rejects.toMatchObject(unavailable);
  });

  it("fails closed when the host is gone", async () => {
    const store = createHostQueueStore(() => null);
    await expect(store.listAll()).rejects.toMatchObject({ code: "AGENT_UNAVAILABLE", retriable: true });
    await expect(store.remove("q1")).rejects.toMatchObject({ code: "AGENT_UNAVAILABLE" });
    await expect(store.claim!("s1", "q1")).rejects.toMatchObject({ code: "AGENT_UNAVAILABLE" });
    await expect(store.settle!("q1", "t", "complete")).rejects.toMatchObject({ code: "AGENT_UNAVAILABLE" });
  });

  it("requires an explicit, valid queue snapshot and can retry a failed read", async () => {
    const entry = {
      id: "q1", sessionId: "s1", principal: "phone", content: "later", inputHash: "h",
      permissionMode: "ask", position: 1, createdAt: "2026-09-18T00:00:00.000Z",
    };
    let response: unknown;
    const store = createHostQueueStore(() => ({ async call<T>() { return response as T; } }));
    for (response of [null, {}, { entries: null }, { entries: {} }, { entries: [null] },
      ...[null, "", "  ", false, 1, {}].flatMap((value) => [
        { entries: [{ ...entry, relayScope: value }] }, { entries: [{ ...entry, deliveryToken: value }] },
      ]),
      { entries: [entry, { ...entry, id: "q2", principal: "" }] }, { entries: [entry, entry] }]) {
      await expect(store.listAll()).rejects.toMatchObject({ code: "AGENT_UNAVAILABLE", retriable: true });
    }
    response = { entries: [entry] };
    expect(await store.listAll()).toMatchObject([{ id: "q1", principalSubject: "phone" }]);
    response = { entries: [{ ...entry, relayScope: "scope-a", deliveryToken: "claimed" }] };
    expect(await store.listAll()).toMatchObject([{ relayScope: "scope-a", deliveryToken: "claimed" }]);
    response = { entries: [] };
    expect(await store.listAll()).toEqual([]);
  });
});

describe("session history origin and findMessage", () => {
  const messages = ["m1", "m2"].map((id) => ({
    id, role: "assistant" as const, content: id, createdAt: "2026-09-18T00:00:00.000Z", status: "complete" as const,
  }));

  it("attaches persisted turn origins to the matching history items only", async () => {
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const port = createHostSessionPort(() => ({
      async call<T>(method: string, params?: Record<string, unknown>) {
        calls.push({ method, params });
        if (method === "session.get") return { session: { id: "s1", messages } } as T;
        if (method === "session.turnOrigins") {
          return {
            entries: [
              { messageId: "m1", turnId: "turn_1", origin: { deviceId: "phone", label: "Pixel 8" } },
              // Malformed rows are ignored, never guessed.
              { messageId: "m2", turnId: "turn_2", origin: { deviceId: "", label: "broken" } },
              { messageId: "m9", turnId: "turn_3", origin: { deviceId: "tablet", label: "Tab" } },
            ],
          } as T;
        }
        throw new Error(`unexpected method ${method}`);
      },
    }));
    const page = await port.history("s1", { limit: 10 });
    expect(page.items.map((item) => item.id)).toEqual(["m1", "m2"]);
    expect(page.items[0]?.origin).toEqual({ deviceId: "phone", label: "Pixel 8" });
    expect(page.items[1]).not.toHaveProperty("origin");
    expect(calls).toEqual([
      { method: "session.get", params: { id: "s1" } },
      { method: "session.turnOrigins", params: { sessionId: "s1" } },
    ]);
  });

  it("keeps history working when the origin lookup is unavailable or answers garbage", async () => {
    for (const respond of [
      async (): Promise<unknown> => { throw Object.assign(new Error("method not found"), { errorCode: -32601 }); },
      async (): Promise<unknown> => null,
      async (): Promise<unknown> => ({ entries: "not-an-array" }),
      async (): Promise<unknown> => ({ entries: [null, 1, { messageId: 7, origin: { deviceId: "phone", label: "x" } }] }),
    ]) {
      const port = createHostSessionPort(() => ({
        async call<T>(method: string) {
          return (method === "session.get" ? { session: { id: "s1", messages } } : await respond()) as T;
        },
      }));
      const page = await port.history("s1", { limit: 10 });
      expect(page.items.map((item) => item.id)).toEqual(["m1", "m2"]);
      expect(page.items.every((item) => !Object.hasOwn(item as object, "origin"))).toBe(true);
    }
  });

  it("answers findMessage through the host and validates its reply", async () => {
    let response: unknown;
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const port = createHostSessionPort(() => ({
      async call<T>(method: string, params?: Record<string, unknown>) {
        calls.push({ method, params });
        return response as T;
      },
    }));
    response = { found: true, turnId: "turn_1" };
    await expect(port.findMessage!("s1", "row-1")).resolves.toEqual({ found: true, turnId: "turn_1" });
    expect(calls).toEqual([{ method: "session.findMessage", params: { sessionId: "s1", userMessageId: "row-1" } }]);
    response = { found: false };
    await expect(port.findMessage!("s1", "row-2")).resolves.toEqual({ found: false });
    response = { found: true };
    await expect(port.findMessage!("s1", "row-3")).resolves.toEqual({ found: true });
    for (response of [null, {}, { found: "yes" }, { found: true, turnId: "" }, { found: true, turnId: 7 }]) {
      await expect(port.findMessage!("s1", "row-1")).rejects.toMatchObject({ code: "AGENT_UNAVAILABLE", retriable: true });
    }
    const unavailable = createHostSessionPort(() => null);
    await expect(unavailable.findMessage!("s1", "row-1")).rejects.toMatchObject({ code: "AGENT_UNAVAILABLE", retriable: true });
  });
});
