import { describe, expect, it } from "vitest";

import { listHostModelCatalog, projectModelCatalog } from "./model-catalog.js";
import { toSessionSummary } from "./host-ports.js";

describe("remote model catalog projection", () => {
  it("keeps only display-safe model metadata and bounds the lists", () => {
    const catalog = projectModelCatalog([
      {
        id: "p1", name: "Provider One", enabled: true, baseUrl: "https://secret.example", headers: { Authorization: "Bearer x" },
        hasSecret: true,
        models: [
          { id: "m1", alias: "Fast One", thinkingLevels: ["high", "off", "medium"], defaultThinkingLevel: "medium", supportsImages: true, contextWindow: 1_048_576, baseUrl: "https://private.example" },
          { id: "m1", thinkingLevels: ["off"] },
          { id: "", thinkingLevels: ["off"] },
        ],
      },
      { id: "disabled", name: "Off", enabled: false, models: [{ id: "x", thinkingLevels: ["off"] }] },
      { id: "empty", name: "Empty", enabled: true, models: [] },
      { id: "p2", name: "Provider Two", enabled: true, models: [{ id: "m2", contextWindow: 0, thinkingLevels: ["bogus", "low", "low"] }] },
    ]);
    expect(catalog).toEqual({
      providers: [
        {
          id: "p1", name: "Provider One",
          models: [
            {
              modelId: "m1", label: "Fast One", reasoning: true, defaultThinkingLevel: "medium",
              thinkingLevels: ["off", "medium", "high"], contextWindow: 1_048_576,
            },
          ],
        },
        {
          id: "p2", name: "Provider Two",
          models: [{ modelId: "m2", reasoning: true, thinkingLevels: ["low"] }],
        },
      ],
    });
    expect(JSON.stringify(catalog)).not.toMatch(/secret|baseUrl|headers|Authorization|hasSecret/i);
  });

  it("drops malformed rows and refuses to exceed the catalog caps", () => {
    const providers = Array.from({ length: 40 }, (_, index) => ({
      id: `p${index}`, name: `P${index}`, enabled: true,
      models: [{ id: "m", thinkingLevels: ["off"] }],
    }));
    expect(projectModelCatalog(providers).providers).toHaveLength(32);
    const wide = projectModelCatalog([{
      id: "wide", name: "Wide", enabled: true,
      models: Array.from({ length: 250 }, (_, model) => ({ id: `m${model}`, thinkingLevels: ["off"] })),
    }]);
    expect(wide.providers[0]?.models).toHaveLength(200);
    const many = Array.from({ length: 10 }, (_, index) => ({
      id: `q${index}`, name: `Q${index}`, enabled: true,
      models: Array.from({ length: 50 }, (_, model) => ({ id: `m${model}`, thinkingLevels: ["off"] })),
    }));
    expect(projectModelCatalog(many).providers.reduce((total, provider) => total + provider.models.length, 0)).toBe(400);
    expect(projectModelCatalog([null, {}, { id: "p", models: "bad" }])).toEqual({ providers: [] });
  });

  it("reads providers.list with disabled providers excluded", async () => {
    const calls: Array<{ method: string; params: unknown }> = [];
    const catalog = await listHostModelCatalog({
      async call<T>(method: string, params = {}) {
        calls.push({ method, params });
        return { providers: [{ id: "p1", name: "One", enabled: true, models: [{ id: "m1", thinkingLevels: ["off"] }] }] } as T;
      },
    });
    expect(calls).toEqual([{ method: "providers.list", params: { includeDisabled: false } }]);
    expect(catalog.providers[0]?.models[0]).toMatchObject({ modelId: "m1", thinkingLevels: ["off"] });
  });

  it("carries valid session model fields through to the host summary", () => {
    const summary = toSessionSummary({
      id: "s1", mode: "agent", permissionMode: "ask",
      providerId: "p1", modelId: "m1", thinkingLevel: "high",
    });
    expect(summary).toMatchObject({ providerId: "p1", modelId: "m1", thinkingLevel: "high" });
    const invalid = toSessionSummary({ id: "s2", mode: "agent", permissionMode: "ask", thinkingLevel: "bogus", providerId: "" });
    expect(invalid).not.toHaveProperty("thinkingLevel");
    expect(invalid).not.toHaveProperty("providerId");
  });
});
