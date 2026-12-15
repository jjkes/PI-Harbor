import type { RacpEventEnvelope, RacpModelListResult, RacpSession, RacpSessionSnapshot } from "@pi-harbor/shared";
import { THINKING_LEVELS } from "@pi-harbor/shared";

import type { ModelSelectionInput, RelayControls } from "../hosts/host-link";

/*
 * A-07's model selection (RACP `model/list` + `session/configureModel`).
 *
 * The phone never holds provider credentials or endpoints. The Host returns a
 * display-safe catalog of configured provider names, model ids, aliases and
 * each model's thinking ladder; changing the model is idle-only and is echoed
 * back through the session snapshot and `session.changed`.
 */

export type ModelOption = {
  readonly providerId: string;
  readonly providerName: string;
  readonly modelId: string;
  readonly label: string | null;
  readonly reasoning: boolean;
  readonly defaultThinkingLevel: string | null;
  readonly thinkingLevels: readonly string[];
  readonly contextWindow: number | null;
};

export type ModelSelection = {
  readonly providerId: string;
  readonly modelId: string;
  readonly thinkingLevel: string | null;
};

export type ConversationModel = {
  readonly current: ModelSelection | null;
  /** `null` until the catalog has been loaded once. */
  readonly options: readonly ModelOption[] | null;
  readonly configurable: boolean;
  readonly loading: boolean;
  readonly pending: boolean;
  readonly failed: "load" | "configure" | null;
  load(): Promise<void>;
  select(input: ModelSelectionInput): Promise<void>;
};

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}
function positiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 10_000_000
    ? value
    : null;
}

/** Read the model fields a Host adds to a session snapshot or session.changed payload. */
export function selectionOf(session: Partial<RacpSession> | Record<string, unknown> | null | undefined): ModelSelection | null {
  const value = record(session);
  if (!value) return null;
  const providerId = text(value.providerId);
  const modelId = text(value.modelId);
  if (!providerId || !modelId) return null;
  return { providerId, modelId, thinkingLevel: text(value.thinkingLevel) };
}

/** Normalize the Host catalog; any malformed row is dropped instead of rendered. */
export function modelOptionsOf(catalog: RacpModelListResult | unknown): readonly ModelOption[] {
  const providers = record(catalog)?.providers;
  if (!Array.isArray(providers)) return [];
  const options: ModelOption[] = [];
  for (const provider of providers.slice(0, 64)) {
    const row = record(provider);
    const providerId = text(row?.id);
    if (!row || !providerId) continue;
    const providerName = text(row.name) ?? providerId;
    const models = Array.isArray(row.models) ? row.models : [];
    for (const model of models.slice(0, 200)) {
      if (options.length >= 400) return options;
      const entry = record(model);
      const modelId = text(entry?.modelId);
      if (!entry || !modelId) continue;
      if (options.some((option) => option.providerId === providerId && option.modelId === modelId)) continue;
      const enabledLevels = new Set(
        Array.isArray(entry.thinkingLevels)
          ? entry.thinkingLevels.filter((level): level is string => typeof level === "string")
          : [],
      );
      const levels = THINKING_LEVELS.filter((level) => enabledLevels.has(level));
      const defaultThinkingLevel = text(entry.defaultThinkingLevel);
      options.push({
        providerId,
        providerName,
        modelId,
        label: text(entry.label),
        reasoning: entry.reasoning === true || levels.some((level) => level !== "off"),
        defaultThinkingLevel: defaultThinkingLevel !== null &&
          (defaultThinkingLevel === "omit" || (levels as readonly string[]).includes(defaultThinkingLevel))
          ? defaultThinkingLevel
          : null,
        thinkingLevels: levels,
        contextWindow: positiveInteger(entry.contextWindow),
      });
    }
  }
  return options;
}

/**
 * Short display name: drop a vendor path that repeats the vendor name and a
 * leading `DeepSeek`, hyphen/underscore separators become spaces, words are
 * capitalized. Unknown ids stay recognisable.
 */
export function shortModelName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return raw;
  const slash = trimmed.indexOf("/");
  const vendor = slash > 0 ? trimmed.slice(0, slash).toLowerCase() : null;
  const tail = slash > 0 ? trimmed.slice(slash + 1) : trimmed;
  const name = vendor !== null && tail.toLowerCase().startsWith(vendor) ? tail : trimmed;
  const stripped = name.replace(/^deepseek[-_ ]?/i, "");
  const words = stripped.split(/[-_ ]+/).filter(Boolean)
    .map((word) => word.length === 1 ? word.toUpperCase() : word[0]!.toUpperCase() + word.slice(1))
    .join(" ");
  return words || trimmed;
}

export function modelDisplayName(option: Pick<ModelOption, "label" | "modelId">): string {
  return option.label?.trim() || shortModelName(option.modelId);
}

/** The selected catalog row, when both sides know the same model. */
export function currentModelOption(view: Pick<ConversationModel, "current" | "options">): ModelOption | null {
  const current = view.current;
  if (!current || !view.options) return null;
  return view.options.find((option) =>
    option.providerId === current.providerId && option.modelId === current.modelId) ?? null;
}

/** The model row a user sees on the pill, even before a catalog exists. */
export function modelPillLabel(view: Pick<ConversationModel, "current" | "options">): string | null {
  const current = view.current;
  if (!current) return null;
  return modelDisplayName(currentModelOption(view) ?? { label: null, modelId: current.modelId });
}

/**
 * The thinking ladder offered for a model. `omit` is a session-only choice
 * ("send no override"), so it appears only when that is already selected.
 */
export function thinkingMenuLevels(option: ModelOption | null, current: ModelSelection | null): readonly string[] {
  const levels = option?.thinkingLevels ?? [];
  if (!levels.length) return current?.thinkingLevel === "omit" ? ["omit"] : [];
  const menu = [...levels];
  if (current?.thinkingLevel === "omit" && !menu.includes("omit")) menu.push("omit");
  return menu;
}

/** The thinking level to send when switching to a model from another one. */
export function thinkingLevelForSwitch(option: ModelOption, current: ModelSelection | null): string | undefined {
  const levels = option.thinkingLevels;
  const wanted = current?.thinkingLevel ?? null;
  if (wanted !== null && (wanted === "omit" || levels.includes(wanted))) return wanted;
  if (option.defaultThinkingLevel !== null && (option.defaultThinkingLevel === "omit" || levels.includes(option.defaultThinkingLevel))) {
    return option.defaultThinkingLevel;
  }
  for (let index = THINKING_LEVELS.length - 1; index >= 0; index -= 1) {
    const level = THINKING_LEVELS[index];
    if (level !== undefined && levels.includes(level)) return level;
  }
  return levels[0];
}

/** Whether a level is a valid request for this model. */
export function allowsThinkingLevel(option: ModelOption, level: string): boolean {
  return level === "omit" || option.thinkingLevels.includes(level);
}

const THINKING_LEVEL_LABEL_KEYS: Readonly<Record<string, string>> = {
  off: "mobile.chat.thinkingOff",
  minimal: "mobile.chat.thinkingMinimal",
  low: "mobile.chat.thinkingLow",
  medium: "mobile.chat.thinkingMedium",
  high: "mobile.chat.thinkingHigh",
  xhigh: "mobile.chat.thinkingXHigh",
  max: "mobile.chat.thinkingMax",
  omit: "mobile.chat.thinkingOmit",
};

/** i18n key for a session thinking level, or null for an unknown value. */
export function thinkingLevelLabelKey(level: string): string | null {
  return Object.hasOwn(THINKING_LEVEL_LABEL_KEYS, level) ? THINKING_LEVEL_LABEL_KEYS[level]! : null;
}

/** One focused visit's model state. Like controls, a grant belongs to one handshake. */
export function conversationModels(
  snapshot: RacpSessionSnapshot,
  grant: RelayControls | null | undefined,
  current: () => boolean,
  publish: () => void,
) {
  const sessionId = snapshot.session.id;
  let selection = selectionOf(snapshot.session);
  let options: readonly ModelOption[] | null = null;
  let loading = false;
  let pending = false;
  let failed: "load" | "configure" | null = null;
  const configurable = grant?.relayModels === true &&
    typeof grant.listModels === "function" && typeof grant.configureModel === "function";

  function event(frame: RacpEventEnvelope): boolean {
    if (!configurable || frame.scope !== "session" || frame.sessionId !== sessionId || frame.kind !== "session.changed") return false;
    const payload = record(frame.payload);
    const session = record(payload?.session);
    if (!session || session.id !== sessionId) return false;
    const next = selectionOf(session);
    if (!next) return false;
    if (selection?.providerId === next.providerId && selection.modelId === next.modelId && selection.thinkingLevel === next.thinkingLevel) return false;
    selection = next;
    return true;
  }

  async function load(): Promise<void> {
    if (!configurable || loading || options !== null || !current()) return;
    loading = true;
    failed = null;
    publish();
    try {
      const result = await grant!.listModels!();
      if (!current()) return;
      options = modelOptionsOf(result);
    } catch {
      if (current()) failed = "load";
    } finally {
      loading = false;
      if (current()) publish();
    }
  }

  async function select(input: ModelSelectionInput): Promise<void> {
    if (!configurable || pending || !current()) return;
    const providerId = input.providerId.trim();
    const modelId = input.modelId.trim();
    const thinkingLevel = input.thinkingLevel?.trim();
    if (!providerId || !modelId || (input.thinkingLevel !== undefined && !thinkingLevel)) return;
    if (options !== null) {
      const option = options.find((candidate) => candidate.providerId === providerId && candidate.modelId === modelId);
      if (!option || (thinkingLevel !== undefined && !allowsThinkingLevel(option, thinkingLevel))) return;
    }
    pending = true;
    failed = null;
    publish();
    try {
      const session = await grant!.configureModel!(sessionId, {
        providerId,
        modelId,
        ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
      });
      if (!current()) return;
      selection = selectionOf(session) ?? { providerId, modelId, thinkingLevel: thinkingLevel ?? null };
    } catch {
      if (current()) failed = "configure";
    } finally {
      pending = false;
      if (current()) publish();
    }
  }

  function view(): ConversationModel {
    return {
      current: selection,
      options,
      configurable,
      loading,
      pending,
      failed,
      load,
      select,
    };
  }

  return { event, view };
}
