import { createHash } from "node:crypto";
import { join } from "node:path";
import { DefaultAccountService, memoryAccountStore, type RelayHostAccept } from "@pi-harbor/relay-client/account";
import { createNodeSigningPort, createWebSocketFactory, fileSecretProtector, nodeCrypto } from "@pi-harbor/relay-client/node";
import { IPC, type RacpEventEnvelope, type RacpTurn } from "@pi-harbor/shared";
import { expect, it, type TestContext, vi } from "vitest";
import WebSocket from "ws";
import { RacpClient } from "../../../../packages/racp/src/client.ts";
import { createDesktopRacpHost } from "../../../desktop/electron/main/account/desktop-racp-host.ts";
import { createRelayTurnControl } from "../../../desktop/electron/main/account/relay-turn-control.ts";
import { ACCOUNT_DEVICE_DELIVERY, createAgentHostBridge, type DeliverPrompt } from "../../../desktop/electron/main/agent-host-bridge.ts";
import { createBackendRouter } from "../../../desktop/electron/main/remote/backend-router.ts";
import { createRelayHostSource } from "../../../desktop/electron/main/remote/relay-host-source.ts";
import { accountView } from "../../../mobile/src/features/account/account-view-model.ts";
import { relayHostLinkFactory } from "../../../mobile/src/features/hosts/relay-link.ts";
import { nobleCrypto } from "../../../mobile/src/platform/crypto-noble.ts";
import { createNobleSigningPort } from "../../../mobile/src/platform/signing-port.ts";
import { createAccount } from "../admin/actions.js";
import { startTestRelay, TEST_PASSWORD, type TestRelay } from "./test-harness.js";

const now = () => Date.parse("2026-01-01T00:00:00.000Z");
const session = { id: "local", title: "Desktop notes" };
const message = { id: "m1", role: "assistant", content: "Private transcript fixture", createdAt: new Date(now()).toISOString() };

type RestoredQueue = {
  entries: Map<string, { principal: string; relayScope?: string }>;
  remove(id: string): Promise<boolean>;
};

// Only replace the runtime and host-core RPC boundary. All admissions, claims,
// principal bindings and retries go through the production Desktop bridge.
function runtimeFixture() {
  const rows = new Map<string, Record<string, unknown>>();
  let sequence = 0;
  const deliverPrompt = vi.fn<DeliverPrompt>(async () => ({ accepted: true, turnId: `runtime-${++sequence}` }));
  const invoke = vi.fn(async (channel: string, _args: readonly unknown[]) => {
    if (channel === IPC.invoke.agentStop) return { requested: true };
    if (channel === IPC.invoke.agentAbort) return { aborted: true };
    if (channel === IPC.invoke.toolResolvePermission || channel === IPC.invoke.askToolResolve) return { ok: true };
    throw new Error(`Unexpected runtime invocation: ${channel}`);
  });
  function queueRpc(method: string, params?: Record<string, unknown>) {
    if (method === "session.queueList") return { entries: [...rows.values()] };
    const id = params?.id;
    if (typeof id !== "string") throw new Error(`Missing queue id: ${method}`);
    if (method === "session.queuePush") {
      const entry = { ...params, position: rows.size, createdAt: message.createdAt };
      if (rows.has(id)) throw new Error("Duplicate queue insertion");
      rows.set(id, entry);
      return { entry };
    }
    if (method === "session.queueRemove") return { removed: rows.delete(id) };
    const row = rows.get(id);
    if (method === "session.queueClaim" && row && row.sessionId === params?.sessionId && !row.deliveryToken) {
      row.deliveryToken = `claim-${id}`;
      return { deliveryToken: row.deliveryToken };
    }
    if (method === "session.queueSettle" && row?.deliveryToken && row.deliveryToken === params?.deliveryToken) {
      if (params.outcome === "complete") rows.delete(id);
      else if (params.outcome === "release") delete row.deliveryToken;
      else throw new Error("Unexpected queue settlement");
      return { settled: true };
    }
    throw new Error(`Unexpected queue call: ${method}`);
  }
  return { deliverPrompt, invoke, rows, queueRpc };
}

type RuntimeFixture = ReturnType<typeof runtimeFixture>;

async function desktopBridge(queue?: RestoredQueue, control?: ReturnType<typeof createRelayTurnControl>, runtime?: RuntimeFixture) {
  const bridge = createAgentHostBridge({
    channels: IPC.invoke,
    authorizeDelivery: control?.authorizeDelivery,
    relayScopeForPrincipal: runtime ? control?.relayScopeForPrincipal : undefined,
    log: () => {},
    invoke: runtime?.invoke ?? (async () => { throw new Error("A viewer cannot invoke renderer IPC"); }),
    deliverPrompt: runtime?.deliverPrompt ?? (async () => { throw new Error("A viewer cannot deliver prompts"); }),
    getHost: () => ({
      async call<T>(method: string, params?: Record<string, unknown>): Promise<T> {
        if (method === "session.list") return { sessions: [session, { id: "remote:other:x" }] } as T;
        if (method === "session.get" && params?.id === session.id) return { session: { ...session, messages: [message] } } as T;
        if (method === "permissions.pending") return { requests: [] } as T;
        if (runtime && method.startsWith("session.queue")) return runtime.queueRpc(method, params) as T;
        if (method === "session.queueList") {
          if (!queue) return { entries: [] } as T;
          const entries = Array.from(queue.entries, ([id, owner], position) => ({
            id, ...owner, position, sessionId: "held", inputHash: id, content: id,
            permissionMode: "ask", createdAt: message.createdAt,
          }));
          return { entries } as T;
        }
        if (queue && method === "session.queueRemove" && typeof params?.id === "string") {
          return { removed: await queue.remove(params.id) } as T;
        }
        throw new Error(`Unexpected host call: ${method}`);
      },
    }),
  });
  await bridge.agentHost.start();
  return bridge;
}

async function device(
  relay: TestRelay,
  store: ReturnType<typeof memoryAccountStore>,
  host?: { hostId: string; acceptRelay: RelayHostAccept; onWithdrawal?(subject: string): Promise<void> },
) {
  return new DefaultAccountService({
    relayOrigin: relay.origin,
    // Keep the signed origin stable while both protocols use only the ephemeral loopback listener.
    fetch: (input, init) => fetch(`${relay.url}${input.slice(relay.origin.length)}`, init),
    sockets: createWebSocketFactory((url, protocols) =>
      new WebSocket(`${relay.url.replace(/^http/, "ws")}${new URL(url).pathname}`, protocols),
    ),
    now,
    store,
    protector: await fileSecretProtector(join(relay.dataDir, `${host?.hostId ?? "phone"}.key`)),
    crypto: host ? nodeCrypto : nobleCrypto,
    signing: host ? createNodeSigningPort() : createNobleSigningPort(),
    ...(host
      ? { platform: "desktop", identityMode: "full", ...host }
      : { platform: "android", hostId: null, identityMode: "controlOnly", sharing: () => true }),
  });
}

async function authorizedPair(
  onTestFinished: TestContext["onTestFinished"], reader: "android" | "desktop", queue?: RestoredQueue,
  runtime?: RuntimeFixture,
  allowDecisions?: () => boolean,
) {
  const relay = await startTestRelay();
  onTestFinished(() => relay.close());
  relay.setNow(now());
  const credentials = { email: "reader@example.com", password: TEST_PASSWORD };
  const { code: setupCode } = await createAccount({ db: relay.db, now }, credentials.email);
  if (!setupCode) throw new Error("Expected an activation code");

  let bridge: ReturnType<typeof createAgentHostBridge>;
  const failures: string[] = [];
  const control = createRelayTurnControl({
    getAgentHost: () => bridge.agentHost,
    onFailure: (operation, reason) => failures.push(`${operation}:${reason}`),
  });
  bridge = await desktopBridge(queue, control, runtime);
  onTestFinished(() => bridge.agentHost.dispose());
  async function restartBridge() {
    bridge.agentHost.dispose();
    bridge = await desktopBridge(queue, control, runtime);
  }
  const host = createDesktopRacpHost(() => bridge, () => {}, allowDecisions);
  onTestFinished(() => host.dispose());
  const desktopStore = memoryAccountStore();
  const controllerStore = memoryAccountStore();
  const desktop = await device(relay, desktopStore, {
    hostId: "host_primary", acceptRelay: host.accept, onWithdrawal: control.onWithdrawal,
  });
  onTestFinished(desktop.onChange(control));
  onTestFinished(() => desktop.dispose());
  await desktop.signIn({ ...credentials, setupCode });
  await desktop.completeGenesis({ includeRecovery: false });
  const secondaryBridge = reader === "desktop" ? await desktopBridge() : null;
  if (secondaryBridge) onTestFinished(() => secondaryBridge.agentHost.dispose());
  const secondary = secondaryBridge && createDesktopRacpHost(() => secondaryBridge, () => {});
  if (secondary) onTestFinished(() => secondary.dispose());
  const controller = await device(relay, controllerStore, secondary ? { hostId: "host_secondary", acceptRelay: secondary.accept } : undefined);
  onTestFinished(() => controller.dispose());
  await controller.signIn(credentials);
  const controllerId = controller.getSnapshot().deviceId;
  const desktopId = desktop.getSnapshot().deviceId;
  if (!controllerId || !desktopId) throw new Error("Expected two signed-in devices");
  expect(desktop.canControlThisHost(controllerId)).toBe(false);
  const { code } = await controller.createControlCode();
  expect(code).toMatch(/^\d{6}$/);
  await desktop.authorizeControlCode(code);
  await controller.refreshControlAuthorization();
  expect(desktop.canControlThisHost(controllerId)).toBe(true);
  expect(desktop.getSnapshot().sharingEnabled).toBe(false);
  return {
    relay, get bridge() { return bridge; }, restartBridge, desktop, desktopId, controller, controllerId,
    reader, desktopStore, controllerStore, failures, control,
  };
}

it("reads a desktop session over the encrypted relay only while the phone is authorized and sharing is on", async ({ onTestFinished }) => {
  const pair = await authorizedPair(onTestFinished, "android");
  const { relay, bridge, desktop, desktopId, controller: phone, controllerId: phoneId } = pair;

  const presence = () => phone.getSnapshot().devicePresence?.get(desktopId);
  const desktopRow = () => accountView({
    started: true,
    failure: null,
    snapshot: phone.getSnapshot(),
    relayAddress: relay.origin,
    sharing: { enabled: true, confirmed: true },
  }).hosts.find(({ deviceId }) => deviceId === desktopId);
  const enableSharing = async () => {
    await desktop.setSharing(true);
    await expect.poll(() => desktop.getSnapshot().relayHostReady).toBe(true);
    await expect.poll(presence).toEqual({ online: true, sharing: true });
    expect(desktopRow()?.online).toBe(true);
    await expect.poll(() => desktop.getSnapshot().devicePresence?.get(phoneId)).toEqual({ online: true, sharing: true });
  };
  await enableSharing();
  const target = desktopRow();
  const reader = target && relayHostLinkFactory(phone)(target);
  if (!reader) throw new Error("Expected an online desktop reader");
  onTestFinished(() => reader.close());
  await reader.connect();
  expect(await reader.listSessions()).toMatchObject([session]);
  const snapshot = await reader.attach(session.id);
  expect(snapshot).toMatchObject({ session, items: [{ content: message }] });
  const events: RacpEventEnvelope[] = [];
  reader.onEvent((event) => events.push(event));
  const subscription = await reader.subscribe(session.id, snapshot.cursor);
  const [summary] = await bridge.sessions.list();
  if (!summary) throw new Error("Expected a local session");
  bridge.agentHost.publishSessionChange("session.changed", { ...summary, title: "Updated notes" });
  await expect.poll(() => events).toMatchObject([
    { scope: "session", sessionId: session.id, kind: "session.changed", payload: { session: { title: "Updated notes" } } },
  ]);
  const sequence = events[0]?.sequence;
  if (sequence === undefined) throw new Error("Expected a sequenced session event");
  await subscription.ack(sequence);

  await desktop.setSharing(false);
  await expect.poll(presence).toEqual({ online: true, sharing: false });
  expect(desktopRow()?.online).toBe(false);
  await expect.poll(() => reader.state).not.toBe("connected");
  await expect.poll(() => bridge.agentHost.hub.subscriptionCount()).toBe(0);
  await expect(phone.transportFactory(desktopId)()).rejects.toMatchObject({ code: "PEER_NOT_SHARING" });
  await reader.close();

  await enableSharing();
  await readThenRemove(pair, onTestFinished);
}, 60_000);

it("allows a second desktop to read only in the approved direction while sharing is on", async ({ onTestFinished }) => {
  const pair = await authorizedPair(onTestFinished, "desktop");
  const { desktop, desktopId, controller, controllerId } = pair;
  expect(desktop.getSnapshot().hostId).toBe("host_primary");
  expect(controller.getSnapshot().hostId).toBe("host_secondary");
  expect(controller.getSnapshot().sharingEnabled).toBe(false);
  await controller.setSharing(true);
  await expect.poll(() => controller.getSnapshot().relayHostReady).toBe(true);
  await expect.poll(() => desktop.getSnapshot().devicePresence?.get(controllerId)).toEqual({ online: true, sharing: true });
  const presence = () => controller.getSnapshot().devicePresence?.get(desktopId);
  await expect.poll(presence).toEqual({ online: true, sharing: false });
  await expect(controller.transportFactory(desktopId)()).rejects.toMatchObject({ code: "PEER_NOT_SHARING" });

  const enableSharing = async () => {
    await desktop.setSharing(true);
    await expect.poll(() => desktop.getSnapshot().relayHostReady).toBe(true);
    await expect.poll(presence).toEqual({ online: true, sharing: true });
  };
  await enableSharing();
  // Both hosts are reachable and sharing. Only the primary granted access.
  expect(controller.canControlThisHost(desktopId)).toBe(false);
  await expect(desktop.transportFactory(controllerId)()).rejects.toMatchObject({ code: "PEER_UNTRUSTED" });
  const client = await connectReader(pair, onTestFinished);
  await desktop.setSharing(false);
  await expect.poll(presence).toEqual({ online: true, sharing: false });
  await expect.poll(() => client.state).not.toBe("connected");
  await expect(controller.transportFactory(desktopId)()).rejects.toMatchObject({ code: "PEER_NOT_SHARING" });
  expect(desktop.canControlThisHost(controllerId)).toBe(true);
  await enableSharing();
  await readThenRemove(pair, onTestFinished);
}, 60_000);

it("waits for durable withdrawal, retries failed cancellation and never cancels newer turns on replay", async ({ onTestFinished }) => {
  const entries: RestoredQueue["entries"] = new Map([["unrelated", { principal: "local" }]]);
  const remove = vi.fn(async (id: string) => entries.delete(id));
  const pair = await authorizedPair(onTestFinished, "desktop", { entries, remove });
  const { desktop, desktopId, controller, controllerId, desktopStore, controllerStore, failures } = pair;
  const subject = `relay:${desktop.getSnapshot().accountId}:${controllerId}`;
  const relayScope = createHash("sha256").update(JSON.stringify([desktop.getSnapshot().genesisHash, desktopId])).digest("hex");
  const owner = { principal: subject, relayScope };
  entries.set("legacy", { principal: subject });
  entries.set("other-chain", { principal: subject, relayScope: "0".repeat(64) });
  const pending = () => controllerStore.peek()?.withdrawals?.[0]?.pending[0];
  const receipts = () => desktopStore.peek()?.withdrawals?.[0]?.received ?? [];
  const observe = () => ({
    cancel: vi.spyOn(pair.bridge.agentHost, "cancelQueuedByPrincipal"),
    abort: vi.spyOn(pair.bridge.agentHost, "abortRunningByPrincipal"),
  });
  const hosts = [observe()];
  // A successful start is idempotent. Restore each held snapshot on a fresh Host,
  // never by granting the relay viewer permission to submit turns.
  async function restore(id: string) {
    entries.set(id, owner);
    await pair.restartBridge();
    hosts.push(observe());
    expect(pair.bridge.agentHost.queueEntries("held").map(({ turn }) => turn.id)).toEqual([...entries.keys()]);
  }
  await restore("first");
  let release!: () => void;
  const durable = new Promise<void>((resolve) => { release = resolve; });
  remove.mockImplementationOnce(async (id) => {
    await durable;
    return entries.delete(id);
  });
  let releaseReceipt!: () => void;
  const receiptWrite = new Promise<void>((resolve) => { releaseReceipt = resolve; });
  const persist = desktopStore.write;
  const recording = vi.fn();
  desktopStore.write = async (next) => {
    if (next.withdrawals?.[0]?.received.length && !receipts().length) {
      recording();
      await receiptWrite;
    }
    await persist(next);
  };

  // Observe ACKs where they consume the sender's pending item. Lose the first retry's ACK write.
  const write = controllerStore.write;
  const acknowledged = vi.fn();
  controllerStore.write = async (next) => {
    const item = pending();
    if (item && !next.withdrawals?.[0]?.pending.length) {
      acknowledged(item.withdrawalId, item.attempts, receipts().at(-1)?.withdrawalId);
      if (item.attempts === 2) {
        await restore("newer");
        throw new Error("ack write failed");
      }
    }
    await write(next);
  };
  await desktop.setSharing(true);
  await controller.setSharing(true);
  await expect.poll(() => desktop.getSnapshot().relayHostReady).toBe(true);
  await expect.poll(() => controller.getSnapshot().devicePresence?.get(desktopId)).toEqual({ online: true, sharing: true });
  const reader = await connectReader(pair, onTestFinished);
  const finished = vi.fn();
  const closing = controller.setSharing(false).then(finished);
  onTestFinished(() => { release(); releaseReceipt(); });
  await expect.poll(() => remove.mock.calls).toEqual([["first"]]);
  const first = pending();
  expect(first).toMatchObject({ targetDeviceId: desktopId, reason: "sharing_disabled", attempts: 1 });
  expect(entries.has("first")).toBe(true);
  expect(recording).not.toHaveBeenCalled();
  expect(acknowledged).not.toHaveBeenCalled();
  expect(finished).not.toHaveBeenCalled();
  release();
  await expect.poll(() => recording.mock.calls.length).toBe(1);
  expect(entries.has("first")).toBe(false);
  expect(receipts()).toEqual([]);
  expect(pending()).toEqual(first);
  expect(acknowledged).not.toHaveBeenCalled();
  expect(finished).not.toHaveBeenCalled();
  releaseReceipt();
  await closing;
  expect(acknowledged.mock.calls).toEqual([[first?.withdrawalId, 1, first?.withdrawalId]]);
  expect(receipts()).toEqual([{ deviceId: controllerId, withdrawalId: first?.withdrawalId }]);
  expect(pending()).toBeUndefined();
  await expect.poll(() => reader.state).not.toBe("connected");

  await controller.setSharing(true);
  await restore("second");
  await connectReader(pair, onTestFinished);
  remove.mockRejectedValueOnce(new Error("queue write failed"));
  await controller.setSharing(false);
  expect(failures).toEqual(["cancelQueuedByPrincipal:consent_withdrawn"]);
  expect(entries.get("second")).toEqual(owner);
  expect(acknowledged).toHaveBeenCalledTimes(1);
  expect(receipts()).toHaveLength(1);
  const retry = pending();
  expect(retry).toMatchObject({ targetDeviceId: desktopId, attempts: 1 });
  expect(retry?.withdrawalId).not.toBe(first?.withdrawalId);

  await expect.poll(pending, { timeout: 10_000 }).toBeUndefined();
  expect(acknowledged.mock.calls).toEqual([
    [first?.withdrawalId, 1, first?.withdrawalId],
    [retry?.withdrawalId, 2, retry?.withdrawalId],
    [retry?.withdrawalId, 3, retry?.withdrawalId],
  ]);
  expect(receipts()).toEqual([
    { deviceId: controllerId, withdrawalId: first?.withdrawalId },
    { deviceId: controllerId, withdrawalId: retry?.withdrawalId },
  ]);
  expect(hosts.flatMap(({ cancel }) => cancel.mock.calls)).toEqual(Array(3).fill([subject, "consent_withdrawn", relayScope]));
  expect(remove.mock.calls).toEqual([["first"], ["second"], ["second"]]);
  const remaining = ["unrelated", "legacy", "other-chain", "newer"];
  expect([...entries.keys()]).toEqual(remaining);
  expect(pair.bridge.agentHost.queueEntries("held").map(({ turn }) => turn.id)).toEqual(remaining);
  expect(JSON.stringify(pair.bridge.queue.list("held"))).not.toContain(relayScope);
  for (const { abort } of hosts) expect(abort).not.toHaveBeenCalled();
  expect(controller.getSnapshot().sharingEnabled).toBe(false);
  await controller.setSharing(true);
  await connectReader(pair, onTestFinished);
}, 60_000);

it("discovers and opens a read-only Desktop session, then clears it across logout and revocation", async ({ onTestFinished }) => {
  const { relay, desktop, desktopId, controller, controllerId, bridge, desktopStore, controllerStore, failures } =
    await authorizedPair(onTestFinished, "desktop");
  const router = createBackendRouter();
  const source = createRelayHostSource({ router, clientInfo: { name: "desktop", version: "1" }, emit() {}, log() {} });
  const off = controller.onChange(() => source.sync(controller));
  onTestFinished(async () => { off(); await source.close(); });
  const key = `relay-${desktopId}`;
  const id = `remote:${key}:${session.id}`;
  const routed = () => router.resolveBackend(IPC.invoke.sessionGet, [{ id }]);
  source.sync(controller);
  expect(source.list()).toEqual([]);
  await controller.setSharing(true);
  await expect.poll(() => source.list()).toMatchObject([{ hostKey: key, transport: "relay", connected: false }]);
  await desktop.setSharing(true);
  const ready = async () => {
    await expect.poll(() => source.list()[0]?.connected, { timeout: 5000 }).toBe(true);
    expect(source.summaries()).toMatchObject([{ id, capabilities: { canPrompt: false, canStop: false, canRefresh: true } }]);
    expect(await source.sessions(key)).toMatchObject([{ id, title: session.title }]);
    expect(await router.route(IPC.invoke.sessionGet, [{ id }])).toMatchObject({
      remote: true, value: { session: { id, messages: [message], capabilities: { canUseTerminal: false, canReadWorkspace: false } } },
    });
    await expect.poll(() => bridge.agentHost.hub.subscriptionCount()).toBe(1);
    await expect(router.route(IPC.invoke.agentPrompt, [{ sessionId: id, text: "no" }])).rejects.toMatchObject({ errorCode: "CAPABILITY_UNAVAILABLE" });
  };
  await ready();
  await desktop.setSharing(false);
  await expect.poll(() => source.list()[0]?.connected).toBe(false);
  await expect.poll(() => bridge.agentHost.hub.subscriptionCount()).toBe(0);
  expect(routed()).toBeNull();
  expect(source.summaries()).toEqual([]);
  await desktop.setSharing(true);
  await ready();
  await controller.signOut();
  expect(failures).toEqual([]);
  expect(desktopStore.peek()?.withdrawals?.[0]?.received).toMatchObject([{ deviceId: controllerId }]);
  expect(controllerStore.peek()?.withdrawals?.[0]?.pending ?? []).toEqual([]);
  expect(source.list()).toEqual([]);
  expect(routed()).toBeNull();
  await controller.signIn({ email: "reader@example.com", password: TEST_PASSWORD });
  expect(controller.getSnapshot().sharingEnabled).toBe(false);
  expect(source.list()).toEqual([]);
  await controller.setSharing(true);
  await ready();
  await desktop.removeDevice(controllerId);
  await expect.poll(routed).toBeNull();
  // The frozen relay clock must reach its next blocked-device sweep.
  relay.advance(1_000);
  await expect.poll(() => controller.getSnapshot().state, { timeout: 5000 }).toBe("removed");
  await expect.poll(() => source.list(), { timeout: 5000 }).toEqual([]);
  expect(routed()).toBeNull();
  expect(source.summaries()).toEqual([]);
}, 60_000);

type AuthorizedPair = Awaited<ReturnType<typeof authorizedPair>>;

async function sharingPair(
  onTestFinished: TestContext["onTestFinished"], reader: "android" | "desktop", allowDecisions?: () => boolean,
) {
  const runtime = runtimeFixture();
  const pair = await authorizedPair(onTestFinished, reader, undefined, runtime, allowDecisions);
  const { desktop, desktopId, controller } = pair;
  if (reader === "desktop") await controller.setSharing(true);
  await desktop.setSharing(true);
  await expect.poll(() => desktop.getSnapshot().relayHostReady).toBe(true);
  await expect.poll(() => controller.getSnapshot().devicePresence?.get(desktopId)).toEqual({ online: true, sharing: true });
  return { pair, runtime };
}

async function connectController(pair: AuthorizedPair, onTestFinished: TestContext["onTestFinished"]) {
  const client = new RacpClient({
    transport: pair.controller.transportFactory(pair.desktopId),
    client: { name: pair.reader, version: "2" }, relayControl: true, reconnect: { enabled: false },
  });
  onTestFinished(() => client.close());
  const init = await client.connect();
  expect(init.principal.subject).toBe(`relay:${pair.desktop.getSnapshot().accountId}:${pair.controllerId}`);
  expect([...init.principal.roles].sort()).toEqual(["controller", "viewer"]);
  expect(init.capabilities).toMatchObject({ relayText: true, relayStop: true, turnQueue: true, queueResume: true });
  return client;
}

function prompt(key: string, admission = "reject_if_busy") {
  return {
    sessionId: session.id, admission, idempotencyKey: key, input: { text: `Send ${key}`, messageId: `message-${key}` },
    context: { requestId: `request-${key}` },
  };
}

async function decisionClient(pair: AuthorizedPair, onTestFinished: TestContext["onTestFinished"], relayControl = true) {
  const client = new RacpClient({
    transport: pair.controller.transportFactory(pair.desktopId),
    client: { name: pair.reader, version: "3" }, relayControl, relayDecisions: true, reconnect: { enabled: false },
  });
  onTestFinished(() => client.close());
  const init = await client.connect();
  return { client, init };
}

function pendingDecisions(pair: AuthorizedPair, turnId: string, key: string) {
  const target = { sessionId: session.id, turnId };
  const approvalId = `permission-${key}`;
  const inputId = `question-${key}`;
  pair.bridge.ingest({ ...target, ts: Date.now(), event: {
    type: "tool_permission_request",
    request: {
      sessionId: session.id, requestId: approvalId, toolCallId: `tool-${key}`, toolName: "Read",
      argsPreview: { path: "notes.txt" }, risk: "high", reason: "Needs confirmation",
    },
  } });
  pair.bridge.ingest({ ...target, ts: Date.now(), event: {
    type: "asktool_request",
    request: {
      sessionId: session.id, requestId: inputId, toolCallId: `ask-${key}`,
      questions: [{ question: "Format?", options: ["Text", "Markdown"] }],
    },
  } });
  return {
    approval: { ...target, approvalId, decision: "allow-once", context: { requestId: `approve-${key}` } },
    input: { ...target, inputId, answers: [["Markdown"]], context: { requestId: `answer-${key}` } },
  };
}

it("denies relay decisions by default even to a controller requesting both capabilities", async ({ onTestFinished }) => {
  const { pair, runtime } = await sharingPair(onTestFinished, "android");
  const { client, init } = await decisionClient(pair, onTestFinished);
  expect(init.principal.roles).toContain("controller");
  expect(init.principal.roles).not.toContain("approver");
  expect(init.capabilities.relayApprovals).not.toBe(true);
  expect(init.capabilities.relayInputs).not.toBe(true);
  const { turn } = await client.request<{ turn: RacpTurn }>("turn/start", prompt("local-only"));
  const { approval, input } = pendingDecisions(pair, turn.id, "local-only");
  await expect(client.request("approval/respond", approval)).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(client.request("input/respond", input)).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(runtime.invoke).not.toHaveBeenCalled();
}, 60_000);

it("delivers bound relay decisions once through the Desktop bridge and rechecks consent before each write", async ({ onTestFinished }) => {
  let allowed = true;
  const { pair, runtime } = await sharingPair(onTestFinished, "android", () => allowed);
  const viewer = await decisionClient(pair, onTestFinished, false);
  expect(viewer.init.principal.roles).toEqual(["viewer"]);
  expect(viewer.init.capabilities.relayApprovals).not.toBe(true);
  expect(viewer.init.capabilities.relayInputs).not.toBe(true);
  await viewer.client.close();
  const controller = await connectController(pair, onTestFinished);
  const { turn } = await controller.request<{ turn: RacpTurn }>("turn/start", prompt("decisions"));
  const { approval, input } = pendingDecisions(pair, turn.id, "first");
  await expect(controller.request("approval/respond", approval)).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(controller.request("input/respond", input)).rejects.toMatchObject({ code: "FORBIDDEN" });
  await controller.close();

  const { client, init } = await decisionClient(pair, onTestFinished);
  expect(init.principal.roles).toContain("approver");
  expect(init.capabilities).toMatchObject({ relayApprovals: true, relayInputs: true, serverRequests: false });
  await expect(client.request("session/attach", { sessionId: session.id })).resolves.toMatchObject({
    snapshot: {
      pendingApprovals: [{ id: approval.approvalId, turnId: turn.id, allowedDecisions: ["allow-once", "allow-session", "deny"] }],
      pendingInputs: [{ id: input.inputId, turnId: turn.id }],
    },
  });
  for (const [method, params] of [["approval/respond", approval], ["input/respond", input]] as const) {
    await expect(client.request(method, { ...params, sessionId: "other" })).rejects.toThrow();
    await expect(client.request(method, { ...params, turnId: "stale" })).rejects.toThrow();
    await expect(client.request(method, { ...params, permissionMode: "auto" })).rejects.toThrow();
  }
  await expect(client.request("approval/respond", { ...approval, decision: "approve" })).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(runtime.invoke).not.toHaveBeenCalled();
  await expect(client.request("approval/respond", approval)).resolves.toMatchObject({ status: "resolved" });
  await expect(client.request("input/respond", input)).resolves.toMatchObject({ status: "resolved" });
  await expect(client.request("approval/respond", approval)).rejects.toThrow();
  await expect(client.request("input/respond", input)).rejects.toThrow();
  const next = pendingDecisions(pair, turn.id, "next");
  await expect(client.request("approval/respond", { ...next.approval, decision: "deny" })).resolves.toMatchObject({ status: "resolved" });
  const grant = { ...pendingDecisions(pair, turn.id, "chat").approval, decision: "allow-session" };
  await expect(client.request("approval/respond", grant)).resolves.toMatchObject({ status: "resolved", decision: "allow-session" });
  await expect(client.request("approval/respond", grant)).rejects.toMatchObject({ code: "FORBIDDEN" });
  const last = pendingDecisions(pair, turn.id, "last");
  allowed = false;
  await expect(client.request("approval/respond", { ...last.approval, decision: "allow-session" })).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(client.request("input/respond", last.input)).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(runtime.invoke.mock.calls).toEqual([
    [IPC.invoke.toolResolvePermission, [{ requestId: approval.approvalId, decision: "allow-once" }]],
    [IPC.invoke.askToolResolve, [{ sessionId: session.id, requestId: input.inputId, answers: input.answers }]],
    [IPC.invoke.toolResolvePermission, [{ requestId: next.approval.approvalId, decision: "deny" }]],
    [IPC.invoke.toolResolvePermission, [{ requestId: grant.approvalId, decision: "allow-session" }]],
  ]);
}, 60_000);

it("admits Android text once, stops the named turn and resumes a restored relay queue only on request", async ({ onTestFinished }) => {
  const { pair, runtime } = await sharingPair(onTestFinished, "android");
  const client = await connectController(pair, onTestFinished);
  const first = prompt("first");
  const result = await client.request<{ accepted: boolean; turn: RacpTurn }>("turn/start", first);
  expect(result).toMatchObject({ accepted: true, turn: { id: "runtime-1", sessionId: session.id } });
  await expect(client.request("turn/start", { ...first, context: { requestId: "retry" } })).resolves.toMatchObject({ turn: { id: result.turn.id } });
  await expect(client.request("turn/start", { ...first, input: { text: "different" } })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  await expect(client.request("turn/start", prompt("busy"))).rejects.toMatchObject({ code: "AGENT_BUSY" });
  expect(runtime.deliverPrompt).toHaveBeenCalledWith(expect.objectContaining({
    sessionId: session.id, content: first.input.text, messageId: first.input.messageId, permissionMode: "ask",
  }), ACCOUNT_DEVICE_DELIVERY);
  const next = prompt("next", "queue");
  const { turn } = await client.request<{ turn: RacpTurn }>("turn/start", next);
  expect(turn.status).toBe("queued");
  await expect(client.request("turn/start", next)).resolves.toMatchObject({ turn: { id: turn.id, status: "queued" } });
  const subject = `relay:${pair.desktop.getSnapshot().accountId}:${pair.controllerId}`;
  const scope = pair.control.relayScopeForPrincipal(subject);
  expect(scope).toMatch(/^[0-9a-f]{64}$/);
  expect([...runtime.rows.values()]).toMatchObject([{ id: turn.id, principal: subject, relayScope: scope }]);
  expect(JSON.stringify(turn)).not.toContain(scope);
  await expect(client.request("turn/stop", { sessionId: session.id, turnId: "not-running" })).rejects.toThrow();
  expect(runtime.invoke).not.toHaveBeenCalled();
  await expect(client.request("turn/stop", { sessionId: session.id, turnId: result.turn.id })).resolves.toMatchObject({
    turn: { id: result.turn.id },
  });
  expect(runtime.invoke.mock.calls).toEqual([[IPC.invoke.agentStop, [{ sessionId: session.id, turnId: result.turn.id }]]]);
  await client.close();
  await pair.restartBridge();
  const restored = await connectController(pair, onTestFinished);
  await expect(restored.request("session/attach", { sessionId: session.id })).resolves.toMatchObject({
    snapshot: { queuedTurns: [{ id: turn.id }] },
  });
  await expect(restored.request("turn/start", next)).resolves.toMatchObject({ turn: { id: turn.id, status: "queued" } });
  expect(runtime.deliverPrompt).toHaveBeenCalledTimes(1);
  await expect(restored.resumeQueue(session.id)).resolves.toMatchObject({ released: true, queued: 1 });
  await expect.poll(() => runtime.rows.size).toBe(0);
  expect(runtime.deliverPrompt).toHaveBeenCalledTimes(2);
  expect(runtime.deliverPrompt).toHaveBeenLastCalledWith(expect.objectContaining({ content: next.input.text }), ACCOUNT_DEVICE_DELIVERY);
  await expect(restored.resumeQueue(session.id)).resolves.toMatchObject({ released: false, queued: 0 });
  expect(pair.failures).toEqual([]);
}, 60_000);

it("denies sensitive writes even to an opted-in Android controller and revokes its active and queued work", async ({ onTestFinished }) => {
  const { pair, runtime } = await sharingPair(onTestFinished, "android");
  const { desktop, controllerId, desktopId, controller } = pair;
  const client = await connectController(pair, onTestFinished);
  // `turn/prioritize` is checked against RelayTurnStopParams (sessionId + turnId,
  // no extras) before any permission decision, so its fixture has to be complete:
  // a schema failure answers INVALID_ARGUMENT and never reaches the denial.
  for (const [method, params] of [
    ["session/create", { sessionId: session.id }], ["session/configure", { sessionId: session.id }],
    ["session/delete", { sessionId: session.id }], ["approval/respond", { sessionId: session.id }],
    ["input/respond", { sessionId: session.id }], ["attachment/create", { sessionId: session.id }],
    ["terminal/open", { sessionId: session.id }], ["turn/interrupt", { sessionId: session.id }],
    ["turn/cancel", { sessionId: session.id }],
    ["turn/prioritize", { sessionId: "remote:other:x", turnId: "turn_1" }],
  ] as const) {
    await expect(client.request(method, params), method).rejects.toMatchObject({ code: "FORBIDDEN" });
  }
  const start = prompt("invalid");
  for (const request of [
    { ...start, idempotencyKey: undefined }, { ...start, input: { text: "   " } },
    { ...start, admission: "steer" }, { ...start, input: { text: "x", attachments: [] } },
    { ...start, input: { text: "x", sessionMessageId: "private" } }, { ...start, sessionId: "remote:other:x" },
  ]) await expect(client.request("turn/start", request)).rejects.toThrow();
  await expect(client.request("queue/resume", { sessionId: session.id, force: true })).rejects.toThrow();
  expect(runtime.deliverPrompt).not.toHaveBeenCalled();
  const { turn } = await client.request<{ turn: RacpTurn }>("turn/start", prompt("running"));
  await expect(client.request("turn/stop", { turnId: turn.id })).rejects.toThrow();
  await expect(client.request("turn/stop", { sessionId: "other", turnId: turn.id })).rejects.toThrow();
  await expect(client.request("turn/stop", { sessionId: session.id, turnId: turn.id, force: true })).rejects.toThrow();
  expect(runtime.invoke).not.toHaveBeenCalled();
  await client.request("turn/start", prompt("waiting", "queue"));
  expect(runtime.rows.size).toBe(1);
  await desktop.removeDevice(controllerId);
  await expect.poll(() => client.state).not.toBe("connected");
  await expect.poll(() => runtime.rows.size).toBe(0);
  await expect.poll(() => runtime.invoke.mock.calls).toEqual([[IPC.invoke.agentAbort, [{ sessionId: session.id, turnId: turn.id }]]]);
  expect(desktop.canControlThisHost(controllerId)).toBe(false);
  pair.relay.advance(1_000);
  await expect.poll(() => controller.getSnapshot().state, { timeout: 5000 }).toBe("removed");
  await expect(controller.transportFactory(desktopId)()).rejects.toMatchObject({ code: "PEER_OFFLINE" });
  expect(runtime.deliverPrompt).toHaveBeenCalledTimes(1);
  expect(pair.failures).toEqual([]);
}, 60_000);

it("routes a second Desktop's prompt, queue and targeted stop through IPC without granting reverse control", async ({ onTestFinished }) => {
  const { pair, runtime } = await sharingPair(onTestFinished, "desktop");
  const { desktop, controller, desktopId, controllerId } = pair;
  await expect.poll(() => desktop.getSnapshot().devicePresence?.get(controllerId)).toEqual({ online: true, sharing: true });
  await expect(desktop.transportFactory(controllerId)()).rejects.toMatchObject({ code: "PEER_UNTRUSTED" });
  const router = createBackendRouter();
  const source = createRelayHostSource({ router, clientInfo: { name: "desktop", version: "2" }, emit() {}, log() {} });
  const off = controller.onChange(() => source.sync(controller));
  onTestFinished(async () => { off(); await source.close(); });
  source.sync(controller);
  const sessionId = `remote:relay-${desktopId}:${session.id}`;
  await expect.poll(() => source.list()[0]?.connected, { timeout: 5000 }).toBe(true);
  expect(source.summaries()).toMatchObject([{ id: sessionId, capabilities: { canPrompt: true, canStop: true, canUseTerminal: false } }]);
  const send = () => router.route(IPC.invoke.agentPrompt, [{ sessionId, content: "Desktop text", messageId: "m2", idempotencyKey: "desktop" }]);
  const sent = await send();
  expect(sent).toMatchObject({ remote: true, value: { accepted: true, turnId: "runtime-1" } });
  expect(await send()).toEqual(sent);
  expect(runtime.deliverPrompt).toHaveBeenCalledTimes(1);
  expect(runtime.deliverPrompt).toHaveBeenCalledWith(expect.objectContaining({ sessionId: session.id, content: "Desktop text" }), ACCOUNT_DEVICE_DELIVERY);
  const enqueue = () => router.route(IPC.invoke.agentQueuePush, [{ sessionId, content: "Desktop next", idempotencyKey: "desktop-next" }]);
  const queued = await enqueue();
  expect(queued).toMatchObject({ remote: true, value: { sessionId, content: "Desktop next" } });
  const [id] = runtime.rows.keys();
  expect(id).toBeTruthy();
  expect(await enqueue()).toMatchObject({ remote: true, value: { id } });
  expect(runtime.rows.size).toBe(1);
  await expect(router.route(IPC.invoke.agentQueueResume, [{ sessionId }])).resolves.toMatchObject({
    remote: true, value: { released: false, queued: 1 },
  });
  expect(await router.route(IPC.invoke.agentStop, [{ sessionId, turnId: "runtime-1" }])).toMatchObject({ remote: true, value: { requested: true } });
  expect(runtime.invoke.mock.calls).toEqual([[IPC.invoke.agentStop, [{ sessionId: session.id, turnId: "runtime-1" }]]]);
  pair.bridge.endTurn(session.id, "runtime-1", "completed");
  await expect.poll(() => runtime.rows.size).toBe(0);
  expect(runtime.deliverPrompt).toHaveBeenLastCalledWith(expect.objectContaining({ content: "Desktop next" }), ACCOUNT_DEVICE_DELIVERY);
  await desktop.setSharing(false);
  await expect.poll(() => router.resolveBackend(IPC.invoke.agentPrompt, [{ sessionId }])).toBeNull();
  expect(runtime.deliverPrompt).toHaveBeenCalledTimes(2);
}, 60_000);

it("keeps a legacy client read-only even on a control-capable host", async ({ onTestFinished }) => {
  const { pair, runtime } = await sharingPair(onTestFinished, "android");
  const viewer = await connectReader(pair, onTestFinished);
  await expect(viewer.request("turn/start", prompt("legacy"))).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(viewer.request("turn/stop", { sessionId: session.id, turnId: "unknown" })).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(viewer.request("queue/resume", { sessionId: session.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(runtime.deliverPrompt).not.toHaveBeenCalled();
  expect(runtime.invoke).not.toHaveBeenCalled();
}, 60_000);

// Exercise the server's write policy, not just the mobile facade.
async function connectReader(pair: AuthorizedPair, onTestFinished: TestContext["onTestFinished"]) {
  const client = new RacpClient({
    transport: pair.controller.transportFactory(pair.desktopId),
    client: { name: pair.reader, version: "1" },
    reconnect: { enabled: false },
  });
  onTestFinished(() => client.close());
  const init = await client.connect();
  expect(init.principal.roles).toEqual(["viewer"]);
  expect(init.principal.subject).toBe(`relay:${pair.desktop.getSnapshot().accountId}:${pair.controllerId}`);
  await expect(client.request("session/list")).resolves.toMatchObject({ sessions: [session] });
  await expect(client.request("session/attach", { sessionId: session.id })).resolves.toMatchObject({
    role: "viewer", snapshot: { session, items: [{ content: message }] },
  });
  await expect(client.request("turn/start", {
    sessionId: session.id, input: { text: "run" }, context: { requestId: "write" },
  })).rejects.toMatchObject({ code: "FORBIDDEN" });
  return client;
}

async function readThenRemove(pair: AuthorizedPair, onTestFinished: TestContext["onTestFinished"]) {
  const { relay, desktop, desktopId, controller, controllerId } = pair;
  const client = await connectReader(pair, onTestFinished);

  await desktop.removeDevice(controllerId);
  expect(desktop.canControlThisHost(controllerId)).toBe(false);
  await expect.poll(() => client.state).not.toBe("connected");
  // The relay checks blocked devices on a one-second sweep; its test clock is frozen.
  relay.advance(1_000);
  await expect.poll(() => controller.getSnapshot().state, { timeout: 5_000 }).toBe("removed");
  await expect(controller.transportFactory(desktopId)()).rejects.toMatchObject({ code: "PEER_OFFLINE" });
}
