import type { TranscriptEntry } from "./transcript";
import { applyAgentEvent, emptyTranscript } from "./transcript";
import { contextUsageOf } from "./context-usage";
import { modelOptionsOf } from "./models";
import {
  contextOccupancyTokens, contextUsage, formatCompactTokenCount, parseUsage, usageOfMessage,
} from "./usage";
import { describe, expect, it } from "vitest";

const createdAt = "2026-12-01T00:00:00.000Z";

function assistantWithUsage(usage: Record<string, unknown>, id = "m1"): TranscriptEntry {
  const transcript = applyAgentEvent(emptyTranscript, {
    type: "message_end",
    message: { id, role: "assistant", content: "done", createdAt, providerId: "p1", modelId: "m1", usage } as never,
  });
  return transcript.entries[0]!;
}

describe("token usage parsing", () => {
  it("keeps bounded numeric fields and rejects empty or malformed usage", () => {
    expect(parseUsage({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 10, reasoningTokens: 5, totalTokens: 999 }))
      .toEqual({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 10, reasoningTokens: 5, totalTokens: 999 });
    expect(parseUsage({ inputTokens: -1, outputTokens: "x", totalTokens: 0 })).toBeNull();
    expect(parseUsage(null)).toBeNull();
    expect(usageOfMessage({ usage: { totalTokens: 12 } })).toMatchObject({ totalTokens: 12 });
    expect(contextOccupancyTokens({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 10, reasoningTokens: 5, totalTokens: 999 })).toBe(160);
    expect(contextOccupancyTokens({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 12 })).toBe(12);
  });

  it("formats compact token counts and clamps context occupancy", () => {
    expect(formatCompactTokenCount(0)).toBe("0");
    expect(formatCompactTokenCount(999)).toBe("999");
    expect(formatCompactTokenCount(1_500)).toBe("1.5k");
    expect(formatCompactTokenCount(128_000)).toBe("128k");
    expect(formatCompactTokenCount(1_048_576)).toBe("1M");
    const usage = { inputTokens: 8_000, outputTokens: 2_000, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 10_000 };
    expect(contextUsage(usage, 10_000)).toMatchObject({ usedTokens: 10_000, windowTokens: 10_000, usedPercent: 100, remainingTokens: 0, remainingPercent: 0 });
    expect(contextUsage(usage, 0)).toMatchObject({ windowTokens: 128_000, usedPercent: 8 });
  });
});

describe("context usage from transcript", () => {
  const options = modelOptionsOf({
    providers: [{ id: "p1", name: "P", models: [{ modelId: "m1", label: "Model One", thinkingLevels: ["off"], contextWindow: 10_000 }] }],
  });

  it("uses the newest assistant usage and the matching model context window", () => {
    const entries = [
      assistantWithUsage({ inputTokens: 1_000, outputTokens: 500, totalTokens: 1_500 }, "m1"),
      assistantWithUsage({ inputTokens: 2_000, outputTokens: 500, totalTokens: 2_500, cacheReadTokens: 1_000 }, "m2"),
    ];
    const view = contextUsageOf(entries, {
      current: { providerId: "p1", modelId: "m1", thinkingLevel: "off" },
      options,
    });
    expect(view).toMatchObject({
      usedTokens: 3_500, windowTokens: 10_000, usedPercent: 35, modelLabel: "Model One",
      usage: { inputTokens: 2_000, outputTokens: 500, cacheReadTokens: 1_000 },
    });
  });

  it("returns null before any assistant usage and falls back to the 128k window", () => {
    expect(contextUsageOf([], { current: null, options: null })).toBeNull();
    const view = contextUsageOf([assistantWithUsage({ inputTokens: 1_000, outputTokens: 0, totalTokens: 1_000 })], {
      current: { providerId: "p1", modelId: "m1", thinkingLevel: "off" },
      options: null,
    });
    expect(view).toMatchObject({ usedTokens: 1_000, windowTokens: 128_000, usedPercent: 1, modelLabel: "m1" });
  });
});
