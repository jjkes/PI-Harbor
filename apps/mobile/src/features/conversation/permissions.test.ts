import type { RacpEventEnvelope, RacpSessionSnapshot } from "@pi-harbor/shared";
import { describe, expect, it, vi } from "vitest";

import type { RelayControls } from "../hosts/host-link";
import {
  allowedPermissionModes, conversationPermission, permissionOf,
} from "./permissions";

const createdAt = "2026-12-01T00:00:00.000Z";
const snapshot: RacpSessionSnapshot = {
  session: {
    id: "s", title: "Test", mode: "agent", status: "idle", permissionMode: "ask",
    planningState: "inactive", queuedTurnIds: [], revision: 1, createdAt, updatedAt: createdAt,
  },
  items: [], activeItems: [], pendingApprovals: [], pendingInputs: [], queuedTurns: [], hasMoreHistory: false,
  cursor: { epoch: "e", sequence: 0 }, revision: 1, generatedAt: createdAt,
};

function controls(overrides: Partial<RelayControls> = {}): RelayControls {
  return {
    turnQueue: true,
    relayModels: false,
    relayPermissionMode: true,
    startTurn: vi.fn(async () => { throw new Error("unused"); }),
    configurePermission: vi.fn(async (sessionId, permissionMode) => ({
      id: sessionId, title: "Test", mode: "agent", status: "idle", planningState: "inactive",
      permissionMode, queuedTurnIds: [], revision: 2, createdAt, updatedAt: createdAt,
    })),
    ...overrides,
  } as RelayControls;
}

const policy = (remoteMaxPermissionMode: "ask" | "accept-edits" | "auto") => ({
  remoteMaxPermissionMode, applyCeilingToPairedDevices: false, approvalLifetimeMs: 120_000,
});

describe("permission helpers", () => {
  it("offers only modes at or below the Host ceiling", () => {
    expect(allowedPermissionModes("ask")).toEqual(["ask"]);
    expect(allowedPermissionModes("accept-edits")).toEqual(["ask", "accept-edits"]);
    expect(allowedPermissionModes("auto")).toEqual(["ask", "accept-edits", "auto"]);
    expect(allowedPermissionModes(null)).toEqual(["ask"]);
    expect(permissionOf({ permissionMode: "accept-edits" })).toBe("accept-edits");
    expect(permissionOf({ permissionMode: "bogus" })).toBeNull();
  });
});

describe("conversation permission controller", () => {
  it("stays read-only without the negotiated relayPermissionMode grant", async () => {
    const grant = controls({ relayPermissionMode: false, configurePermission: undefined });
    const publish = vi.fn();
    const permission = conversationPermission(snapshot, grant, policy("auto"), () => true, publish);
    expect(permission.view()).toMatchObject({ configurable: false, current: "ask", allowedModes: ["ask", "accept-edits", "auto"] });
    await permission.view().select("auto");
    expect(grant.configurePermission).toBeUndefined();
    expect(publish).not.toHaveBeenCalled();
  });

  it("selects within the ceiling, ignores unsafe choices and follows session.changed", async () => {
    const grant = controls();
    const publish = vi.fn();
    const permission = conversationPermission(snapshot, grant, policy("accept-edits"), () => true, publish);
    await permission.view().select("auto");
    expect(grant.configurePermission).not.toHaveBeenCalled();
    await permission.view().select("ask");
    expect(grant.configurePermission).not.toHaveBeenCalled();
    await permission.view().select("accept-edits");
    expect(grant.configurePermission).toHaveBeenCalledWith("s", "accept-edits");
    expect(permission.view().current).toBe("accept-edits");
    expect(permission.view().pending).toBe(false);

    const changed: RacpEventEnvelope = {
      eventId: "e", scope: "session", sessionId: "s", kind: "session.changed", revision: 3, occurredAt: createdAt,
      epoch: "e", sequence: 1, payload: { session: { id: "s", permissionMode: "ask" } },
    };
    expect(permission.event(changed)).toBe(true);
    expect(permission.view().current).toBe("ask");
    expect(permission.event(changed)).toBe(false);
    expect(permission.event({ ...changed, sessionId: "other" })).toBe(false);
    expect(permission.event({ ...changed, kind: "session.created" })).toBe(false);
  });

  it("reports a failed change without losing the current mode", async () => {
    const grant = controls({ configurePermission: vi.fn(async () => { throw new Error("host refused"); }) });
    const permission = conversationPermission(snapshot, grant, policy("auto"), () => true, vi.fn());
    await permission.view().select("auto");
    expect(permission.view().failed).toBe(true);
    expect(permission.view().current).toBe("ask");
    expect(permission.view().pending).toBe(false);
  });
});
