import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AgentHost, type Principal, type QueuedTurnRecord, type TurnStartRequest } from "@pi-harbor/agent-host";
import { describe, expect, it, onTestFinished } from "vitest";
import { createHostQueueStore, createHostSessionPort } from "./host-ports.js";
import { HostProcess } from "./host-process.js";

// Build with `cargo build -p host-core --locked` or point PI_DESKTOP_HOST_BIN at the candidate binary.
const localBinary = fileURLToPath(new URL("../../../target/debug/pi-harbor-host-core", import.meta.url));
const binaryPath = process.env.PI_DESKTOP_HOST_BIN
  ? resolve(process.env.PI_DESKTOP_HOST_BIN)
  : `${localBinary}${process.platform === "win32" ? ".exe" : ""}`;
const controller: Principal = { subject: "phone", roles: ["controller"] };
const relaySubject = "relay:acct:phone";

async function realQueue() {
  const dataDir = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "host-queue-"));
  let child: HostProcess | null = null;
  const store = createHostQueueStore(() => child);
  const sessions = createHostSessionPort(() => child);
  const prompts: TurnStartRequest[] = [];
  const agents: AgentHost[] = [];
  onTestFinished(async () => {
    for (const agent of agents) agent.dispose();
    await child?.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  const restart = async () => {
    await child?.dispose();
    child = new HostProcess({ binaryPath, dataDir, onStderr: () => {} });
    await child.handshake();
    return child;
  };
  const host = await restart();
  const { session } = await host.call<{ session: { id: string } }>("session.create", { title: "Queue test" });
  const sessionId = session.id;
  const input = (text: string) => ({
    sessionId,
    idempotencyKey: `key-${text}`,
    context: { requestId: text },
    input: {
      text,
      userMessageId: `row-${text}`,
      sessionMessageId: `message-${text}`,
      voiceOrigin: { callId: "call", operationId: `op-${text}` },
      attachments: [{ kind: "file" as const, name: "note.txt", path: join(dataDir, "note.txt") }],
    },
  });
  const makeAgent = (options: {
    authorize?: () => "deliver" | "defer";
    accept?: () => Promise<void>;
    queueStore?: typeof store;
  } = {}) => {
    const agent = new AgentHost({
      sessions,
      queueStore: options.queueStore ?? store,
      authorizeDelivery: options.authorize ?? (() => "deliver"),
      relayScopeForPrincipal: (subject) => subject === relaySubject ? "current" : undefined,
      approvals: {
        async listPendingTools() { return []; },
        async resolveTool() {},
        async resolveContract() {},
      },
      runtime: {
        async prompt(request) {
          prompts.push(request);
          await options.accept?.();
          return { turnId: `runtime-${prompts.length}` };
        },
        async stop() { return { requested: false }; },
        async abort() {},
        async respondInput() {},
      },
    });
    agents.push(agent);
    return agent;
  };
  return { sessionId, input, store, prompts, restart, makeAgent };
}

describe.skipIf(!process.env.PI_DESKTOP_HOST_BIN && !existsSync(binaryPath))("Host queue with Rust SQLite", () => {
  it.each(["plain", "promoted"])("releases a busy %s head in place and holds it on restart", async (kind) => {
    const { sessionId, input, store, prompts, restart, makeAgent } = await realQueue();
    let duringDelivery: QueuedTurnRecord[] | undefined;
    let release = false;
    const agent = makeAgent({
      authorize: () => release ? "deliver" : "defer",
      async accept() {
        await restart();
        duringDelivery = await store.listAll();
        throw Object.assign(new Error("occupied"), { code: "AGENT_BUSY" });
      },
    });
    await agent.start();
    const plain = await agent.enqueueTurn(controller, input("plain"));
    const next = await agent.enqueueTurn(controller, input("next"));
    const last = await agent.enqueueTurn(controller, input("last"));
    const promoted = kind === "promoted";
    if (promoted) {
      await agent.prioritizeTurn(controller, last.turn.id);
      await agent.prioritizeTurn(controller, next.turn.id);
    }
    const before = await store.listAll();
    const expectedIds = promoted ? [last.turn.id, next.turn.id, plain.turn.id] : [plain.turn.id, next.turn.id, last.turn.id];
    expect(before.map((entry) => entry.id)).toEqual(expectedIds);
    expect(before.map((entry) => entry.priority)).toEqual(promoted ? [1, 2, undefined] : [undefined, undefined, undefined]);
    expect(prompts).toEqual([]);
    const head = before[0]!;
    expect(await store.claim!(sessionId, next.turn.id)).toBeNull();
    release = true;
    // An idempotent admission runs the serialized drain and waits for the busy response.
    const retry = await agent.enqueueTurn(controller, input(head.content));
    agent.dispose();
    expect(retry.turn).toMatchObject({ id: head.id, status: "queued" });
    expect(duringDelivery).toEqual([{ ...head, deliveryToken: expect.any(String) }, ...before.slice(1)]);
    expect(prompts).toMatchObject([{
      sessionId, content: head.content, principal: { subject: controller.subject },
      effectivePermissionMode: "ask", permissionCeiling: "ask", idempotencyKey: head.idempotencyKey,
      userMessageId: head.userMessageId, voiceOrigin: head.voiceOrigin, attachments: head.attachments,
    }]);
    expect(await store.listAll()).toEqual(before);
    expect(head).toMatchObject({
      sessionId, principalSubject: controller.subject, idempotencyKey: `key-${head.content}`,
      effectivePermissionMode: "ask", permissionCeiling: "ask", inputHash: expect.any(String),
      sessionMessageId: `message-${head.content}`, userMessageId: `row-${head.content}`,
      voiceOrigin: input(head.content).input.voiceOrigin, attachments: input(head.content).input.attachments,
    });
    await restart();
    const restored = makeAgent();
    await restored.start();
    expect(restored.queue.isHeld(sessionId)).toBe(true);
    expect(restored.queue.list(sessionId)).toEqual(before);
    expect(prompts).toHaveLength(1);
    const oldToken = duringDelivery![0]!.deliveryToken!;
    const token = await store.claim!(sessionId, head.id);
    expect(token).toEqual(expect.any(String));
    expect(token).not.toBe(oldToken);
    expect(await store.settle!(head.id, oldToken, "complete")).toBe(false);
    expect(await store.settle!(head.id, token!, "complete")).toBe(true);
    expect(await store.listAll()).toEqual(before.slice(1));
  }, 30_000);

  it.each(["claim", "acceptance"])("does not replay an unresolved delivery after interruption at %s", async (at) => {
    const { sessionId, input, store, prompts, restart, makeAgent } = await realQueue();
    const interrupted = new Error("lost settlement connection");
    let completionAttempted = false;
    const agent = makeAgent({
      authorize: () => at === "claim" ? "defer" : "deliver",
      queueStore: {
        ...store,
        async settle(id, token, outcome) {
          if (outcome === "complete") {
            completionAttempted = true;
            throw interrupted;
          }
          return store.settle!(id, token, outcome);
        },
      },
    });
    await agent.start();
    try {
      await agent.enqueueTurn(controller, input("uncertain"));
    } catch (error) {
      if (error !== interrupted) throw error;
    }
    agent.dispose();
    const [head] = await store.listAll();
    expect(head?.content).toBe("uncertain");
    if (at === "claim") expect(await store.claim!(sessionId, head!.id)).toEqual(expect.any(String));
    expect(completionAttempted).toBe(at === "acceptance");
    const expectedPrompts = at === "acceptance" ? 1 : 0;
    expect(prompts).toHaveLength(expectedPrompts);
    await restart();
    const [reserved] = await store.listAll();
    expect(reserved).toMatchObject({ id: head!.id, deliveryToken: expect.any(String) });
    expect(await store.claim!(sessionId, head!.id)).toBeNull();
    await expect(store.push(head!)).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    const restored = makeAgent();
    await restored.start();
    expect(prompts).toHaveLength(expectedPrompts);
    await restored.resumeQueue(controller, sessionId);
    // A second admission waits for the resumed drain rather than racing its background task.
    await restored.enqueueTurn(controller, input("later"));
    expect(prompts).toHaveLength(expectedPrompts);
    expect((await store.listAll())[0]).toEqual(reserved);
  }, 30_000);

  it("keeps withdrawals scoped and never delivers legacy or foreign relay work after restart", async () => {
    const { sessionId, input, store, prompts, restart, makeAgent } = await realQueue();
    const seed = (id: string, relayScope?: string): QueuedTurnRecord => ({
      sessionId, id, principalSubject: relaySubject, inputHash: id, content: id,
      ...(relayScope ? { relayScope } : {}), idempotencyKey: id, effectivePermissionMode: "ask", createdAt: 1,
    });
    await store.push(seed("legacy"));
    await store.push(seed("foreign", "previous"));
    await store.push(seed("mine", "current"));
    await expect(store.push(seed("mine", "previous"))).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    await restart();
    const agent = makeAgent();
    await agent.start();
    expect(agent.queue.isHeld(sessionId)).toBe(true);
    expect(await agent.cancelQueuedByPrincipal(relaySubject, "consent_withdrawn", "current")).toBe(1);
    expect((await store.listAll()).map((row) => row.id)).toEqual(["legacy", "foreign"]);
    await agent.resumeQueue(controller, sessionId);
    await agent.enqueueTurn(controller, input("local"));
    expect(prompts.map((request) => request.content)).not.toContain("legacy");
    expect(prompts.map((request) => request.content)).not.toContain("foreign");
  }, 30_000);

  it.each(["unresolved", "legacy"] as const)("requires desktop review of a restored %s relay row before resuming later work", async (kind) => {
    const { sessionId, store, prompts, restart, makeAgent } = await realQueue();
    const desktop: Principal = { subject: "desktop", roles: ["owner"], pairedDevice: true };
    const relay: Principal = { kind: "account-device", subject: relaySubject, roles: ["controller"] };
    const head: QueuedTurnRecord = {
      sessionId, id: "original", content: "original", principalSubject: relaySubject,
      ...(kind === "unresolved" ? { relayScope: "current" } : {}),
      inputHash: "original", effectivePermissionMode: "ask", createdAt: 1,
    };
    const later: QueuedTurnRecord = {
      sessionId, id: "later", content: "later", principalSubject: desktop.subject,
      inputHash: "later", effectivePermissionMode: "ask", createdAt: 2,
    };
    await store.push(head);
    await store.push(later);
    // Interrupt delivery after the durable claim, before its outcome is known.
    const token = kind === "unresolved" ? await store.claim!(sessionId, head.id) : undefined;
    if (kind === "unresolved") expect(token).toEqual(expect.any(String));
    const before = await store.listAll();
    expect(before.map(row => [row.id, row.relayScope, row.deliveryToken])).toEqual([
      [head.id, head.relayScope, token], [later.id, undefined, undefined],
    ]);
    await restart();
    const agent = makeAgent();
    await agent.start();
    expect(await store.listAll()).toEqual(before);
    expect(agent.queue.isHeld(sessionId)).toBe(true);
    expect(agent.queueReview(sessionId, head.id)).toBe(kind);
    expect(agent.queueReview(sessionId, later.id)).toBeUndefined();
    const withdraw = () => agent.cancelQueuedByPrincipal(relaySubject, "consent_withdrawn", "current");
    if (kind === "unresolved") await expect(withdraw()).rejects.toMatchObject({ code: "CONFLICT" });
    else expect(await withdraw()).toBe(0);
    for (const remote of [relay, { ...desktop, connectionId: "remote" }]) {
      await expect(agent.dismissReviewedTurn(remote, sessionId, head.id, kind)).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    expect(await store.listAll()).toEqual(before);
    await agent.dismissReviewedTurn(desktop, sessionId, head.id, kind);
    expect(agent.queueReview(sessionId, head.id)).toBeUndefined();
    expect(await withdraw()).toBe(0);
    expect(agent.queue.isHeld(sessionId)).toBe(true);
    expect(await store.listAll()).toEqual(before.slice(1));
    expect(prompts).toEqual([]);
    agent.dispose();

    await restart();
    const restored = makeAgent();
    await restored.start();
    expect(restored.queue.isHeld(sessionId)).toBe(true);
    expect(await store.listAll()).toEqual(before.slice(1));
    expect(prompts).toEqual([]);
    expect(await restored.resumeQueue(desktop, sessionId)).toEqual({ released: true, queued: 1 });
    // Resume starts an asynchronous drain. Wait for SQLite settlement, not just prompt dispatch.
    await expect.poll(() => store.listAll()).toEqual([]);
    expect(prompts.map(request => request.content)).toEqual([later.content]);
  }, 30_000);
});
