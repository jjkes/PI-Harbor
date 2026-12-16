import type { DelegationStatus, ToolDelegation, TranscriptEntry } from "./transcript";
import { delegationLifecycleKind, isDelegationStartTool } from "./tool-display";

/*
 * The phone's reading of the session's delegation graph.
 *
 * The Desktop transcript draws one topology per fan-out; this module folds the
 * same Task rows, lifecycle snapshots (`TaskWait`/`TaskList`/`TaskStop`) and
 * nested tool rows into one tree rooted at the main agent. A resumable
 * delegation stays one node, and a nested Task sits under the delegate whose
 * own call started it. Only bounded metadata from the transcript enters the
 * model; raw tool output and workspace paths never do.
 */

export type AgentNodeStatus = DelegationStatus | "idle";

export type AgentToolActivity = {
  readonly id: string;
  readonly toolCallId: string;
  readonly name: string;
  readonly status: "running" | "done" | "failed";
  readonly summary: string;
  readonly agentName: string | null;
};

export type AgentNode = {
  readonly id: string;
  readonly parentId: string | null;
  readonly agentName: string | null;
  /** Best human label: task description, then agent name, then unnamed. */
  readonly label: string | null;
  readonly description: string | null;
  readonly task: string | null;
  readonly status: AgentNodeStatus;
  readonly modelId: string | null;
  readonly thinkingLevel: string | null;
  readonly toolCount: number;
  readonly turnCount: number;
  readonly startedAt: number | null;
  readonly completedAt: number | null;
  readonly tools: readonly AgentToolActivity[];
  readonly children: readonly AgentNode[];
  readonly depth: number;
};

export type AgentGraph = {
  readonly root: AgentNode;
  /** Delegates only; the root main agent is not counted. */
  readonly total: number;
  readonly running: number;
  readonly completed: number;
  readonly issues: number;
};

const TERMINAL_STATUSES: ReadonlySet<DelegationStatus> = new Set<DelegationStatus>([
  "completed", "timed_out", "aborted", "failed", "stopped", "denied",
]);

function isActiveStatus(status: DelegationStatus): boolean {
  return status === "running" || status === "queued";
}

function nextStatus(current: DelegationStatus | null, incoming: DelegationStatus): DelegationStatus {
  if (current && TERMINAL_STATUSES.has(current) && !TERMINAL_STATUSES.has(incoming)) return current;
  return incoming;
}

type Draft = {
  id: string;
  aliases: Set<string>;
  parentToolCallId: string | null;
  ownerDelegationId: string | null;
  agentName: string | null;
  description: string | null;
  task: string | null;
  modelId: string | null;
  thinkingLevel: string | null;
  delegationId: string | null;
  status: DelegationStatus | null;
  entryStatus: "running" | "done" | "failed";
  startedAt: number | null;
  completedAt: number | null;
  turns: number | null;
  toolCalls: number | null;
  order: number;
  tools: AgentToolActivity[];
  children: AgentNode[];
  parentId: string | null;
  depth: number;
};

function draftFromTask(entry: Extract<TranscriptEntry, { kind: "tool" }>, order: number): Draft {
  const delegation: ToolDelegation | null = entry.delegation;
  return {
    id: entry.toolCallId,
    aliases: new Set([entry.toolCallId]),
    parentToolCallId: entry.parentToolCallId,
    ownerDelegationId: delegation?.ownerDelegationId ?? null,
    agentName: delegation?.agent ?? entry.agentName,
    description: delegation?.description ?? null,
    task: delegation?.task ?? null,
    modelId: delegation?.modelId ?? null,
    thinkingLevel: delegation?.thinkingLevel ?? null,
    delegationId: delegation?.delegationId ?? null,
    status: delegation?.status ?? null,
    entryStatus: entry.status,
    startedAt: delegation?.startedAt ?? null,
    completedAt: delegation?.completedAt ?? null,
    turns: delegation?.turns ?? null,
    toolCalls: delegation?.toolCalls ?? null,
    order,
    tools: [],
    children: [],
    parentId: null,
    depth: 1,
  };
}

function applyTaskFields(draft: Draft, entry: Extract<TranscriptEntry, { kind: "tool" }>): void {
  const delegation = entry.delegation;
  if (delegation) {
    if (delegation.agent) draft.agentName = delegation.agent;
    if (delegation.description) draft.description = delegation.description;
    if (delegation.task) draft.task = delegation.task;
    if (delegation.modelId) draft.modelId = delegation.modelId;
    if (delegation.thinkingLevel) draft.thinkingLevel = delegation.thinkingLevel;
    if (delegation.delegationId) draft.delegationId = delegation.delegationId;
    if (delegation.ownerDelegationId) draft.ownerDelegationId = delegation.ownerDelegationId;
    if (delegation.startedAt !== null) draft.startedAt = delegation.startedAt;
    if (delegation.completedAt !== null) draft.completedAt = delegation.completedAt;
    if (delegation.turns !== null) draft.turns = delegation.turns;
    if (delegation.toolCalls !== null) draft.toolCalls = delegation.toolCalls;
    if (delegation.status) draft.status = nextStatus(draft.status, delegation.status);
  }
  draft.entryStatus = entry.status;
}

function fallbackStatus(draft: Draft): DelegationStatus {
  if (draft.status) return draft.status;
  if (draft.entryStatus === "running") return "running";
  if (draft.entryStatus === "failed") return "failed";
  return "completed";
}

function placeholderDraft(
  id: string,
  agentName: string | null,
  entryStatus: "running" | "done" | "failed",
  order: number,
): Draft {
  return {
    id,
    aliases: new Set([id]),
    parentToolCallId: null,
    ownerDelegationId: null,
    agentName,
    description: null,
    task: null,
    modelId: null,
    thinkingLevel: null,
    delegationId: null,
    status: null,
    entryStatus,
    startedAt: null,
    completedAt: null,
    turns: null,
    toolCalls: null,
    order,
    tools: [],
    children: [],
    parentId: null,
    depth: 1,
  };
}

function frozenNode(draft: Draft): AgentNode {
  const toolCount = Math.max(draft.toolCalls ?? 0, draft.tools.length);
  const label = draft.description ?? draft.agentName ?? null;
  return {
    id: draft.id,
    parentId: draft.parentId,
    agentName: draft.agentName,
    label,
    description: draft.description,
    task: draft.task,
    status: draft.status ?? fallbackStatus(draft),
    modelId: draft.modelId,
    thinkingLevel: draft.thinkingLevel,
    toolCount,
    turnCount: draft.turns ?? 0,
    startedAt: draft.startedAt,
    completedAt: draft.completedAt,
    tools: draft.tools,
    children: draft.children,
    depth: draft.depth,
  };
}

const EMPTY_ROOT: AgentNode = {
  id: "root",
  parentId: null,
  agentName: null,
  label: null,
  description: null,
  task: null,
  status: "idle",
  modelId: null,
  thinkingLevel: null,
  toolCount: 0,
  turnCount: 0,
  startedAt: null,
  completedAt: null,
  tools: [],
  children: [],
  depth: 0,
};

export const emptyAgentGraph: AgentGraph = {
  root: EMPTY_ROOT,
  total: 0,
  running: 0,
  completed: 0,
  issues: 0,
};

export function buildAgentGraph(
  entries: readonly TranscriptEntry[],
  options: { readonly active?: boolean } = {},
): AgentGraph {
  const active = options.active === true;
  const drafts: Draft[] = [];
  const byToolCallId = new Map<string, Draft>();
  const byDelegationId = new Map<string, Draft>();
  let order = 0;

  // 1. Task/subagent calls become delegate nodes; resume calls reuse their chain.
  for (const entry of entries) {
    if (entry.kind !== "tool" || !isDelegationStartTool(entry.name)) continue;
    const delegation = entry.delegation;
    const resume = delegation?.resume ?? null;
    const resultId = delegation?.delegationId ?? null;
    let draft = (resume ? byDelegationId.get(resume) : undefined) ??
      (resultId ? byDelegationId.get(resultId) : undefined);
    if (draft === undefined) {
      draft = draftFromTask(entry, order++);
      drafts.push(draft);
      // A resumed chain may already have attached child tools under a new call id;
      // the node itself carries all aliases from now on.
      byToolCallId.set(entry.toolCallId, draft);
    } else {
      byToolCallId.set(entry.toolCallId, draft);
      draft.aliases.add(entry.toolCallId);
    }
    applyTaskFields(draft, entry);
    if (delegation?.status) draft.status = nextStatus(draft.status, delegation.status);
    if (draft.delegationId) byDelegationId.set(draft.delegationId, draft);
    if (resultId) byDelegationId.set(resultId, draft);
    if (resume) byDelegationId.set(resume, draft);
  }

  // 2. TaskWait/TaskList/TaskStop snapshots settle the delegates they name.
  for (const entry of entries) {
    if (entry.kind !== "tool" || entry.delegation === null) continue;
    if (isDelegationStartTool(entry.name) || delegationLifecycleKind(entry.name) === null) continue;
    for (const update of entry.delegation.updates) {
      const draft = byDelegationId.get(update.delegationId);
      if (!draft) continue;
      if (update.status) draft.status = nextStatus(draft.status, update.status);
      if (update.completedAt !== null) draft.completedAt = update.completedAt;
    }
  }

  // 3. Nested tool rows belong to the Task call that owns them. A missing Task
  // (history window cut before it) becomes a named placeholder so its work is
  // still attributed to the right agent.
  function placeholderFor(parentToolCallId: string, agentName: string | null, entryStatus: "running" | "done" | "failed"): Draft {
    let draft = byToolCallId.get(parentToolCallId);
    if (draft) {
      if (!draft.agentName && agentName) draft.agentName = agentName;
      return draft;
    }
    draft = placeholderDraft(parentToolCallId, agentName, entryStatus, order++);
    drafts.push(draft);
    byToolCallId.set(parentToolCallId, draft);
    return draft;
  }

  for (const entry of entries) {
    if (entry.kind !== "tool") continue;
    if (isDelegationStartTool(entry.name) || delegationLifecycleKind(entry.name) !== null) continue;
    const parentToolCallId = entry.parentToolCallId;
    if (!parentToolCallId) continue;
    const owner = byToolCallId.get(parentToolCallId);
    if (!owner && !entry.agentName) continue;
    const draft = owner ?? placeholderFor(parentToolCallId, entry.agentName, entry.status);
    draft.tools.push({
      id: entry.id,
      toolCallId: entry.toolCallId,
      name: entry.name,
      status: entry.status,
      summary: entry.summary || entry.argsPreview,
      agentName: entry.agentName,
    });
  }

  // Subagent text with no Task row in the loaded window still gets a node.
  for (const entry of entries) {
    if (entry.kind !== "body" && entry.kind !== "thinking") continue;
    const parentToolCallId = entry.parentToolCallId;
    if (!parentToolCallId || byToolCallId.has(parentToolCallId)) continue;
    if (!entry.agentName) continue;
    placeholderFor(parentToolCallId, entry.agentName, entry.streaming ? "running" : "done");
  }

  // 4. Resolve parents after every alias exists; a resume's newer call can
  // attach its own nested calls to the same node.
  for (const draft of drafts) {
    let parent: Draft | undefined;
    if (draft.parentToolCallId) parent = byToolCallId.get(draft.parentToolCallId);
    if (!parent && draft.ownerDelegationId) parent = byDelegationId.get(draft.ownerDelegationId);
    if (parent === draft) parent = undefined;
    draft.parentId = parent ? parent.id : null;
  }

  // 5. Settle statuses: a session that is no longer running cannot leave an
  // ordinary delegate in a live state (Desktop's turn-liveness rule).
  for (const draft of drafts) {
    let status = fallbackStatus(draft);
    if (!active && isActiveStatus(status)) status = "aborted";
    draft.status = status;
  }

  // 6. Freeze the tree. Children are built from the parentId links; running
  // work sorts first, then dispatch order, so active delegates stay visible.
  const byId = new Map(drafts.map((draft) => [draft.id, draft]));
  function freeze(draft: Draft, depth: number, seen: Set<string>): AgentNode {
    draft.depth = depth;
    draft.children = drafts
      .filter((candidate) => candidate.parentId === draft.id && !seen.has(candidate.id))
      .sort((left, right) => {
        const leftActive = isActiveStatus(left.status ?? fallbackStatus(left)) ? 0 : 1;
        const rightActive = isActiveStatus(right.status ?? fallbackStatus(right)) ? 0 : 1;
        return leftActive - rightActive || left.order - right.order;
      })
      .map((child) => {
        const nextSeen = new Set(seen);
        nextSeen.add(child.id);
        return freeze(child, depth + 1, nextSeen);
      });
    return frozenNode(draft);
  }
  // A cycle is impossible through the Task tool, but repeated resume ids could
  // still produce one; `seen` keeps a bad graph finite.
  const roots = drafts
    .filter((draft) => draft.parentId === null || !byId.has(draft.parentId))
    .sort((left, right) => {
      const leftActive = isActiveStatus(left.status ?? fallbackStatus(left)) ? 0 : 1;
      const rightActive = isActiveStatus(right.status ?? fallbackStatus(right)) ? 0 : 1;
      return leftActive - rightActive || left.order - right.order;
    });
  const children = roots.map((draft) => freeze(draft, 1, new Set([draft.id])));
  const root: AgentNode = {
    ...EMPTY_ROOT,
    status: active ? "running" : "idle",
    children,
  };
  let running = 0;
  let completed = 0;
  let issues = 0;
  for (const draft of drafts) {
    const status = draft.status ?? fallbackStatus(draft);
    if (isActiveStatus(status)) running += 1;
    else if (status === "completed") completed += 1;
    else issues += 1;
  }
  return { root, total: drafts.length, running, completed, issues };
}
