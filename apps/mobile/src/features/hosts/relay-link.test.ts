import type { ClientTransport } from "@pi-harbor/racp/client";
import { expect, it, vi } from "vitest";
import { type ConversationView, watchConversation } from "../conversation/reader";
import { HOST_UNREACHABLE_KEY, HostConnections } from "./connections";
import { homeModel } from "./home-model";
import { relayHostLinkFactory } from "./relay-link";

const target = { deviceId: "desktop", hostId: "host", label: "Desktop", online: true };

function relay(hostId?: string) {
  const methods: string[] = [];
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  let disconnect: () => void;
  const session = { id: "s", title: "Existing session", status: "idle" };
  const results: Record<string, unknown> = {
    "connection/initialize": { server: { hostId }, policy: {} },
    "session/list": { sessions: [session] },
    "session/attach": { snapshot: { session, items: [], activeItems: [], cursor: { epoch: "e", sequence: 0 } } },
    "events/subscribe": { subscriptionId: "sub", replayComplete: true },
    "events/unsubscribe": {},
  };
  let receive: (frame: string) => void;
  const close = vi.fn();
  const transport: ClientTransport = {
    onMessage(handler) { receive = handler; },
    onClose(handler) { disconnect = () => handler({ code: 1006, reason: "offline" }); },
    onError: vi.fn(),
    close,
    send(frame) {
      const { id, method, params } = JSON.parse(frame);
      if (id === undefined) return;
      methods.push(method);
      calls.push({ method, params });
      if (results[method] === null) return;
      receive(JSON.stringify({ jsonrpc: "2.0", id, result: results[method] }));
    },
  };
  const transportFactory = vi.fn((_deviceId: string) => async () => transport);
  const create = relayHostLinkFactory({ transportFactory });
  return { registry: new HostConnections({ create }), methods, calls, results, close, transportFactory,
    drop: () => disconnect() };
}

it("opens a listed conversation read-only and drops the route when sharing stops", async () => {
  const { registry, methods, close, transportFactory } = relay(target.hostId);
  expect(relayHostLinkFactory(null)(target)).toBeNull();
  await registry.sync([{ ...target, online: false }]);
  await registry.refresh();
  expect(transportFactory).not.toHaveBeenCalled();
  await registry.sync([target]);
  await registry.refresh();
  expect(transportFactory).toHaveBeenCalledWith(target.deviceId);
  const row = homeModel(registry.view()).recent[0];
  if (!row) throw new Error("No listed session");
  const publish = vi.fn();
  const link = registry.link(row.hostDeviceId);
  expect(link).not.toHaveProperty("createSession");
  expect(link).not.toHaveProperty("startTurn");
  expect(link?.controls).toBeNull();
  const stop = watchConversation(link, row.session.id, publish);
  await vi.waitFor(() => expect(publish).toHaveBeenCalledWith(expect.objectContaining({ status: "ready", title: "Existing session" })));
  stop();
  await registry.sync([]);
  expect(methods).toEqual(["connection/initialize", "session/list", "session/attach", "events/subscribe", "events/unsubscribe"]);
  expect(close).toHaveBeenCalled();
  expect(registry.view()).toEqual([]);
});

it.each([undefined, "wrong"])("rejects an unpinned server hostId (%s) before listing", async (id) => {
  const { registry, methods, close } = relay(id);
  await registry.sync([target]);
  const state = vi.fn();
  registry.link(target.deviceId)?.onStateChange(state);
  await registry.refresh();
  expect(state).not.toHaveBeenCalledWith("connected");
  expect(methods).toEqual(["connection/initialize"]);
  expect(close).toHaveBeenCalled();
  expect(registry.view()[0]?.failureKey).toBe(HOST_UNREACHABLE_KEY);
  await registry.dispose();
});

const capabilities = { relayText: true, turnQueue: true, relayStop: true, queueResume: true };
const controller = { server: { hostId: "host" }, principal: { roles: ["controller"] }, capabilities };

async function connected(handshake: unknown = controller) {
  const f = relay("host");
  f.results["connection/initialize"] = handshake;
  await f.registry.sync([target]);
  await f.registry.refresh();
  const link = f.registry.link(target.deviceId);
  if (!link) throw new Error("Missing link");
  const views: ConversationView[] = [];
  const open = async () => {
    const leave = watchConversation(link, "s", (view) => views.push(view));
    await vi.waitFor(() => expect(views.at(-1)?.status).toBe("ready"));
    return leave;
  };
  const current = () => {
    const view = views.at(-1);
    if (view?.status !== "ready" || !view.controls) throw new Error("No controls");
    return view.controls;
  };
  return { ...f, link, views, current, open };
}

it("sends text once, queues when busy, and stops only the active turn in this session", async () => {
  const f = await connected();
  const leave = await f.open();
  expect(f.link).not.toHaveProperty("respondApproval");
  expect(f.link).not.toHaveProperty("respondInput");
  const turn = { id: "a", status: "running", sessionId: "s" };
  f.results["turn/start"] = { accepted: true, turn };
  f.current().edit("  ");
  await f.current().send();
  expect(f.methods).not.toContain("turn/start");
  f.current().edit("hi");
  await Promise.all([f.current().send(), f.current().send()]);
  expect(f.methods.filter(m => m === "turn/start")).toHaveLength(1);
  const first = f.calls.at(-1)?.params;
  expect(first).toMatchObject({ sessionId: "s", admission: "reject_if_busy", idempotencyKey: expect.any(String) });
  expect(first?.input).toEqual({ text: "hi", messageId: expect.stringMatching(/\S/) });
  expect(f.current()).toMatchObject({ draft: "", busy: true, canStop: true });
  f.results["turn/start"] = { accepted: true, turn: { ...turn, status: "queued", id: "b" } };
  f.current().edit("next");
  await f.current().send();
  expect(f.calls.at(-1)?.params.admission).toBe("queue");
  expect(f.calls.at(-1)?.params.idempotencyKey).not.toBe(first?.idempotencyKey);
  expect(f.current().queued).toBe(1);
  f.results["turn/stop"] = { turn };
  await f.current().stop();
  expect(f.calls.at(-1)).toEqual({ method: "turn/stop", params: { sessionId: "s", turnId: "a" } });
  leave();
  await f.registry.dispose();
});

it("never releases a held queue on attach, start or reconnect; only on explicit resume", async () => {
  const f = await connected();
  f.results["session/attach"] = { snapshot: { session: { id: "s", title: "Held", status: "idle", queuedTurnIds: ["q"] },
    items: [], activeItems: [], queueHeld: true, cursor: { epoch: "e", sequence: 0 } } };
  const leave = await f.open();
  expect(f.current()).toMatchObject({ held: true, queued: 1, canResume: true, canStop: false });
  expect(f.methods).not.toContain("queue/resume");
  f.results["queue/resume"] = { released: true, queued: 1 };
  await f.current().resume();
  expect(f.calls.at(-1)).toEqual({ method: "queue/resume", params: { sessionId: "s" } });
  expect(f.current().held).toBe(false);
  leave();
  await f.registry.dispose();
});

it.each([
  { ...controller, principal: { roles: ["viewer"] } },
  { ...controller, principal: { roles: "controller" } },
  { ...controller, capabilities: { turnQueue: true } },
  { ...controller, capabilities: { relayText: "true" } },
])("keeps unnegotiated routes read-only", async handshake => {
  const f = await connected(handshake);
  expect(f.link.controls).toBeNull();
  await f.registry.dispose();
});

it("preserves failed drafts, invalidates stale actions and never retries an uncertain send after reconnect", async () => {
  const f = await connected();
  const leave = await f.open();
  f.current().edit("private");
  f.results["turn/start"] = { accepted: false };
  await f.current().send();
  expect(f.current()).toMatchObject({ failed: true, draft: "private" });
  const stale = f.current();
  vi.useFakeTimers();
  try {
    f.results["turn/start"] = null;
    const pending = stale.send();
    f.results["connection/initialize"] = { ...controller, principal: { roles: ["viewer"] } };
    f.drop();
    await pending;
    await vi.advanceTimersByTimeAsync(501);
    expect(f.link.state).toBe("connected");
    expect(f.link.controls).toBeNull();
    expect(f.views.at(-1)?.status).toBe("offline");
    await stale.send();
    expect(f.methods.filter(m => m === "turn/start")).toHaveLength(2);
    expect(f.methods).not.toContain("queue/resume");
  } finally {
    vi.useRealTimers();
    leave();
    await f.registry.dispose();
  }
});

it("does not offer queue, stop or resume without their own negotiated capabilities", async () => {
  const f = await connected({ ...controller, capabilities: { relayText: true } });
  f.results["session/attach"] = { snapshot: { session: { id: "s", status: "running", activeTurnId: "a" },
    items: [], activeItems: [], queueHeld: true, cursor: { epoch: "e", sequence: 0 } } };
  const leave = await f.open();
  f.current().edit("hi");
  expect(f.current()).toMatchObject({ held: true, canResume: false, canStop: false, canSend: false });
  await Promise.all([f.current().send(), f.current().stop(), f.current().resume()]);
  expect(f.methods.at(-1)).toBe("events/subscribe");
  leave();
  await f.registry.dispose();
});

it("negotiates relayManage and exposes project, workspace and session management", async () => {
  const f = relay("host");
  const workspace = {
    id: "w1", name: "feature", relativePath: ".pi/worktree/feature", branch: "feature/x",
    status: "active", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
  };
  f.results["connection/initialize"] = {
    server: { hostId: "host" },
    principal: { roles: ["controller"] },
    capabilities: { relayText: true, relayManage: true },
  };
  f.results["project/list"] = { projects: [{ id: "p1", label: "Alpha", archived: false }] };
  f.results["projectWorkspace/list"] = { workspaces: [workspace] };
  f.results["projectWorkspace/probe"] = { available: true, remotes: ["origin"], defaultRemote: "origin" };
  f.results["projectWorkspace/branches"] = {
    remote: "origin", remotes: ["origin"], branches: ["main", "feature/x"], defaultBranch: "main",
    lastUsedBranch: null, fetched: false, lastFetchedAt: null, warning: null,
  };
  f.results["projectWorkspace/create"] = { workspace: { ...workspace, id: "w2", name: "new-work" } };
  f.results["session/create"] = { session: { id: "new-session", title: "" } };
  f.results["session/archive"] = { session: { id: "s", title: "Existing session" } };

  await f.registry.sync([target]);
  await f.registry.refresh();
  const link = f.registry.link(target.deviceId);
  const management = link?.management;
  expect(management).not.toBeNull();
  expect(f.calls[0]?.params).toMatchObject({ capabilities: { relayManage: true } });
  expect(f.registry.view()[0]?.projects).toEqual([
    { project: { id: "p1", label: "Alpha", archived: false }, workspaces: [workspace] },
  ]);
  expect(f.calls.find((call) => call.method === "projectWorkspace/list")?.params).toEqual({ projectId: "p1" });

  await management?.createSession({ projectId: "p1", workspaceId: "w1", mode: "plan", permissionMode: "accept-edits" });
  expect(f.calls.find((call) => call.method === "session/create")?.params).toEqual({
    projectId: "p1", workspaceId: "w1", mode: "plan", permissionMode: "accept-edits",
  });
  await management?.archiveSession("s");
  expect(f.calls.find((call) => call.method === "session/archive")?.params).toEqual({ sessionId: "s" });
  await expect(management?.probeProjectWorkspace("p1")).resolves.toEqual({
    available: true, remotes: ["origin"], defaultRemote: "origin",
  });
  await expect(management?.listProjectWorkspaceBranches("p1", { remote: "origin", refresh: true }))
    .resolves.toMatchObject({ remote: "origin", branches: ["main", "feature/x"] });
  expect(f.calls.find((call) => call.method === "projectWorkspace/branches")?.params).toEqual({
    projectId: "p1", remote: "origin", refresh: true,
  });
  await expect(management?.createProjectWorkspace({
    projectId: "p1", name: "new-work", sourceBranch: "main", createBranch: true, newBranch: "feature/new",
  })).resolves.toMatchObject({ id: "w2", name: "new-work" });
  expect(f.calls.find((call) => call.method === "projectWorkspace/create")?.params).toEqual({
    projectId: "p1", name: "new-work", sourceBranch: "main", createBranch: true, newBranch: "feature/new",
  });
});

it("does not expose management when the Host did not negotiate relayManage", async () => {
  const f = await connected();
  expect(f.link.capabilities?.relayManage).toBeUndefined();
  expect(f.link.management).toBeNull();
  await f.registry.dispose();
});

it("exposes Team read/toggle only when relayTeam rides on relayManage and validates the Host reply", async () => {
  const team = { sessionId: "s", enabled: false, revision: 2, members: [{ agent: "explorer" }] };
  const f = relay("host");
  f.results["connection/initialize"] = {
    server: { hostId: "host" }, principal: { roles: ["controller"] },
    capabilities: { relayText: true, relayManage: true, relayTeam: true },
  };
  f.results["project/list"] = { projects: [] };
  f.results["session/team"] = { team };
  f.results["session/configureTeam"] = { team: { ...team, enabled: true, revision: 3 } };
  await f.registry.sync([target]);
  await f.registry.refresh();
  const grant = f.registry.link(target.deviceId)?.controls;
  expect(grant?.relayTeam).toBe(true);
  await expect(grant?.getTeam?.("s")).resolves.toEqual(team);
  await expect(grant?.configureTeam?.("s", { expectedRevision: 2, enabled: true }))
    .resolves.toEqual({ ...team, enabled: true, revision: 3 });
  expect(f.calls.find((call) => call.method === "session/team")?.params).toEqual({ sessionId: "s" });
  expect(f.calls.find((call) => call.method === "session/configureTeam")?.params).toEqual({
    sessionId: "s", expectedRevision: 2, enabled: true,
  });
  f.results["session/team"] = { team: { ...team, sessionId: "other" } };
  await expect(grant?.getTeam?.("s")).rejects.toThrow("Invalid team configuration");
  f.results["session/team"] = { team: { ...team, members: [{ agent: "" }] } };
  await expect(grant?.getTeam?.("s")).rejects.toThrow("Invalid team configuration");
  await f.registry.dispose();

  const withoutManage = await connected({
    server: { hostId: "host" }, principal: { roles: ["controller"] },
    capabilities: { relayText: true, relayTeam: true },
  });
  const leavePlain = await withoutManage.open();
  expect(withoutManage.link.controls?.relayTeam).toBe(false);
  expect(withoutManage.link.controls?.getTeam).toBeUndefined();
  leavePlain();
  await withoutManage.registry.dispose();
});

it("does not retarget a stale Stop action when the next queued turn starts", async () => {
  const f = await connected();
  f.results["session/attach"] = { snapshot: { session: { id: "s", status: "running", activeTurnId: "a" },
    items: [], activeItems: [], cursor: { epoch: "e", sequence: 0 } } };
  const leave = await f.open();
  const stale = f.current();
  expect(stale.canStop).toBe(true);
  leave();
  f.results["session/attach"] = { snapshot: { session: { id: "s", status: "running", activeTurnId: "b" },
    items: [], activeItems: [], cursor: { epoch: "e", sequence: 1 } } };
  const close = await f.open();
  await stale.stop();
  expect(f.methods).not.toContain("turn/stop");
  f.results["turn/stop"] = { turn: { id: "b", sessionId: "s", status: "running" } };
  await f.current().stop();
  expect(f.calls.at(-1)?.params).toEqual({ sessionId: "s", turnId: "b" });
  close();
  await f.registry.dispose();
});
