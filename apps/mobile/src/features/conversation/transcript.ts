import type { AgentEvent, UiMessage } from "@pi-harbor/shared";

/*
 * The conversation reducer (android app design §5.4).
 *
 * It folds the Host's `AgentEvent` stream into the few row kinds A-07 renders:
 * assistant and user text, thinking, tool calls (with progress, output and
 * nesting), and failures. The events are the same ones Desktop's remote bridge
 * forwards to its renderer, so the input vocabulary is shared and this file is the
 * phone's half of T-MC-05.
 *
 * Two rules come straight from the design and are worth stating:
 *
 * 1. `item.delta` frames carry append-only text; a snapshot frame (no `stream:
 *    "delta"`) replaces the row instead of appending. Getting this backwards
 *    duplicates every answer that is delivered twice.
 * 2. Tool output is truncated at 4 KiB here, in the model, so a 40 MB log cannot
 *    reach the renderer at all; `truncated` tells A-08 to offer "show all".
 */

/** Card output cap (§5.4): beyond this the row shows the head and a "show all". */
export const TOOL_OUTPUT_LIMIT = 4096;

/** Card diff cap: the tool details keep a bounded unified diff (MC-12). */
export const TOOL_DIFF_LIMIT = 8192;

/** Where a remote turn came from (§4.12 of the sharing design); local turns omit it. */
export type TurnOrigin = { readonly deviceId: string; readonly label: string };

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
    }
  | {
      readonly kind: "thinking";
      readonly id: string;
      readonly text: string;
      readonly streaming: boolean;
    }
  | {
      readonly kind: "tool";
      readonly id: string;
      readonly toolCallId: string;
      readonly name: string;
      readonly argsPreview: string;
      readonly status: "running" | "done" | "failed";
      readonly progress: string | null;
      /** Set when the call belongs to a nested agent run (§5.4). */
      readonly parentToolCallId: string | null;
      readonly agentName: string | null;
      readonly output: string | null;
      readonly outputTruncated: boolean;
      /** Read-only unified diff for write/edit/patch tools (§5.4 A-08, MC-12). */
      readonly diff: string | null;
      readonly diffTruncated: boolean;
      readonly isError: boolean;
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

function outputOf(result: unknown): { output: string; truncated: boolean } {
  let text: string;
  try {
    text = typeof result === "string" ? result : JSON.stringify(result ?? null);
  } catch {
    text = "";
  }
  if (text.length <= TOOL_OUTPUT_LIMIT) return { output: text, truncated: false };
  return { output: text.slice(0, TOOL_OUTPUT_LIMIT), truncated: true };
}

function textField(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function recordField(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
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
    case "tool":
      // A `tool` message is the model-facing result of a call, not a chat row:
      // the call itself is the row and its output lives on that card.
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

/** Insert the user's own row before the Host confirms it (optimistic display). */
export function appendOptimisticUser(transcript: Transcript, input: { id: string; text: string }): Transcript {
  const entry: TranscriptEntry = {
    kind: "body",
    id: bodyId({ id: input.id }),
    role: "user",
    text: input.text,
    streaming: false,
    origin: null,
  };
  return { entries: upsert(transcript.entries, entry.id, entry) };
}

/** The seeds a session attach provides: every item already known to the Host. */
export function seedFromItems(items: readonly { id: string; content: unknown }[]): Transcript {
  let transcript = emptyTranscript;
  for (const item of items) {
    const message = item.content as UiMessage | undefined;
    if (message === undefined || typeof message !== "object" || typeof message.id !== "string") continue;
    transcript = applyAgentEvent(transcript, { type: "message_end", message });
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
      const role = bodyRole(message.role);
      const withBody = upsert(transcript.entries, bodyId(message), {
        kind: "body",
        id: bodyId(message),
        role,
        text: message.content,
        streaming: true,
        origin: originOf(message),
      });
      const thinking = message.thinking ?? "";
      if (thinking.length === 0) return { entries: withBody };
      return {
        entries: upsert(withBody, thinkingId(message), {
          kind: "thinking",
          id: thinkingId(message),
          text: thinking,
          streaming: true,
        }),
      };
    }
    case "message_update": {
      const message = event.message;
      const role = bodyRole(message.role);
      const existing = transcript.entries.find((entry) => entry.id === bodyId(message));
      const currentText = existing?.kind === "body" ? existing.text : message.content;
      const nextText = event.stream === "delta" ? currentText + (event.deltaText ?? "") : message.content;
      const bodyText = event.resetText === true ? (event.deltaText ?? "") : nextText;
      const origin = originOf(message) ?? (existing?.kind === "body" ? existing.origin : null);

      let entries = upsert(transcript.entries, bodyId(message), {
        kind: "body",
        id: bodyId(message),
        role,
        text: bodyText,
        streaming: true,
        origin,
      });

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
        });
      }
      return { entries };
    }

    case "message_end": {
      const message = event.message;
      const finishedId = bodyId(message);
      let entries = transcript.entries;
      // A retried answer replaces the row it supersedes rather than leaving both.
      const replaced = event.replacesMessageId;
      if (replaced !== undefined) {
        entries = entries.filter((entry) => entry.id !== bodyId({ id: replaced }));
      }
      const previous = entries.find((entry) => entry.id === finishedId);
      entries = upsert(entries, finishedId, {
        kind: "body",
        id: finishedId,
        role: bodyRole(message.role),
        text: message.content,
        streaming: false,
        origin: originOf(message) ?? (previous?.kind === "body" ? previous.origin : null),
      });
      const thinking = message.thinking ?? "";
      if (thinking.length > 0) {
        entries = upsert(entries, thinkingId(message), {
          kind: "thinking",
          id: thinkingId(message),
          text: thinking,
          streaming: false,
        });
      }
      return { entries };
    }

    case "user_message_persisted": {
      const optimistic = bodyId({ id: event.optimisticMessageId });
      const confirmed = bodyId(event.message);
      const withoutOptimistic = transcript.entries.filter((entry) => entry.id !== optimistic);
      return {
        entries: upsert(withoutOptimistic, confirmed, {
          kind: "body",
          id: confirmed,
          role: "user",
          text: event.message.content,
          streaming: false,
          origin: originOf(event.message),
        }),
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
          status: "running",
          progress: null,
          parentToolCallId: context.parentToolCallId ?? null,
          agentName: context.agentName ?? null,
          output: null,
          outputTruncated: false,
          ...boundedDiff(diff),
          isError: false,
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
      const { output, truncated } = outputOf(event.result);
      const name = existing?.kind === "tool" ? existing.name : event.toolCallId;
      const kept = existing?.kind === "tool" && existing.diff !== null
        ? { diff: existing.diff, diffTruncated: existing.diffTruncated }
        : boundedDiff(isFileChangeTool(name) ? unifiedFromResult(event.result) : null);
      const next: TranscriptEntry = {
        kind: "tool",
        id,
        toolCallId: event.toolCallId,
        name,
        argsPreview: existing?.kind === "tool" ? existing.argsPreview : "",
        status: event.isError === true ? "failed" : "done",
        progress: existing?.kind === "tool" ? existing.progress : null,
        parentToolCallId: existing?.kind === "tool" ? existing.parentToolCallId : null,
        agentName: existing?.kind === "tool" ? existing.agentName : null,
        output,
        outputTruncated: truncated,
        ...kept,
        isError: event.isError === true,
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
