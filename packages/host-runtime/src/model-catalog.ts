import type { RacpModelListResult, RacpModelOption, RacpModelProvider } from "@pi-harbor/shared";
import { isSessionThinkingLevel, THINKING_LEVELS } from "@pi-harbor/shared";

import type { HostRpc } from "./host-ports.js";

/*
 * The model catalog a remote controller may read (RACP `model/list`).
 *
 * Host-core's `providers.list` carries provider configuration: endpoints,
 * headers and credential state. None of that crosses RACP. This projection
 * keeps only what a picker draws — provider id and name, configured model ids
 * and aliases, and the enabled thinking ladder — and bounds every list so a
 * race with a provider edit cannot inflate a frame.
 */

const MAX_PROVIDERS = 32;
const MAX_MODELS_PER_PROVIDER = 200;
const MAX_MODELS_TOTAL = 400;

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function text(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, maxLength) : null;
}

function thinkingLevels(value: unknown): string[] {
  const raw = Array.isArray(value) ? value : [];
  const enabled = new Set(raw.filter((entry): entry is string => typeof entry === "string"));
  return THINKING_LEVELS.filter((level) => enabled.has(level));
}
function contextWindowTokens(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 10_000_000
    ? value
    : undefined;
}

function optionOf(value: unknown): RacpModelOption | null {
  const row = record(value);
  const modelId = text(row?.id, 256);
  if (!row || !modelId) return null;
  const levels = thinkingLevels(row.thinkingLevels);
  const defaultLevel = isSessionThinkingLevel(row.defaultThinkingLevel) &&
    (row.defaultThinkingLevel === "omit" || levels.includes(row.defaultThinkingLevel))
    ? row.defaultThinkingLevel
    : undefined;
  const alias = text(row.alias, 256);
  const contextWindow = contextWindowTokens(row.contextWindow);
  return {
    modelId,
    ...(alias ? { label: alias } : {}),
    reasoning: levels.some((level) => level !== "off"),
    ...(defaultLevel ? { defaultThinkingLevel: defaultLevel } : {}),
    thinkingLevels: levels,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
  };
}

/** Project a `providers.list` result into the bounded display-safe catalog. */
export function projectModelCatalog(providers: readonly unknown[]): RacpModelListResult {
  const result: RacpModelProvider[] = [];
  let total = 0;
  for (const candidate of providers) {
    if (result.length >= MAX_PROVIDERS || total >= MAX_MODELS_TOTAL) break;
    const row = record(candidate);
    if (!row || row.enabled === false || typeof row.id !== "string" || !row.id.trim()) continue;
    const id = row.id.trim().slice(0, 128);
    const name = text(row.name, 128) ?? id;
    const bindings = Array.isArray(row.models) ? row.models : [];
    const models: RacpModelOption[] = [];
    for (const binding of bindings) {
      if (models.length >= MAX_MODELS_PER_PROVIDER || total >= MAX_MODELS_TOTAL) break;
      const option = optionOf(binding);
      if (!option) continue;
      if (models.some((existing) => existing.modelId === option.modelId)) continue;
      models.push(option);
      total += 1;
    }
    if (models.length > 0) result.push({ id, name, models });
  }
  return { providers: result };
}

/** Read the Host's configured providers and return the RACP model catalog. */
export async function listHostModelCatalog(host: HostRpc): Promise<RacpModelListResult> {
  const result = await host.call<{ providers?: unknown }>("providers.list", { includeDisabled: false });
  return projectModelCatalog(Array.isArray(result?.providers) ? result.providers : []);
}
