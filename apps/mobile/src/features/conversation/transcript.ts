import type { AgentEvent, UiMessage } from "@pi-harbor/shared";

import type { MessageAttachmentView, ToolImage } from "./media";
import { attachmentsOf, recordField, resultContentOf, textField } from "./media";
import { filePathOf, isDelegationStartTool, toolArgumentsText, toolSummaryOf } from "./tool-display";
import { type TokenUsage, usageOfMessage } from "./usage";

/*
 * The conversation reducer (android app design §5.4).
 *
 * It folds the Host's `AgentEvent` stream into the few row kinds A-07 renders:
 * assistant and user text, thinking, tool calls (with progress, output, images
 * and nesting), attachments and failures. The events are the same ones
 * Desktop's remote bridge forwards to its renderer, so the input vocabulary is
 * shared and this file is the phone's half of T-MC-05.
 *
 * Two rules come straight from the design and are worth stating:
 *
 * 1. `item.delta` frames carry append-only text; a snapshot frame (no `stream:
 *    "delta"`) replaces the row instead of appending. Getting this backwards
 *    duplicates every answer that is delivered twice.
 * 2. Tool output and inline image data are bounded here, in the model, so a
 *    40 MB log or a raw base64 blob never reaches the renderer unbounded.
 */

/** Card diff cap: the tool details keep a bounded unified diff (MC-12). */
export const TOOL_DIFF_LIMIT = 8192;

export type { MessageAttachmentView, ToolImage } from "./media";
export { TOOL_IMAGE_LIMIT, TOOL_OUTPUT_LIMIT } from "./media";

/** Where a remote turn came from (§4.12 of the sharing design); local turns omit it. */
export type TurnOrigin = { readonly deviceId: string; readonly label: string };

/** Terminal and live outcomes the delegation registry reports (ADR 0089). */
export type DelegationStatus =
  | "queued"
  | "running"
  | "completed"
  | "timed_out"
  | "aborted"
  | "failed"
  | "stopped"
  | "denied";

const DELEGATION_STATUSES: ReadonlySet<string> = new Set<DelegationStatus>([
  "queued", "running", "completed", "timed_out", "aborted", "failed", "stopped", "denied",
]);

export type ToolDelegationUpdate = {
  readonly delegationId: string;
  readonly status: DelegationStatus | null;
  readonly completedAt: number | null;
};

/**
 * Bounded metadata for a Task/subagent call and the lifecycle rows around it.
 * The raw result may be large or contain workspace paths; only these fields
 * reach the call graph and node details.
 */
export type ToolDelegation = {
  readonly agent: string | null;
  readonly description: string | null;
  readonly task: string | null;
  readonly resume: string | null;
  readonly delegationId: string | null;
  readonly ownerDelegationId: string | null;
  readonly depth: number | null;
  readonly modelId: string | null;
  readonly thinkingLevel: string | null;
  readonly status: DelegationStatus | null;
  readonly startedAt: number | null;
  readonly completedAt: number | null;
  readonly turns: number | null;
  readonly toolCalls: number | null;
  readonly updates: readonly ToolDelegationUpdate[];
};

const EMPTY_DELEGATION: ToolDelegation = {
  agent: null,
  description: null,
  task: null,
  resume: null,
  delegationId: null,
  ownerDelegationId: null,
  depth: null,
  modelId: null,
  thinkingLevel: null,
  status: null,
  startedAt: null,
  completedAt: null,
  turns: null,
  toolCalls: null,
  updates: [],
};

/** One line of a unified diff as A-08 renders it: added, removed, context or header. */
export type DiffLine = {
  readonly kind: "add" | "del" | "context" | "hunk" | "meta";
  readonly text: string;
};

/** One rendered row. `id` is stable across updates of the same row. */
export type TranscriptEntry =
  | {
      readonly kind: "body";
      readonly id: string;
      readonly role: "user" | "assistant" | "system";
      readonly text: string;
      readonly streaming: boolean;
      readonly origin: TurnOrigin | null;
      readonly attachments: readonly MessageAttachmentView[];
      readonly modelId: string | null;
      readonly providerId: string | null;
      readonly usage: TokenUsage | null;
      /** Owning Task call when the message came from a subagent. */
      readonly parentToolCallId: string | null;
      readonly agentName: string | null;
    }
  | {
      readonly kind: "thinking";
      readonly id: string;
      readonly text: string;
      readonly streaming: boolean;
      readonly parentToolCallId: string | null;
      readonly agentName: string | null;
    }
  | {
      readonly kind: "tool";
      readonly id: string;
      readonly toolCallId: string;
      readonly name: string;
      readonly argsPreview: string;
      /** Bounded pretty arguments for the expanded tool details. */
      readonly args: string;
      /** One-line argument summary beside the localized verb. */
      readonly summary: string;
      /** Workspace-relative or absolute path named by the call, when any. */
      readonly filePath: string | null;
      readonly status: "running" | "done" | "failed";
      readonly progress: string | null;
      /** Set when the call belongs to a nested agent run (§5.4). */
      readonly parentToolCallId: string | null;
      readonly agentName: string | null;
      readonly output: string | null;
      readonly outputTruncated: boolean;
      /** Bounded inline images extracted from the tool result. */
      readonly images: readonly ToolImage[];
      /** Read-only unified diff for write/edit/patch tools (§5.4 A-08, MC-12). */
      readonly diff: string | null;
      readonly diffTruncated: boolean;
      readonly isError: boolean;
      /** Delegation metadata parsed from Task args/result and lifecycle rows. */
      readonly delegation: ToolDelegation | null;
    }
  | {
      readonly kind: "error";
      readonly id: string;
      readonly code: string;
      readonly message: string;
    };

export type Transcript = {
  readonly entries: readonly TranscriptEntry[];
};

export const emptyTranscript: Transcript = { entries: [] };

/**
 * A tool name and a short argument summary, which is all A-07's card shows before
 * the user opens A-08 for the full arguments (§5.4).
 */
function argsPreviewOf(args: unknown): string {
  let text: string;
  try {
    text = typeof args === "string" ? args : JSON.stringify(args ?? null);
  } catch {
    text = "";
  }
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= 120 ? flat : `${flat.slice(0, 117)}…`;
}

/** §4.12: a user message may carry the remote device that started its turn. */
function originOf(message: unknown): TurnOrigin | null {
  const origin = recordField(recordField(message)?.origin);
  if (origin === null) return null;
  const deviceId = textField(origin.deviceId);
  if (deviceId === null || deviceId.length === 0) return null;
  const label = textField(origin.label);
  return { deviceId, label: label !== null && label.length > 0 ? label : deviceId };
}

function modelFieldsOf(message: unknown): { modelId: string | null; providerId: string | null } {
  const record = recordField(message);
  const modelId = textField(record?.modelId);
  const providerId = textField(record?.providerId);
  return {
    modelId: modelId !== null && modelId.length > 0 ? modelId : null,
    providerId: providerId !== null && providerId.length > 0 ? providerId : null,
  };
}

/** Tool names whose arguments change files: write, edit, patch and their plugin variants. */
function isFileChangeTool(name: string): boolean {
  return /write|edit|patch|replace/i.test(name);
}

function splitLines(text: string): string[] {
  return text.length === 0 ? [] : text.replace(/\r\n/g, "\n").split("\n");
}

function unifiedFromEdit(path: string, before: string, after: string): string {
  const oldLines = splitLines(before);
  const newLines = splitLines(after);
  return [
    `--- a/${path}`, `+++ b/${path}`,
    `@@ -1,${oldLines.length} +1,${newLines.length} @@`,
    ...oldLines.map((line) => `-${line}`),
    ...newLines.map((line) => `+${line}`),
  ].join("\n");
}

function unifiedFromWrite(path: string, content: string): string {
  const lines = splitLines(content);
  return [
    "--- /dev/null", `+++ b/${path}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((line) => `+${line}`),
  ].join("\n");
}

/** A unified diff already present in a tool argument (patch tools and their plugins). */
function unifiedFromArgs(args: unknown): string | null {
  const record = recordField(args);
  if (record === null) return null;
  for (const key of ["diff", "patch", "unified_diff", "input"]) {
    const value = textField(record[key]);
    if (value !== null && (value.includes("@@") || value.startsWith("--- "))) return value;
  }
  const path = textField(record.path) ?? textField(record.file_path) ?? textField(record.file) ?? "file";
  const before = textField(record.oldText) ?? textField(record.old_string) ?? textField(record.old_str);
  const after = textField(record.newText) ?? textField(record.new_string) ?? textField(record.new_str);
  if (before !== null && after !== null) return unifiedFromEdit(path, before, after);
  const content = textField(record.content) ?? textField(record.newContent) ?? textField(record.text);
  if (content !== null && (textField(record.path) !== null || textField(record.file_path) !== null)) {
    return unifiedFromWrite(path, content);
  }
  return null;
}

/** A unified diff the tool returned as its result (many patch tools echo it). */
function unifiedFromResult(result: unknown): string | null {
  const direct = textField(result);
  if (direct !== null) return direct.includes("@@") || direct.startsWith("--- ") ? direct : null;
  const record = recordField(result);
  if (record === null) return null;
  for (const key of ["diff", "patch", "unified_diff"]) {
    const value = textField(record[key]);
    if (value !== null && (value.includes("@@") || value.startsWith("--- "))) return value;
  }
  const content = Array.isArray(record.content) ? record.content : [];
  for (const part of content) {
    const value = textField(recordField(part)?.text);
    if (value !== null && (value.includes("@@") || value.startsWith("--- "))) return value;
  }
  return null;
}

function boundedDiff(diff: string | null): { diff: string | null; diffTruncated: boolean } {
  if (diff === null) return { diff: null, diffTruncated: false };
  if (diff.length <= TOOL_DIFF_LIMIT) return { diff, diffTruncated: false };
  return { diff: diff.slice(0, TOOL_DIFF_LIMIT), diffTruncated: true };
}


/**
 * Split a unified diff into rendered lines (MC-12). The screen colours added and
 * removed lines; headers and hunk markers stay plain.
 */
export function parseUnifiedDiff(diff: string): readonly DiffLine[] {
  const lines: DiffLine[] = [];
  const raw = diff.replace(/\r\n/g, "\n").split("\n");
  if (raw.at(-1) === "") raw.pop();
  for (const text of raw) {
    if (text.startsWith("+++") || text.startsWith("---") || text.startsWith("diff ") || text.startsWith("Index: ") || text.startsWith("\\")) {
      lines.push({ kind: "meta", text });
    } else if (text.startsWith("@@")) {
      lines.push({ kind: "hunk", text });
    } else if (text.startsWith("+")) {
      lines.push({ kind: "add", text });
    } else if (text.startsWith("-")) {
      lines.push({ kind: "del", text });
    } else {
      lines.push({ kind: "context", text });
    }
  }
  return lines;
}

function replaceEntry(entries: readonly TranscriptEntry[], id: string, next: TranscriptEntry): TranscriptEntry[] {
  return entries.map((entry) => (entry.id === id ? next : entry));
}

function upsert(entries: readonly TranscriptEntry[], id: string, next: TranscriptEntry): TranscriptEntry[] {
  return entries.some((entry) => entry.id === id) ? replaceEntry(entries, id, next) : [...entries, next];
}

function bodyRole(role: UiMessage["role"]): "user" | "assistant" | "system" {
  switch (role) {
    case "user":
      return "user";
    case "system":
      // A `tool` message never reaches this switch: message_* handles it as a
      // tool card, so the model-facing result is never rendered as a notice.
    case "tool":
      return "system";
    case "assistant":
      return "assistant";
  }
}

/** `id` is all either key needs, so a caller may pass a bare id or a message. */
function bodyId(message: { readonly id: string }): string {
  return `body:${message.id}`;
}

function thinkingId(message: { readonly id: string }): string {
  return `thinking:${message.id}`;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function compactField(value: unknown, limit: number): string | null {
  const text = textField(value)?.trim();
  if (!text) return null;
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

function delegationStatusOf(value: unknown): DelegationStatus | null {
  return typeof value === "string" && DELEGATION_STATUSES.has(value)
    ? value as DelegationStatus
    : null;
}

/** Task arguments are bounded before entering the graph; raw prompts stay out of detail rows. */
function parseDelegationArgs(args: unknown): ToolDelegation | null {
  let value = args;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed.startsWith("{")) return null;
    try {
      value = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  const record = recordField(value);
  if (!record) return null;
  const agent = compactField(record.agent, 120);
  const description = compactField(record.description, 240);
  const task = compactField(record.task, 2000);
  const resume = compactField(record.resume, 256);
  if (!agent && !description && !task && !resume) return null;
  return { ...EMPTY_DELEGATION, agent, description, task, resume };
}

function resultDetailsRecord(result: unknown): Record<string, unknown> | null {
  if (typeof result === "string") {
    const trimmed = result.trim();
    if (!trimmed.startsWith("{") || trimmed.length > 1024 * 1024) return null;
    try {
      return resultDetailsRecord(JSON.parse(trimmed));
    } catch {
      return null;
    }
  }
  const record = recordField(result);
  if (!record) return null;
  const details = recordField(record.details);
  if (details) return details;
  if (
    typeof record.delegationId === "string" ||
    Array.isArray(record.delegations) ||
    Array.isArray(record.stopped)
  ) {
    return record;
  }
  return null;
}

type MutableDelegationFields = {
  -readonly [K in keyof ToolDelegation]?: ToolDelegation[K];
};

type ParsedDelegationResult = {
  readonly fields: MutableDelegationFields | null;
  readonly updates: ToolDelegationUpdate[];
};

function parseDelegationResult(result: unknown): ParsedDelegationResult {
  const record = resultDetailsRecord(result);
  if (!record) return { fields: null, updates: [] };
  const fields: MutableDelegationFields = {};
  const delegationId = compactField(record.delegationId, 256);
  if (delegationId) fields.delegationId = delegationId;
  const ownerDelegationId = compactField(record.ownerDelegationId, 256);
  if (ownerDelegationId) fields.ownerDelegationId = ownerDelegationId;
  const agent = compactField(record.agent, 120);
  if (agent) fields.agent = agent;
  const modelId = compactField(record.modelId, 256);
  if (modelId) fields.modelId = modelId;
  const thinkingLevel = compactField(record.thinkingLevel, 16);
  if (thinkingLevel) fields.thinkingLevel = thinkingLevel;
  const status = delegationStatusOf(record.status);
  if (status) fields.status = status;
  const depth = finiteNumber(record.depth);
  if (depth !== null) fields.depth = depth;
  const startedAt = finiteNumber(record.startedAt);
  if (startedAt !== null) fields.startedAt = startedAt;
  const completedAt = finiteNumber(record.completedAt);
  if (completedAt !== null) fields.completedAt = completedAt;
  const turns = finiteNumber(record.turns);
  if (turns !== null) fields.turns = turns;
  const toolCalls = finiteNumber(record.toolCalls);
  if (toolCalls !== null) fields.toolCalls = toolCalls;
  const updates: ToolDelegationUpdate[] = [];
  for (const [key, fromStopped] of [["delegations", false], ["stopped", true]] as const) {
    const list = record[key];
    if (!Array.isArray(list)) continue;
    for (const rawEntry of list) {
      const entry = recordField(rawEntry);
      const id = compactField(entry?.delegationId, 256);
      if (!entry || !id) continue;
      let entryStatus = delegationStatusOf(entry.status);
      if (fromStopped && (entryStatus === null || entryStatus === "running" || entryStatus === "queued")) {
        entryStatus = "stopped";
      }
      updates.push({ delegationId: id, status: entryStatus, completedAt: finiteNumber(entry.completedAt) });
    }
  }
  return {
    fields: Object.keys(fields).length > 0 ? fields : null,
    updates,
  };
}

function mergeDelegation(
  existing: ToolDelegation | null,
  parsed: ParsedDelegationResult,
): ToolDelegation | null {
  if (existing === null && parsed.fields === null && parsed.updates.length === 0) return null;
  const base = existing ?? EMPTY_DELEGATION;
  const merged: ToolDelegation = {
    ...base,
    ...(parsed.fields ?? {}),
    updates: parsed.updates.length > 0 ? [...base.updates, ...parsed.updates] : base.updates,
  };
  return merged;
}

function entryContext(
  entry: TranscriptEntry | undefined,
  context: EventContext,
): { readonly parentToolCallId: string | null; readonly agentName: string | null } {
  const prior = entry?.kind === "body" || entry?.kind === "thinking" ? entry : undefined;
  return {
    parentToolCallId: context.parentToolCallId ?? prior?.parentToolCallId ?? null,
    agentName: context.agentName ?? prior?.agentName ?? null,
  };
}

function bodyEntry(
  id: string,
  role: "user" | "assistant" | "system",
  text: string,
  streaming: boolean,
  message: unknown,
  previous?: TranscriptEntry,
  context: EventContext = {},
): TranscriptEntry {
  const previousBody = previous?.kind === "body" ? previous : undefined;
  const raw = recordField(message);
  const hasAttachments = raw !== null && Object.hasOwn(raw, "attachments");
  const model = modelFieldsOf(message);
  return {
    kind: "body",
    id,
    role,
    text,
    streaming,
    origin: originOf(message) ?? previousBody?.origin ?? null,
    attachments: hasAttachments ? attachmentsOf(message) : previousBody?.attachments ?? [],
    modelId: model.modelId ?? previousBody?.modelId ?? null,
    providerId: model.providerId ?? previousBody?.providerId ?? null,
    usage: usageOfMessage(message) ?? previousBody?.usage ?? null,
    parentToolCallId: context.parentToolCallId ?? previousBody?.parentToolCallId ?? null,
    agentName: context.agentName ?? previousBody?.agentName ?? null,
  };
}

/** Insert the user's own row before the Host confirms it (optimistic display). */
export function appendOptimisticUser(transcript: Transcript, input: { id: string; text: string }): Transcript {
  const entry = bodyEntry(bodyId({ id: input.id }), "user", input.text, false, null);
  return { entries: upsert(transcript.entries, entry.id, entry) };
}

/** The seeds a session attach provides: every item already known to the Host. */
export function seedFromItems(items: readonly {
  id: string;
  content: unknown;
  parentToolCallId?: string;
  agentName?: string;
}[]): Transcript {
  let transcript = emptyTranscript;
  for (const item of items) {
    const message = item.content as UiMessage | undefined;
    if (message === undefined || typeof message !== "object" || typeof message.id !== "string") continue;
    transcript = applyAgentEvent(transcript, { type: "message_end", message }, {
      ...(typeof item.parentToolCallId === "string" ? { parentToolCallId: item.parentToolCallId } : {}),
      ...(typeof item.agentName === "string" ? { agentName: item.agentName } : {}),
    });
  }
  return transcript;
}

export type EventContext = {
  /** From the RACP envelope: this item belongs to a nested agent run (§5.4). */
  readonly parentToolCallId?: string;
  readonly agentName?: string;
};

/**
 * One event in, one transcript out. Kinds that A-07 does not render (usage, turn
 * boundaries, planning state, terminal frames) leave the entries untouched instead
 * of adding placeholder rows.
 *
 * `context` carries what the RACP envelope knows and the event itself does not:
 * nesting and the sub-agent's name.
 */
export function applyAgentEvent(
  transcript: Transcript,
  event: AgentEvent,
  context: EventContext = {},
): Transcript {
  switch (event.type) {
    case "message_start": {
      const message = event.message;
      if (message.role === "tool") return transcript;
      const role = bodyRole(message.role);
      const bodyPrevious = transcript.entries.find((entry) => entry.id === bodyId(message));
      const withBody = upsert(
        transcript.entries,
        bodyId(message),
        bodyEntry(bodyId(message), role, message.content, true, message, bodyPrevious, context),
      );
      const thinking = message.thinking ?? "";
      if (thinking.length === 0) return { entries: withBody };
      const thinkingPrevious = transcript.entries.find((entry) => entry.id === thinkingId(message));
      const thinkingContext = entryContext(thinkingPrevious, context);
      return {
        entries: upsert(withBody, thinkingId(message), {
          kind: "thinking",
          id: thinkingId(message),
          text: thinking,
          streaming: true,
          ...thinkingContext,
        }),
      };
    }
    case "message_update": {
      const message = event.message;
      if (message.role === "tool") return transcript;
      const role = bodyRole(message.role);
      const existing = transcript.entries.find((entry) => entry.id === bodyId(message));
      const currentText = existing?.kind === "body" ? existing.text : message.content;
      const nextText = event.stream === "delta" ? currentText + (event.deltaText ?? "") : message.content;
      const bodyText = event.resetText === true ? (event.deltaText ?? "") : nextText;

      let entries = upsert(
        transcript.entries,
        bodyId(message),
        bodyEntry(bodyId(message), role, bodyText, true, message, existing, context),
      );

      const existingThinking = transcript.entries.find((entry) => entry.id === thinkingId(message));
      const currentThinking = existingThinking?.kind === "thinking" ? existingThinking.text : (message.thinking ?? "");
      const nextThinking =
        event.stream === "delta" ? currentThinking + (event.deltaThinking ?? "") : (message.thinking ?? "");
      const thinkingText = event.resetThinking === true ? (event.deltaThinking ?? "") : nextThinking;
      if (thinkingText.length > 0) {
        entries = upsert(entries, thinkingId(message), {
          kind: "thinking",
          id: thinkingId(message),
          text: thinkingText,
          streaming: true,
          ...entryContext(existingThinking, context),
        });
      }
      return { entries };
    }

    case "message_end": {
      const message = event.message;
      if (message.role === "tool") return applyToolMessage(transcript, message, context);
      const finishedId = bodyId(message);
      let entries = transcript.entries;
      // A retried answer replaces the row it supersedes rather than leaving both.
      const replaced = event.replacesMessageId;
      if (replaced !== undefined) {
        entries = entries.filter((entry) => entry.id !== bodyId({ id: replaced }));
      }
      const previous = entries.find((entry) => entry.id === finishedId);
      entries = upsert(
        entries,
        finishedId,
        bodyEntry(finishedId, bodyRole(message.role), message.content, false, message, previous, context),
      );
      const thinking = message.thinking ?? "";
      if (thinking.length > 0) {
        const thinkingPrevious = entries.find((entry) => entry.id === thinkingId(message));
        entries = upsert(entries, thinkingId(message), {
          kind: "thinking",
          id: thinkingId(message),
          text: thinking,
          streaming: false,
          ...entryContext(thinkingPrevious, context),
        });
      }
      return { entries };
    }

    case "user_message_persisted": {
      const optimistic = bodyId({ id: event.optimisticMessageId });
      const confirmed = bodyId(event.message);
      const withoutOptimistic = transcript.entries.filter((entry) => entry.id !== optimistic);
      return {
        entries: upsert(
          withoutOptimistic,
          confirmed,
          bodyEntry(confirmed, "user", event.message.content, false, event.message,
            withoutOptimistic.find((entry) => entry.id === confirmed), context),
        ),
      };
    }

    case "tool_start": {
      const id = `tool:${event.toolCallId}`;
      const diff = isFileChangeTool(event.toolName) ? unifiedFromArgs(event.args) : null;
      return {
        entries: upsert(transcript.entries, id, {
          kind: "tool",
          id,
          toolCallId: event.toolCallId,
          name: event.toolName,
          argsPreview: argsPreviewOf(event.args),
          args: toolArgumentsText(event.args),
          summary: toolSummaryOf(event.toolName, event.args),
          filePath: filePathOf(event.args),
          status: "running",
          progress: null,
          parentToolCallId: context.parentToolCallId ?? null,
          agentName: context.agentName ?? null,
          output: null,
          outputTruncated: false,
          images: [],
          ...boundedDiff(diff),
          isError: false,
          delegation: isDelegationStartTool(event.toolName) ? parseDelegationArgs(event.args) : null,
        }),
      };
    }

    case "tool_update": {
      const id = `tool:${event.toolCallId}`;
      const existing = transcript.entries.find((entry) => entry.id === id);
      if (existing === undefined || existing.kind !== "tool") return transcript;
      const progress = event.partialResult === undefined ? existing.progress : argsPreviewOf(event.partialResult);
      return { entries: replaceEntry(transcript.entries, id, { ...existing, progress }) };
    }

    case "tool_end": {
      const id = `tool:${event.toolCallId}`;
      const existing = transcript.entries.find((entry) => entry.id === id);
      const { output, truncated, images } = resultContentOf(event.result);
      const name = existing?.kind === "tool" ? existing.name : event.toolCallId;
      const kept = existing?.kind === "tool" && existing.diff !== null
        ? { diff: existing.diff, diffTruncated: existing.diffTruncated }
        : boundedDiff(isFileChangeTool(name) ? unifiedFromResult(event.result) : null);
      const delegation = mergeDelegation(
        existing?.kind === "tool" ? existing.delegation : null,
        parseDelegationResult(event.result),
      );
      const next: TranscriptEntry = {
        kind: "tool",
        id,
        toolCallId: event.toolCallId,
        name,
        argsPreview: existing?.kind === "tool" ? existing.argsPreview : "",
        args: existing?.kind === "tool" ? existing.args : "",
        summary: existing?.kind === "tool" ? existing.summary : "",
        filePath: existing?.kind === "tool" ? existing.filePath : filePathOf(event.result),
        status: event.isError === true ? "failed" : "done",
        progress: existing?.kind === "tool" ? existing.progress : null,
        parentToolCallId: existing?.kind === "tool" ? existing.parentToolCallId : context.parentToolCallId ?? null,
        agentName: existing?.kind === "tool" ? existing.agentName : context.agentName ?? null,
        output,
        outputTruncated: truncated,
        images,
        ...kept,
        isError: event.isError === true,
        delegation,
      };
      return { entries: upsert(transcript.entries, id, next) };
    }

    case "error": {
      // Repeating the same failure (for example after a resync replay) updates one row.
      const id = `error:${event.error.code}:${event.error.message}`;
      return {
        entries: upsert(transcript.entries, id, { kind: "error", id, code: event.error.code, message: event.error.message }),
      };
    }

    default:
      return transcript;
  }
}

/**
 * A persisted tool row (`role: "tool"`) carries the call's name, arguments and
 * result rather than a chat bubble. Rebuild the same card live tool events
 * produce, so history never shows the raw result JSON as a system notice.
 */
function applyToolMessage(transcript: Transcript, message: UiMessage, context: EventContext): Transcript {
  const raw = recordField(message);
  if (raw === null) return transcript;
  const toolCallId = textField(raw.toolCallId) ?? message.id;
  if (!toolCallId) return transcript;
  const id = `tool:${toolCallId}`;
  const existing = transcript.entries.find((entry) => entry.id === id);
  const name = textField(raw.toolName) ?? (existing?.kind === "tool" ? existing.name : "");
  const args = raw.toolArgs;
  let entries = transcript.entries;
  if (existing?.kind !== "tool" || args !== undefined) {
    const parentToolCallId = textField(raw.parentToolCallId) ?? context.parentToolCallId;
    const agentName = textField(raw.agentName) ?? context.agentName;
    entries = applyAgentEvent({ entries }, {
      type: "tool_start", toolCallId, toolName: name || "tool", args,
    }, {
      ...(parentToolCallId === undefined ? {} : { parentToolCallId }),
      ...(agentName === undefined ? {} : { agentName }),
    }).entries;
  }
  const result = raw.toolResult !== undefined ? raw.toolResult : message.content;
  const isError = raw.isError === true || raw.toolStatus === "error";
  return applyAgentEvent({ entries }, { type: "tool_end", toolCallId, result, isError }, context);
}

/**
 * The nested grouping A-07 uses: a call whose `parentToolCallId` is set belongs to
 * the card that started the sub-agent, and the group is collapsed by default
 * (§5.4). Returned as a map so the screen does not re-walk the list per row.
 */
export function childToolCallIds(entries: readonly TranscriptEntry[]): ReadonlyMap<string, readonly string[]> {
  const children = new Map<string, string[]>();
  for (const entry of entries) {
    if (entry.kind !== "tool" || entry.parentToolCallId === null) continue;
    const bucket = children.get(entry.parentToolCallId);
    if (bucket === undefined) children.set(entry.parentToolCallId, [entry.toolCallId]);
    else bucket.push(entry.toolCallId);
  }
  return children;
}
