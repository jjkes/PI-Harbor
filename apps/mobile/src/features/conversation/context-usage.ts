import { type ConversationModel, modelDisplayName } from "./models";
import type { TranscriptEntry } from "./transcript";
import {
  contextOccupancyTokens,
  contextUsage,
  DEFAULT_CONTEXT_WINDOW,
  type ContextUsageSummary,
  type TokenUsage,
} from "./usage";

export type ContextUsageView = ContextUsageSummary & {
  readonly usage: TokenUsage;
  readonly modelLabel: string | null;
};

/**
 * Context occupancy from the newest assistant message that reported usage,
 * mirroring Desktop's composer inspector. The window comes from the matching
 * Host catalog model, then the selected model, and finally the 128k default.
 */
export function contextUsageOf(
  entries: readonly TranscriptEntry[],
  model: Pick<ConversationModel, "current" | "options">,
): ContextUsageView | null {
  let latest: Extract<TranscriptEntry, { readonly kind: "body" }> | undefined;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry?.kind === "body" && entry.role === "assistant" && entry.usage !== null) {
      latest = entry;
      break;
    }
  }
  if (!latest?.usage) return null;
  const usage = latest.usage;
  const options = model.options ?? [];
  const byMessage = options.find((option) =>
    (latest.providerId === null || option.providerId === latest.providerId) &&
    (latest.modelId === null || option.modelId === latest.modelId) &&
    (latest.providerId !== null || latest.modelId !== null));
  const byCurrent = model.current === null
    ? undefined
    : options.find((option) =>
      option.providerId === model.current!.providerId && option.modelId === model.current!.modelId);
  const option = byMessage ?? byCurrent ?? null;
  const windowTokens = option?.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
  return {
    usage,
    ...contextUsage(usage, windowTokens),
    modelLabel: option ? modelDisplayName(option) : latest.modelId,
  };
}

export { contextOccupancyTokens };
