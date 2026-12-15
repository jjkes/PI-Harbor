import type { RacpPolicy, RacpSession, RacpSessionStatus } from "@pi-harbor/shared";
import { describe, expect, it } from "vitest";

import type { HostSessions } from "./connections";
import {
  homeModel,
  permissionForNewSession,
  permissionLabelKey,
  projectOptions,
  sessionGroups,
} from "./home-model";

/*
 * A-04, A-05 and A-06 (android app design §5.1, §5.2): what is waiting comes
 * first, recent sessions are newest first and capped, one Host's sessions group by
 * status, and a new session never asks for more permission than the Host allows.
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

describe("A-05, one Host's sessions", () => {
  it("groups by status in a fixed order and drops empty groups", () => {
    const groups = sessionGroups([
      session("idle-1", "idle", "2026-12-01T10:00:00.000Z"),
      session("run-1", "running", "2026-12-01T09:00:00.000Z"),
      session("err-1", "error", "2026-12-01T08:00:00.000Z"),
      session("wait-1", "waiting_permission", "2026-12-01T07:00:00.000Z"),
    ]);

    expect(groups.map((group) => group.key)).toEqual(["running", "waiting", "idle", "ended"]);
    expect(groups.map((group) => group.labelKey)).toEqual([
      "mobile.sessions.running",
      "mobile.sessions.waiting",
      "mobile.sessions.idle",
      "mobile.sessions.ended",
    ]);
  });

  it("sorts inside a group by last activity", () => {
    const groups = sessionGroups([
      session("old", "idle", "2026-12-01T08:00:00.000Z"),
      session("new", "idle", "2026-12-02T08:00:00.000Z"),
    ]);
    expect(groups[0]?.sessions.map((entry) => entry.id)).toEqual(["new", "old"]);
  });

  it("puts a cancelled session in the ended group, not in its own", () => {
    const groups = sessionGroups([session("stop", "aborted", "2026-12-01T08:00:00.000Z")]);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.key).toBe("ended");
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
