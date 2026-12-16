import type { RacpProjectWorkspace, RacpSession } from "@pi-harbor/shared";
import { describe, expect, it, vi } from "vitest";

import { type ConnectedLink, HOST_UNREACHABLE_KEY, HostConnections, type HostTarget } from "./connections";
import type { HostManagement } from "./host-management";

/*
 * The phone's per-Host connections (android app design §5.1): one link per Host,
 * closed when the Host leaves the account's list, and a failed connect or listing
 * that stays visible instead of pretending the Host is empty.
 */

function session(id: string): RacpSession {
  return {
    id,
    title: id,
    mode: "agent",
    status: "idle",
    planningState: "inactive",
    permissionMode: "ask",
    queuedTurnIds: [],
    revision: 1,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
}

type FakeLink = ConnectedLink & { readonly closed: boolean; readonly connectAttempts: number };

function workspace(id: string, name: string): RacpProjectWorkspace {
  return {
    id,
    name,
    relativePath: `.pi/worktree/${name}`,
    branch: "main",
    status: "active",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
}

function fakeManagement(overrides: Partial<HostManagement> = {}): HostManagement {
  return {
    listProjects: vi.fn(async () => []),
    createSession: vi.fn(async () => { throw new Error("not used"); }),
    archiveSession: vi.fn(async () => { throw new Error("not used"); }),
    listProjectWorkspaces: vi.fn(async () => []),
    probeProjectWorkspace: vi.fn(async () => { throw new Error("not used"); }),
    listProjectWorkspaceBranches: vi.fn(async () => { throw new Error("not used"); }),
    createProjectWorkspace: vi.fn(async () => { throw new Error("not used"); }),
    ...overrides,
  };
}

function fakeLink(
  target: HostTarget,
  options: {
    readonly failConnect?: boolean;
    readonly failList?: boolean;
    readonly sessions?: RacpSession[];
    readonly management?: HostManagement;
  } = {},
): FakeLink {
  let state: ConnectedLink["state"] = "offline";
  let connectAttempts = 0;
  let closed = false;
  const link: FakeLink = {
    deviceId: target.deviceId,
    hostId: target.hostId,
    get state() {
      return state;
    },
    policy: null,
    ...(options.management ? { management: options.management } : {}),
    get closed() {
      return closed;
    },
    get connectAttempts() {
      return connectAttempts;
    },
    async connect() {
      connectAttempts += 1;
      if (options.failConnect === true) {
        state = "error";
        throw new Error("PEER_OFFLINE");
      }
      state = "connected";
    },
    async listSessions() {
      if (options.failList === true) throw new Error("HOST_DISCONNECTED");
      return options.sessions ?? [session(`${target.deviceId}-1`)];
    },
    async listProjects() {
      return [];
    },
    async close() {
      closed = true;
      state = "offline";
    },
  };
  return link;
}

const MAC: HostTarget = { deviceId: "mac", hostId: "host-mac", label: "MacBook", online: true };
const STUDIO: HostTarget = { deviceId: "studio", hostId: "host-studio", label: "Studio", online: false };

describe("HostConnections", () => {
  it("opens one link per Host and reports it before the first connect", async () => {
    const created: HostTarget[] = [];
    const connections = new HostConnections({
      create: (target) => {
        created.push(target);
        return fakeLink(target);
      },
    });

    await connections.sync([MAC, STUDIO]);

    expect(created.map((target) => target.deviceId)).toEqual(["mac", "studio"]);
    expect(connections.view().map((host) => host.state)).toEqual(["offline", "offline"]);
  });

  it("connects and lists each Host on refresh", async () => {
    const connections = new HostConnections({ create: (target) => fakeLink(target) });
    await connections.sync([MAC]);
    await connections.refresh();

    expect(connections.view()[0]).toMatchObject({
      state: "connected",
      failureKey: null,
      sessions: [expect.objectContaining({ id: "mac-1" })],
    });
  });

  it("keeps a Host that cannot be reached, with its failure, instead of dropping it", async () => {
    const connections = new HostConnections({ create: (target) => fakeLink(target, { failConnect: true }) });
    await connections.sync([MAC]);
    await connections.refresh();

    const host = connections.view()[0];
    expect(host?.failureKey).toBe(HOST_UNREACHABLE_KEY);
    expect(host?.target.label).toBe("MacBook");
  });

  it("marks a link that connects but cannot list as unreachable", async () => {
    const connections = new HostConnections({ create: (target) => fakeLink(target, { failList: true }) });
    await connections.sync([MAC]);
    await connections.refresh();

    expect(connections.view()[0]?.failureKey).toBe(HOST_UNREACHABLE_KEY);
  });

  it("reports a Host the factory refuses to build a link for", async () => {
    const connections = new HostConnections({ create: () => null });
    await connections.sync([MAC]);
    await connections.refresh();

    expect(connections.view()[0]).toMatchObject({ state: "offline", failureKey: HOST_UNREACHABLE_KEY });
  });

  it("closes the link of a Host that leaves the account's list", async () => {
    const links = new Map<string, FakeLink>();
    const connections = new HostConnections({
      create: (target) => {
        const link = fakeLink(target);
        links.set(target.deviceId, link);
        return link;
      },
    });

    await connections.sync([MAC, STUDIO]);
    await connections.sync([MAC]);

    expect(links.get("studio")?.closed).toBe(true);
    expect(links.get("mac")?.closed).toBe(false);
    expect(connections.view().map((host) => host.target.deviceId)).toEqual(["mac"]);
  });

  it("does not reconnect a Host that is already connected", async () => {
    const links = new Map<string, FakeLink>();
    const connections = new HostConnections({
      create: (target) => {
        const link = fakeLink(target);
        links.set(target.deviceId, link);
        return link;
      },
    });

    await connections.sync([MAC]);
    await connections.refresh();
    await connections.refresh();

    expect(links.get("mac")?.connectAttempts).toBe(1);
  });

  it("loads active projects and their workspaces only when management is negotiated", async () => {
    const management = fakeManagement({
      listProjects: vi.fn(async () => [
        { id: "p1", label: "Alpha", archived: false },
        { id: "p2", label: "Old", archived: true },
      ]),
      listProjectWorkspaces: vi.fn(async (projectId: string) =>
        projectId === "p1" ? [workspace("w1", "feature")] : []),
    });
    const connections = new HostConnections({ create: (target) => fakeLink(target, { management }) });
    await connections.sync([MAC]);
    await connections.refresh();

    expect(management.listProjects).toHaveBeenCalledOnce();
    expect(management.listProjectWorkspaces).toHaveBeenCalledWith("p1");
    expect(management.listProjectWorkspaces).not.toHaveBeenCalledWith("p2");
    expect(connections.view()[0]?.projects).toEqual([
      { project: { id: "p1", label: "Alpha", archived: false }, workspaces: [workspace("w1", "feature")] },
    ]);

    const readOnly = new HostConnections({ create: (target) => fakeLink(target) });
    await readOnly.sync([MAC]);
    await readOnly.refresh();
    expect(readOnly.view()[0]?.projects).toBeUndefined();
  });

  it("keeps a project when only its workspace listing fails", async () => {
    const management = fakeManagement({
      listProjects: vi.fn(async () => [
        { id: "ok", label: "OK", archived: false },
        { id: "broken", label: "Broken", archived: false },
      ]),
      listProjectWorkspaces: vi.fn(async (projectId: string) => {
        if (projectId === "broken") throw new Error("WORKSPACE_LIST_FAILED");
        return [workspace("w1", "feature")];
      }),
    });
    const connections = new HostConnections({ create: (target) => fakeLink(target, { management }) });
    await connections.sync([MAC]);
    await connections.refresh();

    expect(connections.view()[0]?.projects).toEqual([
      { project: { id: "ok", label: "OK", archived: false }, workspaces: [workspace("w1", "feature")] },
      { project: { id: "broken", label: "Broken", archived: false }, workspaces: [] },
    ]);
  });

  it("closes everything on dispose and stops accepting work", async () => {
    const links = new Map<string, FakeLink>();
    const connections = new HostConnections({
      create: (target) => {
        const link = fakeLink(target);
        links.set(target.deviceId, link);
        return link;
      },
    });

    await connections.sync([MAC]);
    await connections.dispose();

    expect(links.get("mac")?.closed).toBe(true);
    expect(connections.view()).toEqual([]);
    await connections.refresh();
    expect(connections.view()).toEqual([]);
  });
});
