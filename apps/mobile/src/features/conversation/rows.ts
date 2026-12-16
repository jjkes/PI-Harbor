import type { TranscriptEntry } from "./transcript";

/*
 * A-07's render rows: consecutive thinking/tool entries form one turn process,
 * like Desktop's TurnProcess and DSH Go's collapsed turn summary. The answer
 * and user messages stay outside that process; errors keep their own row.
 */

export type BodyEntry = Extract<TranscriptEntry, { readonly kind: "body" }>;
export type ThinkingEntry = Extract<TranscriptEntry, { readonly kind: "thinking" }>;
export type ToolEntry = Extract<TranscriptEntry, { readonly kind: "tool" }>;
export type ErrorEntry = Extract<TranscriptEntry, { readonly kind: "error" }>;
export type ProcessEntry = ThinkingEntry | ToolEntry;

export type ConversationRow =
  | { readonly kind: "body"; readonly id: string; readonly entry: BodyEntry }
  | {
      readonly kind: "process";
      readonly id: string;
      readonly entries: readonly ProcessEntry[];
      readonly active: boolean;
      readonly failed: boolean;
      readonly toolCount: number;
      readonly thinkingCount: number;
    }
  | { readonly kind: "error"; readonly id: string; readonly entry: ErrorEntry };

function isProcess(entry: TranscriptEntry): entry is ProcessEntry {
  return entry.kind === "thinking" || entry.kind === "tool";
}

export function conversationRows(entries: readonly TranscriptEntry[]): readonly ConversationRow[] {
  const rows: ConversationRow[] = [];
  let pending: ProcessEntry[] = [];

  const flush = () => {
    if (!pending.length) return;
    const first = pending[0]!;
    rows.push({
      kind: "process",
      id: first.id,
      entries: pending,
      active: pending.some((entry) =>
        entry.kind === "thinking" ? entry.streaming : entry.status === "running"),
      failed: pending.some((entry) => entry.kind === "tool" && entry.status === "failed"),
      toolCount: pending.filter((entry) => entry.kind === "tool").length,
      thinkingCount: pending.filter((entry) => entry.kind === "thinking").length,
    });
    pending = [];
  };

  for (const entry of entries) {
    if (isProcess(entry)) {
      pending.push(entry);
      continue;
    }
    flush();
    if (entry.kind === "body") rows.push({ kind: "body", id: entry.id, entry });
    else rows.push({ kind: "error", id: entry.id, entry });
  }
  flush();
  return rows;
}

export type ProcessItem = {
  readonly entry: ProcessEntry;
  /** Nesting level under the owning Task call (Team mode reaches depth 2+). */
  readonly depth: number;
};

/** Order the process rows and tuck nested tool calls under their parent call. */
export function processItems(entries: readonly ProcessEntry[]): readonly ProcessItem[] {
  const parents = new Set(entries
    .filter((entry): entry is ToolEntry => entry.kind === "tool")
    .map((entry) => entry.toolCallId));
  const children = new Map<string, ProcessEntry[]>();
  for (const entry of entries) {
    if (entry.kind !== "tool" || entry.parentToolCallId === null || !parents.has(entry.parentToolCallId)) continue;
    const bucket = children.get(entry.parentToolCallId);
    if (bucket) bucket.push(entry);
    else children.set(entry.parentToolCallId, [entry]);
  }
  const emitted = new Set<string>();
  const items: ProcessItem[] = [];
  const visit = (entry: ProcessEntry, depth: number) => {
    if (emitted.has(entry.id)) return;
    emitted.add(entry.id);
    items.push({ entry, depth });
    if (entry.kind !== "tool") return;
    for (const child of children.get(entry.toolCallId) ?? []) {
      if (!emitted.has(child.id)) visit(child, depth + 1);
    }
  };
  for (const entry of entries) {
    if (entry.kind === "tool" && entry.parentToolCallId !== null && parents.has(entry.parentToolCallId)) continue;
    visit(entry, entry.kind === "tool" && entry.parentToolCallId !== null ? 1 : 0);
  }
  for (const entry of entries) visit(entry, 1);
  return items;
}

export type ToolProcessItem = { readonly entry: ToolEntry; readonly depth: number };

export type ProcessSegment =
  | { readonly kind: "thinking"; readonly entries: readonly ThinkingEntry[] }
  | { readonly kind: "tools"; readonly items: readonly ToolProcessItem[] };

/**
 * Split a process into in-order thinking rows and tool-call clusters. The
 * screen keeps the tool items inside their own collapsible section so they are
 * never flattened into the transcript.
 */
export function processSegments(entries: readonly ProcessEntry[]): readonly ProcessSegment[] {
  const segments: ProcessSegment[] = [];
  let tools: ToolEntry[] = [];
  const flushTools = () => {
    if (!tools.length) return;
    const items = processItems(tools).flatMap((item): ToolProcessItem[] =>
      item.entry.kind === "tool" ? [{ entry: item.entry, depth: item.depth }] : []);
    segments.push({ kind: "tools", items });
    tools = [];
  };
  for (const entry of entries) {
    if (entry.kind === "tool") {
      tools.push(entry);
      continue;
    }
    flushTools();
    const last = segments.at(-1);
    if (last?.kind === "thinking") {
      segments[segments.length - 1] = { kind: "thinking", entries: [...last.entries, entry] };
    } else {
      segments.push({ kind: "thinking", entries: [entry] });
    }
  }
  flushTools();
  return segments;
}
