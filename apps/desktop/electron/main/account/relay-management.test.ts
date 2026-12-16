import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentHost, SessionSummary } from "@pi-harbor/agent-host";
import type { HostRpc, HostSessionRecord } from "@pi-harbor/host-runtime";
import { RacpError } from "@pi-harbor/shared";
import { createRelayManagement } from "./relay-management.ts";

const PROJECT_PATH = "/repo/alpha";
const WORKSPACE: Record<string, unknown> = {
  id: "w1",
  projectPath: PROJECT_PATH,
  name: "feature",
  relativePath: ".pi/worktree/feature",
  branch: "feature/x",
  sourceRemote: "origin",
  sourceBranch: "main",
  createdBranch: true,
  status: "active",
  setupStatus: "ok",
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
};

type Call = { readonly method: string; readonly params?: Record<string, unknown> };

function hostError(code: string): Error {
  return Object.assign(new Error(`host failed: ${code}`), { data: { errorCode: code } });
}

function harness(options: {
  readonly sessions?: Record<string, HostSessionRecord>;
  readonly onCall?: (call: Call) => unknown;
  readonly busy?: (sessionId: string) => boolean;
  readonly active?: Record<string, string>;
  readonly queued?: Record<string, string[]>;
  readonly team?: Record<string, unknown>;
} = {}) {
  const calls: Call[] = [];
  const changes: { readonly kind: "created" | "archived" | "team"; readonly sessionId: string }[] = [];
  const pushes: string[] = [];
  const teams: Record<string, Record<string, unknown>> = {};
  if (options.team && typeof options.team.sessionId === "string") {
    teams[options.team.sessionId] = structuredClone(options.team);
  }
  const sessions = options.sessions ?? {};
  const host: HostRpc = {
    async call<T>(method: string, params?: Record<string, unknown>): Promise<T> {
      const call = { method, ...(params === undefined ? {} : { params }) };
      calls.push(call);
      const handled = options.onCall?.(call);
      if (handled !== undefined) return handled as T;
      if (method === "projects.list") {
        return {
          projects: [
            { id: 1, path: PROJECT_PATH, name: "Alpha" },
            { id: 2, path: "remote-project:abc", name: "Remote" },
            { id: 3, path: "/repo/beta", name: "" },
          ],
        } as T;
      }
      if (method === "projectWorkspace.list") return { workspaces: [WORKSPACE] } as T;
      if (method === "projectWorkspace.probe") {
        return { available: true, remotes: ["origin"], defaultRemote: "origin", message: PROJECT_PATH } as T;
      }
      if (method === "projectWorkspace.branches") {
        return {
          remote: "origin", remotes: ["origin"], branches: ["main", "feature/x"], defaultBranch: "main",
          lastUsedBranch: "main", fetched: params?.refresh === true, lastFetchedAt: 1234.9,
          warning: { errorCode: "WORKSPACE_FETCH_FAILED", message: `could not fetch ${PROJECT_PATH}` },
        } as T;
      }
      if (method === "projectWorkspace.create") return { workspace: { ...WORKSPACE, id: "w-new", name: params?.name } } as T;
      if (method === "session.get") {
        const id = String(params?.id ?? "");
        return { session: sessions[id] ?? null } as T;
      }
      if (method === "session.create") {
        return { session: { ...sessions.created, id: "created" } } as T;
      }
      if (method === "session.configure") return { ok: true } as T;
      if (method === "agents.list") {
        return { subagents: [
          { id: "Custom-Role", enabled: true },
          { id: "disabled-role", enabled: false },
        ] } as T;
      }
      if (method === "agents.disabledBuiltins") return { disabled: ["ui-designer"] } as T;
      if (method === "session.team.get") {
        const id = String(params?.sessionId ?? "");
        return (teams[id] ?? { sessionId: id, enabled: false, members: [], revision: 0 }) as T;
      }
      if (method === "session.team.set") {
        const id = String(params?.sessionId ?? "");
        const current = teams[id] ?? { sessionId: id, enabled: false, members: [], revision: 0 };
        if (current.revision !== params?.expectedRevision) throw hostError("TEAM_REVISION_STALE");
        const next = {
          ...current,
          enabled: params?.enabled === true,
          ...(params?.members !== undefined ? { members: params.members } : {}),
          revision: Number(current.revision ?? 0) + 1,
        };
        teams[id] = next;
        return next as T;
      }
      if (method === "session.archive") {
        const id = String(params?.id ?? "");
        const current = sessions[id];
        if (current) sessions[id] = { ...current, archived: true };
        return { session: current ? { ...current, archived: true } : null } as T;
      }
      throw new Error(`unexpected host call: ${method}`);
    },
  };
  const agentHost = {
    describeSession(summary: SessionSummary) {
      return {
        ...summary,
        ...(options.active?.[summary.id] ? { activeTurnId: options.active[summary.id] } : {}),
        queuedTurnIds: options.queued?.[summary.id] ?? [],
      };
    },
  } as unknown as AgentHost;
  const management = createRelayManagement({
    getHost: () => host,
    agentHost,
    pushDelegationLaunch: async (sessionId) => { pushes.push(sessionId); },
    onSessionChange: (change) => changes.push(change),
    ...(options.busy ? { isSessionBusy: options.busy } : {}),
  });
  return { calls, changes, pushes, management };
}

async function rejectsWith(
  operation: Promise<unknown>,
  code: string,
  detailCode?: string,
): Promise<void> {
  await assert.rejects(operation, (error: unknown) => {
    assert.ok(error instanceof RacpError, `expected RacpError, got ${String(error)}`);
    assert.equal(error.code, code);
    if (detailCode !== undefined) assert.deepEqual(error.details, { code: detailCode });
    return true;
  });
}

test("relay project catalog exposes local projects with safe labels only", async () => {
  const { calls, management } = harness();
  const projects = await management.projects.list();
  assert.deepEqual(projects, [
    { id: "1", label: "Alpha", archived: false },
    { id: "3", label: "beta", archived: false },
  ]);
  assert.deepEqual(calls.map((call) => call.method), ["projects.list"]);
  await rejectsWith(management.projects.register("/tmp/ignored"), "FORBIDDEN");
  await rejectsWith(management.projects.browse(), "FORBIDDEN");
});

test("relay project workspace ports resolve project paths on the Host and strip them from replies", async () => {
  const { calls, management } = harness();
  const workspaces = await management.projectWorkspaces.list("1");
  assert.deepEqual(workspaces, [{
    id: "w1", name: "feature", relativePath: ".pi/worktree/feature", branch: "feature/x",
    status: "active", setupStatus: "ok",
    createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
  }]);
  assert.equal("projectPath" in (workspaces[0] ?? {}), false);
  assert.equal(JSON.stringify(workspaces).includes(PROJECT_PATH), false);
  assert.deepEqual(calls.at(-1), {
    method: "projectWorkspace.list",
    params: { projectPath: PROJECT_PATH },
  });

  const probe = await management.projectWorkspaces.probe("1");
  assert.deepEqual(probe, { available: true, remotes: ["origin"], defaultRemote: "origin" });
  assert.deepEqual(calls.at(-1), {
    method: "projectWorkspace.probe",
    params: { projectPath: PROJECT_PATH },
  });

  const branches = await management.projectWorkspaces.branches("1", { remote: "origin", refresh: true });
  assert.deepEqual(branches, {
    remote: "origin", remotes: ["origin"], branches: ["main", "feature/x"], defaultBranch: "main",
    lastUsedBranch: "main", fetched: true, lastFetchedAt: 1234, warning: { errorCode: "WORKSPACE_FETCH_FAILED" },
  });
  assert.equal(JSON.stringify(branches).includes(PROJECT_PATH), false);
  assert.deepEqual(calls.at(-1), {
    method: "projectWorkspace.branches",
    params: { projectPath: PROJECT_PATH, remote: "origin", refresh: true },
  });

  const created = await management.projectWorkspaces.create("1", {
    name: " new-work ", sourceBranch: "main", createBranch: true, newBranch: "feature/new",
  });
  assert.deepEqual(created, {
    id: "w-new", name: "new-work", relativePath: ".pi/worktree/feature", branch: "feature/x",
    status: "active", setupStatus: "ok",
    createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
  });
  assert.equal(JSON.stringify(created).includes(PROJECT_PATH), false);
  assert.deepEqual(calls.at(-1), {
    method: "projectWorkspace.create",
    params: {
      projectPath: PROJECT_PATH, name: "new-work", sourceBranch: "main",
      createBranch: true, newBranch: "feature/new",
    },
  });

  await rejectsWith(management.projectWorkspaces.list("remote"), "NOT_FOUND");
  await rejectsWith(management.projectWorkspaces.create("1", { name: "", sourceBranch: "main" }), "INVALID_ARGUMENT");
  await rejectsWith(management.projectWorkspaces.create("1", {
    name: "new-work", sourceBranch: "main", createBranch: true,
  }), "INVALID_ARGUMENT");
});

test("relay project workspace errors keep the Host code but drop its raw message path", async () => {
  const { management } = harness({
    onCall: (call) => {
      if (call.method === "projectWorkspace.create") {
        throw Object.assign(hostError("WORKSPACE_BRANCH_IN_USE"), {
          message: `branch is in use at ${PROJECT_PATH}`,
        });
      }
      if (call.method === "projectWorkspace.probe") {
        return { available: false, errorCode: "WORKTREE_NOT_GIT", message: `not git: ${PROJECT_PATH}` };
      }
      if (call.method === "projectWorkspace.list") throw hostError("INTERNAL");
      return undefined;
    },
  });
  await assert.rejects(
    management.projectWorkspaces.create("1", { name: "new-work", sourceBranch: "main" }),
    (error: unknown) => {
      assert.ok(error instanceof RacpError);
      assert.equal(error.code, "CONFLICT");
      assert.deepEqual(error.details, { code: "WORKSPACE_BRANCH_IN_USE" });
      assert.equal(error.message.includes(PROJECT_PATH), false);
      return true;
    },
  );
  assert.deepEqual(await management.projectWorkspaces.probe("1"), {
    available: false, errorCode: "WORKTREE_NOT_GIT",
  });
  await rejectsWith(management.projectWorkspaces.list("1"), "INTERNAL");
});

test("relay session creation validates the project and workspace before calling the Host", async () => {
  const sessions: Record<string, HostSessionRecord> = {
    created: {
      id: "created", title: "", projectId: 1, projectPath: PROJECT_PATH, workspaceId: "w1",
      workspaceName: "feature", archived: false, mode: "plan", permissionMode: "accept-edits",
      planningState: "inactive", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
    },
  };
  const { calls, changes, management } = harness({ sessions });
  const summary = await management.sessions.create(
    { projectId: "1", workspaceId: "w1", mode: "plan", permissionMode: "accept-edits" },
    { subject: "relay:account:phone", roles: ["controller"] },
  );
  assert.equal(summary.id, "created");
  assert.equal(summary.projectId, "1");
  assert.equal(summary.workspaceId, "w1");
  assert.equal(summary.workspaceName, "feature");
  assert.equal(summary.workspaceLabel, "alpha");
  assert.equal(summary.archived, undefined);
  assert.deepEqual(calls.find((call) => call.method === "session.create")?.params, {
    projectPath: PROJECT_PATH, workspaceId: "w1", mode: "plan",
  });
  assert.deepEqual(calls.find((call) => call.method === "session.configure")?.params, {
    id: "created", mode: "plan", permissionMode: "accept-edits",
  });
  assert.deepEqual(calls.find((call) => call.method === "session.get")?.params, {
    id: "created", messageLimit: 1,
  });
  assert.deepEqual(changes, [{ kind: "created", sessionId: "created" }]);

  await rejectsWith(management.sessions.create({ projectId: "missing" }, { subject: "p", roles: ["controller"] }), "NOT_FOUND");
  await rejectsWith(
    management.sessions.create({ projectId: "1", workspaceId: "other" }, { subject: "p", roles: ["controller"] }),
    "NOT_FOUND",
  );
  const creating = harness({
    onCall: (call) => call.method === "projectWorkspace.list"
      ? { workspaces: [{ ...WORKSPACE, status: "creating" }] }
      : undefined,
  });
  await rejectsWith(
    creating.management.sessions.create(
      { projectId: "1", workspaceId: "w1" },
      { subject: "p", roles: ["controller"] },
    ),
    "CONFLICT",
    "WORKSPACE_NOT_READY",
  );
  assert.equal(creating.calls.some((call) => call.method === "session.create"), false);
});

test("relay session creation maps Host failures without exposing an internal message", async () => {
  const { management } = harness({
    sessions: {},
    onCall: (call) => {
      if (call.method === "session.create") throw hostError("WORKSPACE_NAME_EXISTS");
      return undefined;
    },
  });
  await rejectsWith(
    management.sessions.create({ projectId: "1" }, { subject: "p", roles: ["controller"] }),
    "CONFLICT",
    "WORKSPACE_NAME_EXISTS",
  );
});

test("relay session archival refuses busy sessions and native/remote ids", async () => {
  const sessions: Record<string, HostSessionRecord> = {
    idle: { id: "idle", title: "Idle", archived: false },
    active: { id: "active", title: "Active", archived: false },
    queued: { id: "queued", title: "Queued", archived: false },
    runtimeBusy: { id: "runtimeBusy", title: "Busy", archived: false },
    native: { id: "native-pi:1", title: "Native", archived: false },
    remote: { id: "remote:other:1", title: "Remote", archived: false },
  };
  const { calls, changes, management } = harness({
    sessions,
    active: { active: "turn-1" },
    queued: { queued: ["turn-2"] },
    busy: (sessionId) => sessionId === "runtimeBusy",
  });
  await rejectsWith(management.sessions.archive("active"), "CONFLICT");
  await rejectsWith(management.sessions.archive("queued"), "CONFLICT");
  await rejectsWith(management.sessions.archive("runtimeBusy"), "CONFLICT");
  await rejectsWith(management.sessions.archive("native-pi:1"), "FORBIDDEN");
  await rejectsWith(management.sessions.archive("remote:other:1"), "FORBIDDEN");
  assert.equal(calls.some((call) => call.method === "session.archive"), false);

  const archived = await management.sessions.archive("idle");
  assert.equal(archived.id, "idle");
  assert.equal(archived.archived, true);
  assert.deepEqual(calls.find((call) => call.method === "session.archive")?.params, { id: "idle" });
  assert.deepEqual(changes, [{ kind: "archived", sessionId: "idle" }]);
  // Repeated archive is idempotent and still returns the hidden session.
  assert.equal((await management.sessions.archive("idle")).archived, true);
  await rejectsWith(management.sessions.archive("missing"), "NOT_FOUND");
  assert.deepEqual(changes, [
    { kind: "archived", sessionId: "idle" },
    { kind: "archived", sessionId: "idle" },
  ]);
});

test("relay session archival maps a missing Host session to NOT_FOUND", async () => {
  const sessions: Record<string, HostSessionRecord> = {
    gone: { id: "gone", title: "Gone", archived: false },
  };
  const { management } = harness({
    sessions,
    onCall: (call) => {
      if (call.method === "session.archive") throw hostError("SESSION_NOT_FOUND");
      return undefined;
    },
  });
  await rejectsWith(management.sessions.archive("gone"), "NOT_FOUND", "SESSION_NOT_FOUND");
});

test("relay team catalog reads a safe roster and seeds enabled definitions on first enable", async () => {
  const { calls, changes, pushes, management } = harness({
    team: {
      sessionId: "s1", enabled: false, revision: 0, reviewGate: true, qaGate: false,
      members: [],
      internalPath: "/secret/team.json",
    },
  });
  assert.deepEqual(await management.sessionTeam.get("s1"), {
    sessionId: "s1", enabled: false, reviewGate: true, members: [], revision: 0,
  });

  const enabled = await management.sessionTeam.configure("s1", { expectedRevision: 0, enabled: true });
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.revision, 1);
  const memberNames = enabled.members.map((member) => member.agent);
  assert.equal(memberNames[0], "custom-role");
  assert.equal(memberNames.includes("disabled-role"), false);
  assert.equal(memberNames.includes("explorer"), true);
  assert.equal(memberNames.includes("code-reviewer"), true);
  assert.equal(memberNames.includes("ui-designer"), false);
  assert.equal(new Set(memberNames).size, memberNames.length);
  const setCall = calls.find((call) => call.method === "session.team.set");
  assert.deepEqual(setCall?.params, {
    sessionId: "s1", expectedRevision: 0, enabled: true, members: enabled.members,
  });
  assert.deepEqual(pushes, ["s1"]);
  assert.deepEqual(changes, [{ kind: "team", sessionId: "s1" }]);

  const disabled = await management.sessionTeam.configure("s1", { expectedRevision: 1, enabled: false });
  assert.equal(disabled.enabled, false);
  assert.deepEqual(disabled.members, enabled.members, "turning Team off keeps the roster");
  assert.equal(calls.filter((call) => call.method === "agents.list").length, 1, "only first enable seeds");
});

test("relay team configuration strips unsafe fields and maps stale revisions without leaking host messages", async () => {
  const { management } = harness({
    team: {
      sessionId: "s1", enabled: true, revision: 4,
      members: [{
        agent: "explorer", enabled: false, tools: ["Read"], thinkingLevel: "high",
        model: { providerId: "p", modelId: "m" }, path: "/secret/agent.md",
      }],
      rosterPath: "/secret/roster.json",
    },
  });
  const team = await management.sessionTeam.get("s1");
  assert.deepEqual(team, {
    sessionId: "s1", enabled: true, revision: 4,
    members: [{ agent: "explorer", enabled: false, tools: ["Read"], thinkingLevel: "high", model: { providerId: "p", modelId: "m" } }],
  });
  assert.equal(JSON.stringify(team).includes("/secret"), false);

  const stale = harness({
    onCall: (call) => {
      if (call.method === "session.team.set") {
        throw Object.assign(hostError("TEAM_REVISION_STALE"), { message: "stale at /secret/path" });
      }
      return undefined;
    },
  });
  await assert.rejects(
    stale.management.sessionTeam.configure("s1", { expectedRevision: 0, enabled: true }),
    (error: unknown) => {
      assert.ok(error instanceof RacpError);
      assert.equal(error.code, "CONFLICT");
      assert.deepEqual(error.details, { code: "TEAM_REVISION_STALE" });
      assert.equal(error.message.includes("/secret/path"), false);
      return true;
    },
  );
  await rejectsWith(management.sessionTeam.get("native-pi:1"), "FORBIDDEN");
  await rejectsWith(management.sessionTeam.configure("remote:other:1", { expectedRevision: 0, enabled: true }), "FORBIDDEN");
});
