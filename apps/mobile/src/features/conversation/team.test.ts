import type { RacpSessionSnapshot, RacpSessionTeam } from "@pi-harbor/shared";
import { describe, expect, it } from "vitest";

import type { RelayControls } from "../hosts/host-link";
import { conversationTeam } from "./team";

const snapshot = { session: { id: "s" } } as unknown as RacpSessionSnapshot;

function team(enabled: boolean, revision: number): RacpSessionTeam {
  return { sessionId: "s", enabled, revision, members: [{ agent: "explorer", thinkingLevel: "high" }] };
}

function grant(overrides: Partial<RelayControls> = {}): RelayControls {
  return {
    turnQueue: false,
    relayModels: false,
    relayPermissionMode: false,
    relayTeam: true,
    async startTurn() { throw new Error("unused"); },
    async getTeam() { return team(false, 2); },
    async configureTeam() { return team(true, 3); },
    ...overrides,
  };
}

describe("conversation Team state", () => {
  it("is absent without the relayTeam capability", () => {
    const manager = conversationTeam(snapshot, grant({ relayTeam: false }), () => true, () => {});
    expect(manager.view()).toBeNull();
  });

  it("loads the roster once and toggles under the Host revision", async () => {
    const configure: Parameters<NonNullable<RelayControls["configureTeam"]>>[] = [];
    let current = true;
    const published: (ReturnType<ReturnType<typeof conversationTeam>["view"]>)[] = [];
    const manager = conversationTeam(snapshot, grant({
      async configureTeam(sessionId, input) {
        configure.push([sessionId, input]);
        return team(true, 3);
      },
    }), () => current, () => published.push(manager.view()));
    expect(manager.view()).toMatchObject({ loading: false, enabled: false, members: [] });

    const loading = manager.load();
    expect(published.at(-1)).toMatchObject({ loading: true });
    await loading;
    expect(manager.view()).toMatchObject({
      loading: false, failed: false, enabled: false, revision: 2,
      members: [{ agent: "explorer", enabled: true, thinkingLevel: "high", model: null, toolCount: 0 }],
    });

    await manager.view()!.toggle();
    expect(configure).toEqual([["s", { expectedRevision: 2, enabled: true }]]);
    expect(manager.view()).toMatchObject({ enabled: true, revision: 3, failed: false, pending: false });

    // A late grant cleanup never publishes or applies a response after leaving.
    current = false;
    const late = manager.view()!.toggle();
    await late;
    expect(manager.view()?.enabled).toBe(true);
  });

  it("re-reads the revision after a conflict and reports the failed toggle", async () => {
    let reads = 0;
    const manager = conversationTeam(snapshot, grant({
      async getTeam() {
        reads += 1;
        return reads === 1 ? team(false, 2) : team(true, 4);
      },
      async configureTeam() {
        throw Object.assign(new Error("stale"), { code: "CONFLICT" });
      },
    }), () => true, () => {});
    await manager.load();
    await manager.view()!.toggle();
    expect(reads).toBe(2);
    expect(manager.view()).toMatchObject({
      enabled: true, revision: 4, failed: true, pending: false,
    });
  });

  it("retries a failed first read without keeping the failure banner", async () => {
    let fail = true;
    const manager = conversationTeam(snapshot, grant({
      async getTeam() {
        if (fail) throw new Error("offline");
        return team(false, 1);
      },
    }), () => true, () => {});
    await manager.load();
    expect(manager.view()).toMatchObject({ failed: true, loading: false, members: [] });
    fail = false;
    await manager.view()!.load();
    expect(manager.view()).toMatchObject({
      failed: false, loading: false, revision: 1, members: [{ agent: "explorer" }],
    });
  });
});
