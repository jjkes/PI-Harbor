/*
 * Token usage and context occupancy for the conversation screen.
 *
 * The Host includes `usage` on assistant messages in the snapshot and
 * `item.completed` frames. The phone only reads bounded numeric fields; no
 * prompt, provider or credential metadata is derived from it.
 */

export type TokenUsage = {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly reasoningTokens: number;
  readonly totalTokens: number;
};

export type ContextUsageSummary = {
  readonly usedTokens: number;
  readonly windowTokens: number;
  readonly remainingTokens: number;
  readonly usedPercent: number;
  readonly remainingPercent: number;
};

export const DEFAULT_CONTEXT_WINDOW = 128_000;

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function tokens(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

export function parseUsage(value: unknown): TokenUsage | null {
  const usage = record(value);
  if (!usage) return null;
  const parsed: TokenUsage = {
    inputTokens: tokens(usage.inputTokens),
    outputTokens: tokens(usage.outputTokens),
    cacheReadTokens: tokens(usage.cacheReadTokens),
    cacheWriteTokens: tokens(usage.cacheWriteTokens),
    reasoningTokens: tokens(usage.reasoningTokens),
    totalTokens: tokens(usage.totalTokens),
  };
  const any = parsed.inputTokens + parsed.outputTokens + parsed.cacheReadTokens +
    parsed.cacheWriteTokens + parsed.totalTokens;
  return any > 0 ? parsed : null;
}

export function usageOfMessage(message: unknown): TokenUsage | null {
  return parseUsage(record(message)?.usage);
}

/** Input plus output plus cache occupancy; falls back to a provider total. */
export function contextOccupancyTokens(usage: TokenUsage): number {
  const buckets = usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
  return buckets > 0 ? buckets : usage.totalTokens;
}

export function formatCompactTokenCount(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0";
  const rounded = Math.round(value);
  if (rounded < 1_000) return String(rounded);
  if (rounded < 1_000_000) {
    const scaled = rounded / 1_000;
    return `${scaled.toFixed(scaled < 10 ? 1 : 0).replace(/\.0$/, "")}k`;
  }
  const scaled = rounded / 1_000_000;
  return `${scaled.toFixed(scaled < 10 ? 1 : 0).replace(/\.0$/, "")}M`;
}

export function contextUsage(usage: TokenUsage, windowTokens: number): ContextUsageSummary {
  const safeWindow = Number.isFinite(windowTokens) && windowTokens > 0 ? Math.round(windowTokens) : DEFAULT_CONTEXT_WINDOW;
  const usedTokens = contextOccupancyTokens(usage);
  const usedRatio = Math.min(1, usedTokens / safeWindow);
  const usedPercent = Math.round(usedRatio * 100);
  return {
    usedTokens,
    windowTokens: safeWindow,
    remainingTokens: Math.max(0, safeWindow - usedTokens),
    usedPercent,
    remainingPercent: 100 - usedPercent,
  };
}
