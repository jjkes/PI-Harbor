import type { RacpEventEnvelope, RacpSessionSnapshot } from "@pi-harbor/shared";
import { describe, expect, it, vi } from "vitest";

import type { RelayControls } from "../hosts/host-link";
import {
  conversationModels, modelOptionsOf, modelPillLabel, selectionOf, shortModelName,
  thinkingLevelForSwitch, thinkingMenuLevels,
} from "./models";

const createdAt = "2026-12-01T00:00:00.000Z";
const snapshot: RacpSessionSnapshot = {
  session: {
    id: "s", title: "Test", mode: "agent", status: "idle", permissionMode: "ask",
    planningState: "inactive", queuedTurnIds: [], revision: 1, createdAt, updatedAt: createdAt,
    providerId: "p1", modelId: "m1", thinkingLevel: "off",
  },
  items: [], activeItems: [], pendingApprovals: [], pendingInputs: [], queuedTurns: [], hasMoreHistory: false,
  cursor: { epoch: "e", sequence: 0 }, revision: 1, generatedAt: createdAt,
};

const catalog = {
  providers: [{
    id: "p1", name: "Provider One",
    models: [
      { modelId: "m1", label: "Model One", reasoning: true, defaultThinkingLevel: "low", thinkingLevels: ["off", "low", "high"], contextWindow: 200_000 },
      { modelId: "m2", thinkingLevels: ["off"], contextWindow: 0 },
    ],
  }],
};

function controls(overrides: Partial<RelayControls> = {}): RelayControls {
  return {
    turnQueue: true,
    relayModels: true,
    startTurn: vi.fn(async () => { throw new Error("unused"); }),
    listModels: vi.fn(async () => catalog),
    configureModel: vi.fn(async (sessionId, input) => ({
      id: sessionId, title: "Test", mode: "agent", status: "idle", planningState: "inactive",
      permissionMode: "ask", queuedTurnIds: [], revision: 2, createdAt, updatedAt: createdAt,
      providerId: input.providerId, modelId: input.modelId, thinkingLevel: input.thinkingLevel ?? "off",
    })),
    ...overrides,
  } as RelayControls;
}

describe("model catalog helpers", () => {
  it("normalizes malformed catalog rows and drops unsafe levels", () => {
    expect(modelOptionsOf({
      providers: [
        { id: "p1", name: "Provider", models: [
          { modelId: "m1", label: "Alias", reasoning: true, defaultThinkingLevel: "bogus", thinkingLevels: ["high", "off", "bogus"], contextWindow: 1_000_000 },
          { modelId: "m1", thinkingLevels: ["off"] },
          { modelId: "", thinkingLevels: ["off"] },
        ] },
        { id: "", models: [{ modelId: "x", thinkingLevels: ["off"] }] },
        null,
      ],
    })).toEqual([{
      providerId: "p1", providerName: "Provider", modelId: "m1", label: "Alias", reasoning: true,
      defaultThinkingLevel: null, thinkingLevels: ["off", "high"], contextWindow: 1_000_000,
    }]);
    expect(modelOptionsOf(catalog).map((option) => option.contextWindow)).toEqual([200_000, null]);
    expect(modelOptionsOf(null)).toEqual([]);
  });

  it("derives a compact label and a safe thinking level for a switch", () => {
    expect(shortModelName("deepseek/deepseek-v4-pro")).toBe("V4 Pro");
    expect(shortModelName("claude-sonnet-4")).toBe("Claude Sonnet 4");
    expect(shortModelName("a/shared")).toBe("A/shared");
    expect(selectionOf({ providerId: "p1", modelId: "m1", thinkingLevel: "high" }))
      .toEqual({ providerId: "p1", modelId: "m1", thinkingLevel: "high" });
    expect(selectionOf({ providerId: "p1" })).toBeNull();
    const option = modelOptionsOf(catalog)[0]!;
    const second = modelOptionsOf(catalog)[1]!;
    expect(thinkingLevelForSwitch(option, { providerId: "p1", modelId: "m2", thinkingLevel: "high" })).toBe("high");
    expect(thinkingLevelForSwitch(second, { providerId: "p1", modelId: "m1", thinkingLevel: "high" })).toBe("off");
    expect(thinkingMenuLevels(option, null)).toEqual(["off", "low", "high"]);
    expect(thinkingMenuLevels(second, { providerId: "p1", modelId: "m2", thinkingLevel: "omit" })).toEqual(["off", "omit"]);
    expect(modelPillLabel({ current: { providerId: "p1", modelId: "m1", thinkingLevel: "off" }, options: modelOptionsOf(catalog) }))
      .toBe("Model One");
  });
});

describe("conversation model controller", () => {
  it("stays read-only without the negotiated relayModels grant", async () => {
    const grant = controls({ relayModels: false, listModels: undefined, configureModel: undefined });
    const publish = vi.fn();
    const model = conversationModels(snapshot, grant, () => true, publish);
    expect(model.view()).toMatchObject({ configurable: false, current: { providerId: "p1", modelId: "m1" } });
    await model.view().load();
    await model.view().select({ providerId: "p1", modelId: "m2" });
    expect(grant.listModels).toBeUndefined();
    expect(publish).not.toHaveBeenCalled();
  });

  it("loads once, selects a model and follows session.changed from another device", async () => {
    const grant = controls();
    const publish = vi.fn();
    const model = conversationModels(snapshot, grant, () => true, publish);
    expect(model.view().options).toBeNull();
    await model.view().load();
    await model.view().load();
    expect(grant.listModels).toHaveBeenCalledTimes(1);
    expect(model.view().options).toHaveLength(2);
    expect(model.view().failed).toBeNull();

    await model.view().select({ providerId: "p1", modelId: "m2", thinkingLevel: "off" });
    expect(grant.configureModel).toHaveBeenCalledWith("s", { providerId: "p1", modelId: "m2", thinkingLevel: "off" });
    expect(model.view().current).toEqual({ providerId: "p1", modelId: "m2", thinkingLevel: "off" });
    expect(model.view().pending).toBe(false);

    const changed: RacpEventEnvelope = {
      eventId: "e", scope: "session", sessionId: "s", kind: "session.changed", revision: 3, occurredAt: createdAt,
      epoch: "e", sequence: 1, payload: { session: { id: "s", providerId: "p1", modelId: "m1", thinkingLevel: "high" } },
    };
    expect(model.event(changed)).toBe(true);
    expect(model.view().current).toEqual({ providerId: "p1", modelId: "m1", thinkingLevel: "high" });
    expect(model.event(changed)).toBe(false);
    expect(model.event({ ...changed, sessionId: "other" })).toBe(false);
    expect(model.event({ ...changed, kind: "session.created", payload: { session: { id: "s", modelId: "m2" } } })).toBe(false);
  });

  it("validates selections against the catalog and reports failures without losing the selection", async () => {
    const grant = controls({ configureModel: vi.fn(async () => { throw new Error("host refused"); }) });
    const model = conversationModels(snapshot, grant, () => true, vi.fn());
    await model.view().load();
    await model.view().select({ providerId: "p1", modelId: "m1", thinkingLevel: "bogus" });
    expect(grant.configureModel).not.toHaveBeenCalled();
    await model.view().select({ providerId: "missing", modelId: "m1" });
    expect(grant.configureModel).not.toHaveBeenCalled();
    await model.view().select({ providerId: "p1", modelId: "m2", thinkingLevel: "high" });
    expect(grant.configureModel).not.toHaveBeenCalled();
    await model.view().select({ providerId: "p1", modelId: "m2" });
    expect(grant.configureModel).toHaveBeenCalledTimes(1);
    expect(model.view().failed).toBe("configure");
    expect(model.view().current).toEqual({ providerId: "p1", modelId: "m1", thinkingLevel: "off" });
  });

  it("ignores a load failure after leaving and reports a load failure", async () => {
    let active = true;
    const grant = controls({ listModels: vi.fn(async () => { throw new Error("offline"); }) });
    const model = conversationModels(snapshot, grant, () => active, vi.fn());
    await model.view().load();
    expect(model.view().failed).toBe("load");
    expect(model.view().options).toBeNull();

    const late: { resolve?: (value: typeof catalog) => void } = {};
    const slow = controls({ listModels: vi.fn(() => new Promise<typeof catalog>((resolve) => { late.resolve = resolve; })) });
    const other = conversationModels(snapshot, slow, () => active, vi.fn());
    const pending = other.view().load();
    active = false;
    late.resolve?.(catalog);
    await pending;
    expect(other.view().options).toBeNull();
  });
});
