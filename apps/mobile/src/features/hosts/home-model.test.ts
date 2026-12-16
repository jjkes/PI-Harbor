import type { RacpPolicy, RacpProjectWorkspace, RacpSession, RacpSessionStatus } from "@pi-harbor/shared";
import { describe, expect, it } from "vitest";

import type { HostProjectInventory, HostSessions } from "./connections";
import {
  DEFAULT_VISIBLE_PROJECT_SESSIONS,
  homeModel,
  permissionForNewSession,
  permissionLabelKey,
  projectOptions,
  taskProjectNodes,
  visibleProjectSessions,
} from "./home-model";

/*
 * A-04, A-05 and A-06 (android app design §5.1, §5.2): what is waiting comes
 * first, recent sessions are newest first and capped, one Host's sessions nest
 * as project → workspace → session with a recent batch, and a new session never
 * asks for more permission than the Host allows.
 */

function session(id: string, status: RacpSessionStatus, updatedAt: string, title = id): RacpSession {
  return {
    id,
    title,
    mode: "agent",
    status,
    planningState: "inactive",
    permissionMode: "ask",
    queuedTurnIds: [],
    revision: 1,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt,
  };
}

function host(deviceId: string, sessions: RacpSession[], overrides: Partial<HostSessions> = {}): HostSessions {
  return {
    target: { deviceId, hostId: `host-${deviceId}`, label: `Host ${deviceId}`, online: true },
    state: "connected",
    sessions,
    failureKey: null,
    ...overrides,
  };
}

describe("A-04, the home model", () => {
  it("puts sessions the Host is waiting on first, newest first", () => {
    const model = homeModel([
      host("mac", [
        session("a", "idle", "2026-12-01T10:00:00.000Z"),
        session("b", "waiting_permission", "2026-12-01T09:00:00.000Z"),
        session("c", "waiting_permission", "2026-12-01T11:00:00.000Z"),
      ]),
    ]);

    expect(model.attention.map((row) => row.session.id)).toEqual(["c", "b"]);
    expect(model.recent.map((row) => row.session.id)).toEqual(["a"]);
  });

  it("keeps the Host on every row so A-04 can open the right one", () => {
    const model = homeModel([host("mac", [session("a", "idle", "2026-12-01T10:00:00.000Z")])]);
    expect(model.recent[0]).toMatchObject({ hostDeviceId: "mac", hostLabel: "Host mac" });
  });

  it("caps the recent list but never the attention list", () => {
    const many = Array.from({ length: 12 }, (_, index) =>
      session(`s${index}`, "idle", `2026-12-01T${String(10 + index).padStart(2, "0")}:00:00.000Z`),
    );
    const waiting = Array.from({ length: 3 }, (_, index) =>
      session(`w${index}`, "waiting_permission", `2026-12-01T0${index}:00:00.000Z`),
    );

    const model = homeModel([host("mac", [...many, ...waiting])], 5);

    expect(model.recent).toHaveLength(5);
    expect(model.attention).toHaveLength(3);
    // Newest of the twelve first.
    expect(model.recent[0]?.session.id).toBe("s11");
  });

  it("hides archived sessions from attention, recent and the Host count", () => {
    const archived = { ...session("gone", "waiting_permission", "2026-12-01T12:00:00.000Z"), archived: true };
    const model = homeModel([host("mac", [session("live", "idle", "2026-12-01T10:00:00.000Z"), archived])]);

    expect(model.attention).toHaveLength(0);
    expect(model.recent.map((row) => row.session.id)).toEqual(["live"]);
    expect(model.hosts[0]?.sessionCount).toBe(1);
  });

  it("reports a Host that could not be listed without dropping its sessions", () => {
    const model = homeModel([
      host("mac", [session("a", "idle", "2026-12-01T10:00:00.000Z")], {
        failureKey: "mobile.hosts.unreachable",
      }),
    ]);
    expect(model.hosts[0]).toMatchObject({ failureKey: "mobile.hosts.unreachable", sessionCount: 1 });
  });

  it("treats an errored link as offline even when presence says online", () => {
    const model = homeModel([host("mac", [], { state: "error" })]);
    expect(model.hosts[0]?.online).toBe(false);
  });

  it("says the account has no Host yet, which is A-04's empty state", () => {
    expect(homeModel([]).hasHosts).toBe(false);
  });
});

function inProject(
  entry: RacpSession,
  projectId: string | undefined,
  workspaceLabel?: string,
  workspace?: { id: string; name?: string },
): RacpSession {
  return {
    ...entry,
    ...(projectId ? { projectId } : {}),
    ...(workspaceLabel ? { workspaceLabel } : {}),
    ...(workspace ? { workspaceId: workspace.id } : {}),
    ...(workspace?.name ? { workspaceName: workspace.name } : {}),
  };
}

function workspace(id: string, name: string, branch: string, updatedAt: string): RacpProjectWorkspace {
  return {
    id,
    name,
    relativePath: `../${id}`,
    branch,
    status: "active",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt,
  };
}

describe("A-05, one Host's sessions", () => {
  it("nests inventory projects and workspaces around their sessions", () => {
    const inventory: HostProjectInventory[] = [
      {
        project: { id: "p2", label: "Beta", archived: false },
        workspaces: [],
      },
      {
        project: { id: "p1", label: "Alpha", archived: false },
        workspaces: [
          workspace("w-empty", "feature-work", "feature/x", "2026-12-01T09:00:00.000Z"),
          workspace("w-main", "main-work", "main", "2026-12-01T07:00:00.000Z"),
        ],
      },
      {
        project: { id: "p-empty", label: "Empty project", archived: false },
        workspaces: [workspace("w-idle", "idle-work", "main", "2026-12-01T06:00:00.000Z")],
      },
    ];
    const nodes = taskProjectNodes(
      [
        inProject(session("old", "idle", "2026-12-01T08:00:00.000Z"), "p1", "Alpha", { id: "w-main", name: "main-work" }),
        inProject(session("new", "idle", "2026-12-02T08:00:00.000Z"), "p1", "Alpha", { id: "w-main", name: "main-work" }),
        inProject(session("beta", "idle", "2026-12-03T08:00:00.000Z"), "p2", "Beta"),
        session("loose", "idle", "2026-12-04T08:00:00.000Z"),
        { ...inProject(session("gone", "idle", "2026-12-09T08:00:00.000Z"), "p1", "Alpha", { id: "w-main" }), archived: true },
      ],
      inventory,
    );

    expect(nodes.map((node) => [node.key, node.label, node.sessions.map((entry) => entry.id)])).toEqual([
      ["project:p2", "Beta", ["beta"]],
      ["project:p1", "Alpha", []],
      ["project:p-empty", "Empty project", []],
      ["standalone", null, ["loose"]],
    ]);
    expect(nodes[1]?.workspaces.map((entry) => [entry.workspaceId, entry.name, entry.sessions.map((s) => s.id)])).toEqual([
      ["w-main", "main-work", ["new", "old"]],
      ["w-empty", "feature-work", []],
    ]);
    expect(nodes[2]?.workspaces.map((entry) => entry.name)).toEqual(["idle-work"]);
  });

  it("falls back to project/workspace labels when an older Host has no inventory", () => {
    const nodes = taskProjectNodes([
      inProject(session("old", "idle", "2026-12-01T08:00:00.000Z"), "p1", "Alpha", { id: "w1", name: "Work" }),
      inProject(session("beta", "idle", "2026-12-03T08:00:00.000Z"), "p2", "Beta"),
      session("loose", "idle", "2026-12-04T08:00:00.000Z"),
      inProject(session("label-only", "idle", "2026-12-01T05:00:00.000Z"), undefined, "Gamma"),
    ]);

    expect(nodes.map((node) => [node.key, node.label, node.sessions.map((entry) => entry.id)])).toEqual([
      ["project:p2", "Beta", ["beta"]],
      ["project:p1", "Alpha", []],
      ["workspace:Gamma", "Gamma", ["label-only"]],
      ["standalone", null, ["loose"]],
    ]);
    expect(nodes[1]?.workspaces.map((entry) => [entry.name, entry.sessions.map((s) => s.id)])).toEqual([
      ["Work", ["old"]],
    ]);
  });

  it("shows a recent batch per project/workspace and loads the rest on demand", () => {
    const sessions = Array.from({ length: DEFAULT_VISIBLE_PROJECT_SESSIONS + 3 }, (_, index) =>
      inProject(
        session(`s${String(index).padStart(2, "0")}`, "idle", `2026-12-01T${String(10 + index)}:00:00.000Z`),
        "p1",
        "Alpha",
      ));
    const [project] = taskProjectNodes(sessions);
    if (project === undefined) throw new Error("expected a project node");
    const batch = visibleProjectSessions(project, false);
    expect(batch.visible).toHaveLength(DEFAULT_VISIBLE_PROJECT_SESSIONS);
    expect(batch.hidden).toBe(3);
    expect(batch.visible[0]?.id).toBe("s12");
    const all = visibleProjectSessions(project, true);
    expect(all.hidden).toBe(0);
    expect(all.visible).toHaveLength(DEFAULT_VISIBLE_PROJECT_SESSIONS + 3);
  });
});

describe("A-06, a new session", () => {
  it("asks for exactly the Host's remote ceiling", () => {
    const policy: RacpPolicy = {
      remoteMaxPermissionMode: "accept-edits",
      applyCeilingToPairedDevices: false,
      approvalLifetimeMs: 1_800_000,
    };
    expect(permissionForNewSession(policy)).toBe("accept-edits");
  });

  it("falls back to asking every time when the Host has not been asked yet", () => {
    expect(permissionForNewSession(null)).toBe("ask");
    expect(permissionLabelKey("ask")).toBe("mobile.sessions.permissionAsk");
  });

  it("does not offer an archived project", () => {
    const projects = [
      { id: "p1", label: "Live", archived: false },
      { id: "p2", label: "Old", archived: true },
    ];
    expect(projectOptions(projects).map((project) => project.id)).toEqual(["p1"]);
  });
});
