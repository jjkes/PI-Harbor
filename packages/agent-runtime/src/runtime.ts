import {
  MAX_MUTATION_RECOVERY_FAILURES, BASH_PATCH_FAILURE_KEY,
  RECOVERABLE_MUTATION_ERROR_CODES, mutationFailureKey, isPatchCommand,
  mutationTerminationAdvice, mutationTerminationMessage,
} from "./mutation-recovery.js";
import { DESKTOP_AGENT_IDENTITY } from "./agent-identity.js";
import { resolveMcpToolSelection } from "./mcp-tool-selection.js";
import { BatchPlanner, withBatchTurn } from "./batch-planner.js";
import { TOOL_EXECUTION_SPECS, resolveBatchExecutionMode, toolExecutionMode, withDynamicBatchExecutionMode } from "./tool-execution-policy.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { TOOL_ACTIVATION_SECTION, toolDeclarationPolicy, toolActivationSection, restoredToolActivation, syncToolActivation, type ToolDeclarationPolicy } from "./fixed-tool-declarations.js";
import { SystemTranscriptJournal } from "./system-transcript-journal.js";
import { planWorkspaceRequiredResult } from "./plan-workspace-error.js";
import { accountModelStream } from "./request-usage.js";
import { modeToolDenial, retainModeToolDeclaration, withModeExecutionGuard } from "./mode-tool-access.js";
import { requestExtensionUi } from "./extensions/ui-request.js";
import { readLocalRequestErrorDetails } from "./local-request-errors.js";
import { isValidToolCall, recoverMalformedToolCalls } from "./tool-call-recovery.js";
import { imageGenerationDescription, imageGenerationParameters } from "./image-generation/tool.js";
import { todoWriteDescription, todoWriteParameters } from "./todo-tool.js";
import {
  confirmTodoReminder,
  createTodoReminderState,
  decideTodoReminder,
  observeTodoBatch,
  observeTodoToolCall,
  startTodoReminderRun,
  type TodoReminderState,
} from "./todo-progress-reminder.js";
import {
  PLAN_DEBATE_TOOL_NAME,
  planDebateDescription,
  planDebateLiveRoundResult,
  planDebateParameters,
  planDebateProposedResult,
  planDebateResolveIntegrator,
  planDebateRoundRequest,
  planDebateToolResult,
  planDebateUserOnlyResult,
  validatePlanDebateRoles,
  type PlanDebateValidation,
} from "./plan-debate.js";
import {
  advancePlanDebate,
  createPlanDebateRun,
  planDebateBrief,
  planDebateLabel,
  planDebateMarkStarted,
  planDebateParsedSynthesis,
  planDebatePendingStarts,
  planDebateRecordSettlement,
  planDebateSeatHandle,
  startPlanDebate,
  type PlanDebateOutcome,
  type PlanDebateParsedSynthesis,
  type PlanDebatePhase,
  type PlanDebateRoleProposal,
  type PlanDebateRun,
  type PlanDebateStart,
} from "./plan-debate-driver.js";
import {
  PlanDebateArtifactWriter,
  planDebateSessionRootDirectory,
  planDebateSessionRoundDirectory,
  removePlanDebateRound,
  withPlanDebateRetryLock,
} from "./plan-debate-artifacts.js";
import {
  recoverPlanDebateRound,
  type RecoveredPlanDebateRound,
} from "./plan-debate-round-recovery.js";
import { createJevClassifierTool } from "./jev-classifier-tool.js";
import { scheduledToolParameters, scheduledToolDescriptions } from "./scheduled-tools.js";
import { withPiFileOpToolNames } from "./pi-file-ops.js";
import { remoteMutationIdentity } from "./remote-workspace.js";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  settledDelegationMessage,
  taskMessageSnapshot,
} from "./delegation-message.js";
import {
  Agent,
  type AgentContext,
  type AgentEvent,
  type AgentLoopTurnUpdate,
  type AgentMessage,
  type AgentTool,
  type AgentToolResult,
  type AfterToolCallContext,
  type AfterToolCallResult,
  type BeforeToolCallContext,
  type BeforeToolCallResult,
  type PrepareNextTurnContext,
} from "@earendil-works/pi-agent-core";
import {
  isContextOverflow,
  getCurrentTools,
  getToolStateChanges,
  toToolDeclaration,
  type Api,
  type AssistantMessage,
  type Model,
  type Models,
  type SimpleStreamOptions,
  type Usage,
  type UserMessage,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
  DEFAULT_COMMAND_TIMEOUT_MS,
  OAUTH_AUTH_KIND,
  type TrustedExtensionCommand,
  type TrustedExtensionDiagnostic,
  type TrustedExtensionSpec,
  type TrustedExtensionUiResponse,
} from "@pi-harbor/shared";
import type {
  TrustedExtensionRunner,
  RegisteredTrustedExtensionAgent,
  TrustedExtensionBridge,
} from "./extensions/runner.js";
import type {
  AgentActivity,
  AgentActivityAgent,
  AgentActivityAgentPhase,
  AgentActivityError,
  AgentEventEnvelope,
  AgentStatus,
  AskToolQuestion,
  AskToolRequest,
  AskToolResolution,
  ContextCompactionFallback,
  CommandShellOption,
  ContextCompactionReason,
  ContextCompactionRecord,
  ContextCompactionSettings,
  MessageUsage,
  Mode,
  PlanExecution,
  PlanProposal,
  PlanningState,
  Risk,
  SubagentDefinition,
  SessionThinkingLevel,
  SubagentThinkingLevel,
  ThinkingLevel,
  TeamGateKind,
  ToolTokenUsage,
  UiMessage,
} from "@pi-harbor/shared";
import {
  addUsage,
  checkpointGeneration,
  contextCompactionMark,
  cumulativeDelta,
  DEFAULT_SUBAGENT_PERMISSION,
  askToolOptionLabel,
  formatAskToolOutput,
  formatSessionMessage,
  hostedSearchFromMessage,
  isCommandShellOption,
  isAskToolQuestionWithinLimit,
  isToolProgressParams,
  MAX_ASK_TOOL_QUESTION_CHARS,
  MAX_SUBAGENT_CONCURRENCY,
  TEAM_GATE_KINDS,
  normalizeAskToolOption,
  normalizeSubagentName,
  proposalKindForMode,
  resolveSubagentToolNames,
  subagentModelKey,
  subagentToolsLabel,
  type ProposalKind,
  type SubagentPermission,
  GEN_UI_SKILL_ID,
  BROWSER_PLAN_SAFE_ACTIONS,
  BROWSER_ACTIONS,
  browserActionClass,
} from "@pi-harbor/shared";
import { createStreamCoalescer, type StreamCoalescer } from "./stream-coalescer.js";
import {
  ToolCallDraftTracker,
  toolCallsWillExecute,
  type ToolDraftAgentEvent,
} from "./tool-call-drafts.js";
import { checkGenUiFragment, genUiFragmentCheckNote, isGenUiFragmentPath } from "./gen-ui-fragment-check.js";
import type { RuntimeHost } from "./host-client.js";
import { classifyAgentError } from "./agent-errors.js";
import {
  captureAssistantProviderReplay,
  providerReplayForBubble,
} from "./assistant-provider-replay.js";
import {
  assistantContent,
  isRecord,
  nowIso,
  timestampMs,
  toJsonObject,
  toJsonValue,
  truncateTextWithMarker,
  usageFromPi,
  usageToPi,
} from "./agent-messages.js";
import { hostToolResultContent } from "./host-tool-result.js";
import type { SideQuestionSnapshot } from "./btw/btw-types.js";
import { withExplicitRequired } from "./tool-schema.js";
import { buildSessionContext } from "./session-context.js";
import {
  collectMessageFileOperations,
  prepareCompaction,
} from "./pi-runtime-compaction-plan.js";
import { compact } from "./pi-runtime-compaction-summary.js";
import {
  ESTIMATED_TEXT_CHARS_PER_TOKEN,
  estimateContextTokens,
  estimateTokens,
} from "./pi-runtime-estimates.js";
import { convertToLlm } from "./pi-runtime-messages.js";
import type {
  CompactionEntry,
  CompactionPreparation,
  CompactionSettings,
  Entry,
  MessageEntry,
} from "./pi-runtime-types.js";
import {
  initialSystemTranscript,
  CONTEXT_BUDGET_SECTION,
  syncSystemSections,
  systemTranscriptCheckpoint,
  removeTrailingAssistantMessages,
  rebuildSystemTranscript,
  replaceSystemPrompt,
  systemPromptContent,
  withTodoProgressNote,
} from "./system-transcript.js";
import {
  dedupeToolCallMessages,
  createToolCallIdentity,
  reportDuplicateToolCallDrop,
} from "./tool-call-dedupe.js";
import {
  apiBindingForProviderModel,
  buildProviderModel,
  copilotRequestHeaders,
  createExtensionAgentModels,
  createProviderModels,
  DEFAULT_CONTEXT_WINDOW,
  providerRequestFetch,
  providerRequestKey,
  type RuntimeProviderConfig,
} from "./provider-binding.js";
import {
  contextBudgetFor,
  automaticCompactionThresholdFor,
  contextBudgetLimitsFor,
  retainedUserMessageBudget,
  type ContextBudget,
} from "./context-budget.js";
import { PathMutex } from "./path-lock.js";
import { DelegationChainRegistry } from "./delegation-chain.js";
import {
  DelegationRegistry,
  type DelegationRecord,
} from "./delegation-registry.js";
export type { DelegationRecord, DelegationStatus } from "./delegation-registry.js";
import {
  isNonRegistryAgentSpawner,
  assertNestedStartAllowed,
  nestedCatalogFor,
  teamTaskDescription,
  TeamPolicyError,
} from "./team-policy.js";
import { delegationGuidance } from "./delegation-guidance.js";
import {
  extractReadFiles,
  isReadOnlyToolName,
  listedReadFiles,
  originalTaskFromTranscript,
  rebuildChainsFromTranscript,
  selectChainRows,
  seedDelegateMessages,
  type DelegationChain,
} from "./delegation-history.js";
import {
  clampOutputToContext,
  effectiveModelContextWindow,
  estimateOutputCapInputTokens,
  requestTranscript,
} from "./output-cap.js";
import {
  composeSubagentSystemPrompt,
  MAX_SUBAGENT_REPORT_CHARS,
  SubagentRun,
  SUBAGENT_LIST_TOOL_NAME,
  SUBAGENT_STOP_TOOL_NAME,
  SUBAGENT_TOOL_NAME,
  SUBAGENT_WAIT_TOOL_NAME,
  type SubagentRunResult,
  type SubagentChildrenPort,
  type SubagentToolOutcome,
} from "./subagent.js";
import {
  type SubagentFallbackModel,
  withCoordinatorFallback,
} from "./subagent-recovery.js";
import { PATH_ARG_ALIASES } from "./tool-path-args.js";
import {
  composeModeSystemPrompt,
  DEFAULT_RUNTIME_SYSTEM_PROMPT,
} from "./mode-prompts.js";
import { agentThinkingLevel, clampThinkingLevel, omitThinkingModel } from "./thinking-level.js";
import {
  alignRetainedReasoningIdentity,
  harvestRetainedReasoning,
  type ReasoningReplayIdentity,
} from "./reasoning-replay.js";
import { genericModelConfig, visionFromModelConfig } from "./model-capabilities.js";
import type { ProjectInstructions } from "./project-instructions.js";
import { projectInstructionsPrompt } from "./project-instructions-prompt.js";
import type { CustomSystemPrompt } from "./custom-system-prompt.js";
import { projectMemoryPrompt } from "./project-memory-prompt.js";
import {
  pluginSkillsPrompt,
  pluginSkillsPromptSections,
  SKILL_TOOL_NAME,
  type PluginSkillDef,
} from "./plugin-skills-prompt.js";
import { pluginSkillsDigest } from "./plugin-skills.js";
import {
  openCodeEndpointFromProvider,
  withOpenCodeSessionHeaders,
} from "./opencode-session-headers.js";
import { withFastModeOptions } from "./fast-mode.js";
import { withSessionAffinityOptions } from "./session-affinity.js";
import { withToolPairingOptions } from "./tool-pairing.js";
import { withCompactionRequestHeaders } from "./compaction-request.js";
import type { CompactionRequestShape } from "./compaction-diagnostics.js";
import {
  addSummaryUsage,
  compactionSummaryInputLimit,
  compactionSummaryOutputBudget,
  compactionSummaryReserveTokens,
  COMPACTION_SUMMARY_RETRY_POLICY,
  estimateSummaryPromptTokens,
  planSummaryChunks,
  reduceSummaryInput,
} from "./compaction-summary-input.js";
import {
  CHECKPOINT_TRUNCATION_MARKER,
  COMPACTION_RETAINED_TAIL_SHAPE,
  replayRetainedTail,
  selectRecentTail,
} from "./compaction-tail.js";
import {
  mergeProviderHeaders,
  providerHeadersEqual,
  withProviderHeaders,
} from "./provider-headers.js";
import {
  captureProviderResponse,
  classifyProviderError,
  createProviderRetryStream,
  delayWithAbort,
  PROVIDER_RATE_LIMIT_MAX_RETRIES,
  PROVIDER_TRANSIENT_MAX_RETRIES,
  carriesRetryDelayHeaders,
  isTransientProviderRetryCode,
  providerRateLimitDelayMs,
  providerSetupRetryDelayMs,
  streamIdleTimeoutMs,
  withStreamIdleTimeout,
} from "./provider-retry.js";

import {
  ContextEstimateCalibration,
  type ContextCalibration,
} from "./context-calibration.js";

import { rebuildNodeNetworkTransport } from "./node-proxy.js";
import {
  createProviderTransportHealth,
  explainsProviderFetchFailure,
  withProviderFetchFailure,
  type ProviderFetchFailure,
  type ProviderTransportHealth,
} from "./provider-transport-recovery.js";
import { rankToolSearch } from "./tool-search-terms.js";
import { promptContent, type RuntimePrompt } from "./prompt-content.js";
import {
  isMissingToolResultPlaceholder,
  projectHistoryEntries,
  TOOL_SEARCH_NAME,
  toolResultFromUi,
  toolSearchActivatedNames,
} from "./history-projection.js";

export type { RuntimeProviderConfig } from "./provider-binding.js";
export type { RuntimePrompt, RuntimePromptAttachment } from "./prompt-content.js";
export { sessionReferenceBlock } from "./prompt-content.js";
export { TOOL_SEARCH_NAME, toolResultFromUi } from "./history-projection.js";


// pi-ai's adapter retry is disabled here so setup and mid-stream 429s share
// one runtime-owned budget instead of multiplying nested retry loops.
const PROVIDER_REQUEST_MAX_RETRIES = 0;

/** Narrow view of the `tool_end` agent event; the envelope carries the rest. */
type ToolEndEvent = {
  type: "tool_end";
  toolCallId: string;
  result: unknown;
  isError?: boolean;
};

/** Narrow view of the `tool_start` agent event; the envelope carries the rest. */
type ToolStartEvent = {
  type: "tool_start";
  toolCallId: string;
  toolName: string;
  args?: unknown;
};

/**
 * Result of starting one delegation. The `Task` tool handler turns this into
 * its tool result; a quality-gate start turns a failure into a diagnostic and
 * a settled record, because a gate never blocks the parent round.
 */
type SubagentStartOutcome =
  | { ok: true; text: string; details: Record<string, unknown> }
  | { ok: false; message: string };

export const ASK_TOOL_NAME = "asktool";
const DELEGATION_MODEL_OPT_IN_GUIDANCE =
  'To authorize a model override, open Settings → Models, edit the service or account, expand its model Advanced settings, enable "Available for AI delegation", and save. Use an exact key from the delegation catalog; never guess a provider/model key.';
const DELEGATION_DEFAULT_MODEL_GUIDANCE =
  "Omit the `model` parameter on Task to use the definition's default model, or inherit the parent conversation's selected model when no default is pinned. Repeating the definition's own Default model key is the same as omitting `model`.";
/**
 * `TaskWait` blocks the turn, and the model picks the timeout, so the ceiling
 * is what bounds how long a session can look hung with no way to intervene.
 * Expiry is not a failure and does not stop the delegates (D328) — the wait
 * returns a heartbeat plus any finished reports, and the runtime delivers the
 * rest when they finish even if the parent already stopped calling tools.
 */
const TASKWAIT_DEFAULT_TIMEOUT_SECONDS = 600;
const TASKWAIT_MAX_TIMEOUT_SECONDS = 900;
/**
 * A `TaskWait` result is the parent's context; like a delegate's report, it
 * must not become the context problem delegation exists to avoid.
 */
const MAX_TASKWAIT_RESULT_CHARS = 50_000;

const SUBAGENT_TOOL_FAMILY = new Set([
  SUBAGENT_TOOL_NAME,
  SUBAGENT_WAIT_TOOL_NAME,
  SUBAGENT_LIST_TOOL_NAME,
  SUBAGENT_STOP_TOOL_NAME,
]);

/** Short label a gate run shows in the topology. */
function gateLabel(kind: TeamGateKind): string {
  return kind === "review" ? "Code review" : "QA pass";
}

/**
 * The brief a gate run receives. A gate cannot see the parent conversation, so
 * the settled delegate's own report is its only context: what it did, what it
 * changed, and what it claims to have verified.
 */
function gateBrief(kind: TeamGateKind, record: DelegationRecord): string {
  const report = record.result?.report?.trim() ?? "";
  const heading = kind === "review"
    ? `Review the work the ${record.agentName} subagent just finished.`
    : `Verify the work the ${record.agentName} subagent just finished.`;
  const ask = kind === "review"
    ? "Report concrete defects with file paths and line numbers, plus any missing test coverage. State explicitly whether the change is sound enough to land."
    : "Run the repository's relevant checks and report what passed, what failed, and any result you could not verify. State explicitly whether the round passes QA.";
  return [
    heading,
    ask,
    `The delegate's outcome was \`${record.status}\`.`,
    "",
    "Its report follows.",
    "",
    report || "(the delegate returned an empty report)",
  ].join("\n");
}

function delegationSummary(record: DelegationRecord): Record<string, unknown> {
  return {
    delegationId: record.delegationId,
    depth: record.depth,
    ownerDelegationId: record.ownerDelegationId,
    agent: record.agentName,
    modelId: record.modelId,
    thinkingLevel: record.thinkingLevel,
    status: record.status,
    startedAt: record.startedAt,
    turns: record.result?.turns ?? record.turns,
    toolCalls: record.result?.toolCalls ?? record.toolCalls,
    ...(record.lastToolName ? { lastToolName: record.lastToolName } : {}),
    ...(record.completedAt ? { completedAt: record.completedAt } : {}),
    ...(record.result?.modelFailures ? { modelFailures: record.result.modelFailures } : {}),
    // The delegate's own token spend, so a settled topology node reports what
    // the runtime measured instead of re-deriving it from transcript rows.
    ...(record.result?.usage ? { usage: record.result.usage } : {}),
    ...(record.result?.error ? { error: record.result.error } : {}),
    // A delegate that compacted or lost history says so in its lifecycle
    // details, not only in the report text (ADR 0299, decision 4).
    ...(record.result?.contextCompactions
      ? { contextCompactions: record.result.contextCompactions }
      : {}),
    ...(record.result?.contextDegraded
      ? { contextDegraded: record.result.contextDegraded }
      : {}),
    ...(record.result?.scratchReportPath
      ? { scratchReportPath: record.result.scratchReportPath }
      : {}),
    ...(record.resumedFrom ? { resumedFrom: record.resumedFrom } : {}),
    ...(record.modelChangedFrom
      ? { modelChangedFrom: record.modelChangedFrom }
      : {}),
    // A plan-debate delegate says which phase and round it belongs to, so the
    // renderer can group the pipeline's nodes without a second channel. The
    // settled report rides along for the same reason: the panel reads a draft
    // from the row it already has instead of rebuilding a markdown pipeline.
    ...(record.planDebate
      ? {
          phase: record.planDebate.phase,
          debateRound: record.planDebate.round,
          debateRole: record.planDebate.role,
          debateSeat: record.planDebate.seat,
          ...(debateReport(record) ? { debateReport: debateReport(record) } : {}),
        }
      : {}),
  };
}

/**
 * A debate document as the panel reads it: bounded, because a delegate's report
 * must not turn one transcript row into a second context.
 */
const MAX_DEBATE_REPORT_CHARS = 20_000;

/**
 * How long an issued debate seat may stay unsettled before the driver retires
 * it. It is a backstop, not a deadline for the delegate: a healthy draft,
 * critique or merge finishes far sooner, and a seat that outlives it is one
 * whose run will never report, which would otherwise hold its phase — and the
 * whole round — open for the rest of the session.
 */
export const PLAN_DEBATE_SEAT_WATCHDOG_MS = 15 * 60_000;
const DELEGATION_CANCELLATION_WAIT_MS = 5_000;
/** How often the sweep looks for overdue seats; only armed while one exists. */
const PLAN_DEBATE_WATCHDOG_POLL_MS = 30_000;

function debateReport(record: DelegationRecord): string | undefined {
  const report = record.result?.report?.trim();
  if (!report) return undefined;
  return report.length > MAX_DEBATE_REPORT_CHARS
    ? `${report.slice(0, MAX_DEBATE_REPORT_CHARS)}\n\n[truncated: the full report is in the delegate transcript]`
    : report;
}

/** A settled record's status, in the driver's vocabulary. */
function planDebateOutcome(record: DelegationRecord | undefined): PlanDebateOutcome {
  if (record?.status === "completed") return "complete";
  if (record?.status === "stopped") return "stopped";
  return "failed";
}

function elapsedSeconds(record: DelegationRecord, now = Date.now()): number {
  const end = record.completedAt ?? now;
  return Math.max(1, Math.round((end - record.startedAt) / 1000));
}

function agentActivityEqual(
  left?: AgentActivity,
  right?: AgentActivity,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function waitingSubagentSnapshot(
  record: DelegationRecord,
): AgentActivityAgent {
  return {
    name: record.agentName,
    ...(record.lastPhase ? { lastPhase: record.lastPhase } : {}),
    ...(record.lastToolName ? { lastToolName: record.lastToolName } : {}),
  };
}

function waitingSubagentsActivity(
  targets: DelegationRecord[],
  since: number,
): Extract<AgentActivity, { phase: "waiting-subagents" }> {
  const running = targets.filter((record) => record.status === "running");
  return {
    phase: "waiting-subagents",
    since,
    subagentCount: running.length,
    ...(running.length > 0
      ? { agents: running.map(waitingSubagentSnapshot) }
      : {}),
  };
}

function formatDelegationHeartbeat(record: DelegationRecord): string {
  const parts = [
    `${record.agentName} (${record.delegationId})`,
    record.status,
    `${elapsedSeconds(record)}s`,
  ];
  const turns = record.result?.turns ?? record.turns;
  const toolCalls = record.result?.toolCalls ?? record.toolCalls;
  if (turns > 0) parts.push(`${turns} turns`);
  if (toolCalls > 0) parts.push(`${toolCalls} tool calls`);
  if (record.lastToolName) parts.push(`last tool ${record.lastToolName}`);
  return parts.join(", ");
}

const DELEGATION_RESUME_PROMPT =
  "The following subagents have finished. Integrate their reports and continue the user's original task. Call TaskStop only if you have decided a still-running delegate should not continue.";

/** Join delegation results into one bounded text block for the model. */
function formatDelegationResults(
  results: Array<{ delegationId: string; agent: string; status: string; report: string }>,
  note?: string,
): { text: string; includedDelegationIds: Set<string> } {
  const parts: string[] = [];
  const includedDelegationIds = new Set<string>();
  let total = 0;
  let omitted = 0;
  for (const result of results) {
    const block = `## ${result.agent} (${result.delegationId}) — ${result.status}\n${result.report}`;
    if (total + block.length > MAX_TASKWAIT_RESULT_CHARS) {
      omitted += 1;
      continue;
    }
    parts.push(block);
    includedDelegationIds.add(result.delegationId);
    total += block.length + 2;
  }
  if (omitted > 0) {
    parts.push(
      `[${omitted} more result${omitted === 1 ? "" : "s"} omitted to protect this context; call TaskWait with their delegationIds to re-read one.]`,
    );
  }
  return {
    text: [note, ...parts].filter((part) => part?.trim()).join("\n\n"),
    includedDelegationIds,
  };
}
const COMPACTION_FALLBACK_MAX_SUMMARY_CHARS = 12_000;
/**
 * Room held back from a fallback's tail for the recovery notice the checkpoint
 * appends after the carried-forward summary.
 */
const COMPACTION_FALLBACK_NOTICE_TOKENS = 512;
/**
 * Share of the safe budget a failure's retained window may occupy. The window
 * is bounded by the keep-recent target as well, so it never carries more
 * history than a successful checkpoint would (`fallbackRetainedTail`).
 */
const COMPACTION_FALLBACK_KEEP_RECENT_RATIO = 0.25;
export const COMPACTION_FALLBACK_MARKER =
  "[automatic context recovery: older context was omitted after summary generation failed]";
/** Stored in place of a carried-forward summary when a fallback had none. */
const COMPACTION_FALLBACK_NO_SUMMARY =
  "No previous context checkpoint is available.";

/**
 * A retained-tail fallback stores any carried-forward summary ahead of the
 * recovery notice, separated by `COMPACTION_FALLBACK_MARKER` (see
 * `createFallbackCheckpoint`). Only the notice is synthetic: the text before
 * the marker is the real summary the failed compaction was carrying forward.
 * Strip the notice — and the "no previous summary" placeholder — so the next
 * summarization rebuilds from that real summary instead of updating a notice
 * that never was a summary (#224), without discarding the history it carried.
 */
function stripCompactionFallbackNotice(
  summary: string | undefined,
): string | undefined {
  if (!summary) return undefined;
  const markerIndex = summary.indexOf(COMPACTION_FALLBACK_MARKER);
  if (markerIndex === -1) return summary;
  const carried = summary.slice(0, markerIndex).trim();
  if (carried.length === 0 || carried === COMPACTION_FALLBACK_NO_SUMMARY) {
    return undefined;
  }
  return carried;
}

/**
 * File operations for a summary chunk that must not re-append the checkpoint's
 * file lists: the last chunk carries the real ones, so a chained summary names
 * each file once.
 */
function emptyFileOps(): CompactionPreparation["fileOps"] {
  return { read: new Set(), written: new Set(), edited: new Set() };
}
/** Path-scoped rules are best-effort and must not stall a file tool turn. */
export const PATH_INSTRUCTION_RESOLUTION_TIMEOUT_MS = 2_000;
const PATH_SCOPED_INSTRUCTION_TOOLS = new Set([
  "Read",
  "Write",
  "Edit",
  "BrowserPreview",
]);
/** Tools whose `path` argument is rewritten, and which therefore must not run
 * concurrently against the same file (see `PathMutex`). */
const PATH_MUTATING_TOOLS = new Set(["Write", "Edit"]);
const CHAT_CORE_TOOL_NAMES = new Set(["Read", "Glob", "Grep", ASK_TOOL_NAME]);
const AGENT_CORE_TOOL_NAMES = new Set([
  "Read",
  "Glob",
  "Grep",
  "Write",
  "Edit",
  "Bash",
  ASK_TOOL_NAME,
  // The slash menu answers a user-invoked `/skill:<skill-id>` with an instruction to
  // call `Skill { id }` on the first turn (ADR 0219), and a capability the
  // model has to go looking for is one it will not use. Registration keeps its
  // own gate: the tool only exists when the catalog is non-empty.
  SKILL_TOOL_NAME,
  // A plan debate is started from the conversation, and its roster, briefs and
  // phases are what the user watches: a capability the model has to go looking
  // for is one the user never gets to see run. Registration keeps its own gate
  // (the tool only exists when the catalog is non-empty).
  PLAN_DEBATE_TOOL_NAME,
]);
const MAX_ON_DEMAND_TOOL_PROMPT_ENTRIES = 64;
const MAX_TOOL_SEARCH_RESULT_NAMES = 24;


/** Tools that ask the host to switch this session into a contract mode (D198). */
const ENTER_TOOL_NAMES: Record<ProposalKind, string> = {
  plan: "EnterPlanMode",
  goal: "EnterGoalMode",
};
/** Tools that submit a contract of one kind for approval (D198). */
const SUBMIT_TOOL_NAMES: Record<ProposalKind, string> = {
  plan: "SubmitPlan",
  goal: "SubmitGoal",
};
/**
 * Every mode transition must be the only call in its assistant message, so the
 * host commits one durable mode change per tool-call batch.
 */
const MODE_TRANSITION_TOOL_NAMES = new Set([
  ...Object.values(ENTER_TOOL_NAMES),
  ...Object.values(SUBMIT_TOOL_NAMES),
]);

function enterToolKind(name: string): ProposalKind | undefined {
  return name === ENTER_TOOL_NAMES.plan
    ? "plan"
    : name === ENTER_TOOL_NAMES.goal
      ? "goal"
      : undefined;
}

function submitToolKind(name: string): ProposalKind | undefined {
  return name === SUBMIT_TOOL_NAMES.plan
    ? "plan"
    : name === SUBMIT_TOOL_NAMES.goal
      ? "goal"
      : undefined;
}

function modeLabel(mode: Mode): string {
  return mode === "plan" ? "Plan" : mode === "goal" ? "Goal" : "Agent";
}

type ToolCatalogEntry = {
  name: string;
  description: string;
};

type PathInstructionResolution = {
  instructions?: ProjectInstructions;
  fallback: boolean;
};

function pathInstructionScope(path: string): string {
  const normalized = path.replaceAll("\\", "/");
  const slash = normalized.lastIndexOf("/");
  return slash >= 0 ? normalized.slice(0, slash) || "/" : ".";
}

/**
 * Appended for one automatic re-run after a turn that produced nothing the
 * user can see. Two shapes were observed: a wholly empty response, and a
 * finished conclusion written into reasoning while the visible text stayed
 * empty. The same nudge covers both, because both need the same next move.
 */
const SILENT_TURN_NUDGE = [
  "<no_output_recovery>",
  "Your previous turn ended with no visible text and no tool call, so the user saw nothing happen.",
  "Your reasoning is never shown to the user. If you already reached the answer, state it now in plain text.",
  "Otherwise continue the unfinished work, starting with one sentence about what you are doing.",
  "</no_output_recovery>",
].join("\n");

/**
 * A visible progress update is not a stopping point (ADR 0356). Models often
 * emit their narration as a finished assistant message with
 * `finish_reason: stop` and no toolCall, so the runtime treats it as the final
 * answer and ends the run mid-task (#43). Every Agent turn — an ordinary prompt
 * as much as approved plan/goal execution — continues with this nudge per
 * stall, bounded by PROGRESS_TURN_NUDGE_LIMIT until a tool batch proves the work
 * moved on.
 */
const PROGRESS_TURN_NUDGE = [
  "<progress_only_recovery>",
  "Your last message reported progress or announced next steps but contained no tool call, so the run would have stopped mid-task.",
  "Continue the work now: call the tools for the work you just described, and report progress only beside the tool calls it describes.",
  "Do not end a turn with a progress report while work remains. Write the final report only when the requested work is complete and verified.",
  "</progress_only_recovery>",
].join("\n");

/**
 * Consecutive progress-only continuations allowed before the runtime accepts
 * that the model has nothing further to do. Reset by any response that
 * carries a tool call.
 */
export const PROGRESS_TURN_NUDGE_LIMIT = 3;

/**
 * Some OpenAI-style models emit their internal parallel-call wrapper as
 * assistant text (`to=multi_tool_use.parallel code:{"tool_uses":[…]}`) instead
 * of real tool calls. PI-Harbor Desktop has no such tool, so the whole batch lands as
 * prose and silently does nothing — the turn looks finished while no work ran.
 * Rare (2 occurrences across 255 recorded sessions) but indistinguishable from
 * a stuck agent when it happens.
 */
export function looksLikePseudoToolCall(text: string): boolean {
  return (
    text.includes("multi_tool_use.parallel") || text.includes('{"tool_uses":')
  );
}

/**
 * Automatic protection is on unless a caller explicitly disables it. The token
 * thresholds carried by the legacy settings shape are ignored: they are derived
 * from the active model's context window in `contextBudget`, because no single
 * configured number fits both a 32K and a 1M window.
 */
function compactionEnabled(value?: Partial<ContextCompactionSettings>): boolean {
  return value?.enabled !== false;
}

/**
 * The two compaction families Codex has. `summary` spends a model request on a
 * structured summary of the boundary range; `fresh_window` rolls the context
 * over without summarizing it, the way Codex's token-budget compaction calls
 * `start_new_context_window()`.
 *
 * This is not a user-facing setting — Codex does not expose it either, and a
 * user cannot judge the trade-off from the UI. It exists so the no-summary
 * family is implemented and reachable, not configurable.
 */
export type CompactionStrategy = "summary" | "fresh_window";

function resolveCompactionStrategy(
  option?: CompactionStrategy,
): CompactionStrategy {
  if (option) return option;
  return process.env.PI_HARBOR_COMPACTION_STRATEGY === "fresh_window"
    ? "fresh_window"
    : "summary";
}

/**
 * Stands in for the summary a rollover deliberately does not generate. The
 * host rejects an empty checkpoint summary, and a silent placeholder would
 * leave the model guessing why its context changed, so the rollover says so.
 */
const CONTEXT_ROLLOVER_SUMMARY = [
  "[context rollover: a new context window was started without summarizing conversation history]",
  "Earlier messages in this session are not part of this request. The complete transcript is still available to the user, and the environment is unchanged.",
  "Ask before assuming anything about work that is not visible here.",
].join("\n\n");

/**
 * Codex's model-facing compaction tool: no parameters, and the description is
 * its wording verbatim. The model cannot know how much room is left, so the
 * tool is only useful together with the budget reminders below.
 */
/** An abort the error classifier recognizes structurally, not by message. */
function turnAbortedError(message: string): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

const CONTEXT_COMPACTION_TOOL_NAME = "new_context";
const CONTEXT_COMPACTION_TOOL_DESCRIPTION =
  "Start a new context window. Does not clear, reset, or otherwise affect environment state.";
/** Codex's `NEW_CONTEXT_WINDOW_MESSAGE`, one per family. */
const CONTEXT_COMPACTION_TOOL_REPLY: Record<CompactionStrategy, string> = {
  fresh_window:
    "A new context window will start without summarizing conversation history.",
  summary:
    "A new context window will start with a summary of the conversation history.",
};

/**
 * Two-tier budget reminder, matching Codex's `TokenBudgetReminder` and
 * `AutoCompactFallbackPrompt`. Codex reads both thresholds and both texts from
 * per-model metadata; we have no such feed, so the thresholds are derived from
 * the same hard limit the compaction guard uses and the texts are ours.
 */
const CONTEXT_REMINDER_MIN_TOKENS = 8_000;
const CONTEXT_REMINDER_MAX_TOKENS = 32_000;
const CONTEXT_REMINDER_RATIO = 0.15;
/** Close enough to the boundary that the next turn is likely to cross it. */
const CONTEXT_FALLBACK_REMINDER_TOKENS = 2_000;

function contextBudgetReminder(remaining: number): string {
  return [
    "<context_budget>",
    `About ${remaining.toLocaleString("en-US")} tokens of working context remain before this conversation is compacted.`,
    "Start closing out: write anything durable to files, and prefer targeted reads over broad exploration.",
    `You may call ${CONTEXT_COMPACTION_TOOL_NAME} to start the new window yourself once the current step is at a clean stopping point.`,
    "</context_budget>",
  ].join("\n");
}

function contextFallbackReminder(): string {
  return [
    "<context_budget>",
    "The working context is at its limit: the next request compacts this conversation automatically.",
    "Write down now, in this turn, whatever must survive — file paths, decisions, and the exact next step — because unsummarized detail will not be available afterwards.",
    "</context_budget>",
  ].join("\n");
}


export type PluginToolDef = {
  /** Present only on tools resolved from a user MCP server by Electron main. */
  mcpServerId?: string;
  /** Full exposed name (`plugin_<pluginIdSafe>_<toolName>`, D015). */
  name: string;
  description?: string;
  /** JSON schema for arguments (manifest agentTools[].schema). */
  parameters?: unknown;
  /** Declared plugin risk, when the plugin supplied a bounded value. */
  risk?: Risk;
  /**
   * Action names that may run in Plan or Goal mode (ADR 0211). When set
   * and non-empty the runtime may expose this plugin tool in Plan/Goal
   * modes; host-core enforces the per-action restriction.
   */
  planSafeActions?: readonly string[];
};

export type AgentRuntimeOptions = {
  host: RuntimeHost;
  sessionId: string;
  mode: Mode;
  /** Durable host turn ID for the current prompt, used by plan identity. */
  turnId?: string;
  provider: RuntimeProviderConfig;
  thinkingLevel: SessionThinkingLevel;
  /** Persisted opt-in for retrying transient provider failures until success. */
  infiniteProviderRetry?: boolean;
  /**
   * Fast mode for main turns, already resolved by the launcher from the
   * session `/fast` switch and the model binding's opt-in (ADR 0334).
   */
  fastMode?: boolean;
  /**
   * Silent checklist progress reminder (ADR 0355). Omitted means on; only an
   * explicit `false` turns it off.
   */
  todoProgressReminderEnabled?: boolean;
  /**
   * Browser approval mode resolved by main (ADR 0353 section 9.2). `manual`
   * marks every page-mutating action as confirmation-class, so host-core asks
   * even under Auto; the default keeps today's loopback-only behaviour.
   */
  browserApproval?: "manual" | "allowlist" | "auto";
  /** TypeSafe Jev credential, resolved by Electron main only when enabled. */
  jevApiKey?: string;
  systemPrompt?: string;
  /** pi-compatible SYSTEM.md / APPEND_SYSTEM.md resolved for the session (issue #542). */
  customSystemPrompt?: CustomSystemPrompt;
  /** Session-bound workspace root used for path-scoped instruction requests. */
  projectPath?: string;
  /** Remote tool root. Model requests and runtime state remain on this machine. */
  remoteWorkspace?: { hostKey: string; path: string };
  /**
   * The root of an isolated session's git worktree (ADR 0329) or of a project
   * workspace the session is bound to (ADR 0340). Files, the extension cwd,
   * and edit bookkeeping use it; `projectPath` stays the project identity.
   */
  workspaceRoot?: string;
  /** Instructions resolved from the session's workspace. */
  projectInstructions?: ProjectInstructions;
  /** Durable project context loaded from host-owned project memory. */
  projectMemory?: string;
  /** Persisted transcript to seed the agent with (session isolation: each
   * session's agent carries only its own history). */
  history?: UiMessage[];
  /** Latest host-owned checkpoint used only to rebuild model context. */
  compaction?: ContextCompactionRecord;
  compactionSettings?: ContextCompactionSettings;
  /**
   * Which compaction family to use. Tests set it explicitly; production reads
   * `PI_HARBOR_COMPACTION_STRATEGY` and otherwise summarizes.
   */
  compactionStrategy?: CompactionStrategy;
  /** Plugin agent tools to expose to the model this session. */
  pluginTools?: PluginToolDef[];
  /** Plugin skills advertised in the system prompt and loaded via `Skill`. */
  pluginSkills?: PluginSkillDef[];
  /** Trusted extensions enabled for this session (D387); loaded by
   * `loadTrustedExtensions()` before the first prompt. */
  trustedExtensions?: TrustedExtensionSpec[];
  /** Effective command shell selected by host-core for this session. */
  commandShell: CommandShellOption;
  /** Absolute per-session scratch directory for temporary files (D114).
   * Advertised to the model in the system prompt; host-core enforces it as
   * a second containment root. */
  scratchDir?: string;
  /** Absolute per-session directory for inline visualization fragments
   * (ADR gen-ui-inline-visualization). Advertised in the system prompt;
   * host-core enforces it as a containment root. Ignored for remote sessions. */
  visualizationsDir?: string;
  onEvent: (envelope: AgentEventEnvelope) => void;
  /** Bounded diagnostics routed to the Electron logger, never the transcript. */
  onDiagnostic?: (diagnostic: AgentRuntimeDiagnostic) => void;
  /**
   * Subagent definitions this session may delegate to (ADR 0062), already
   * merged and capped by Electron main. Empty means no `Task` tool at all.
   */
  subagents?: SubagentDefinition[];
  /**
   * Provider resolved for each definition that pins one, keyed by its model
   * key. Main owns credential lookup, so a pinned provider that is missing
   * here is unavailable and the delegate must fail loudly rather than
   * silently run on the session's model.
   */
  subagentProviders?: Record<string, RuntimeProviderConfig>;
  /** Resolved keys explicitly opted into Task.model selection; pins alone grant no override. */
  subagentModelKeys?: string[];
  /** Host-owned Team launch state; absent keeps the existing root-only behavior. */
  team?: RuntimeTeamState;
};

/**
 * Gates are resolved by Electron main against the merged roster, so the
 * runtime only has to start the named role. A gate with no role in the roster
 * is already turned off before launch.
 */
export type RuntimeTeamGates = {
  review: boolean;
  qa: boolean;
  reviewRole: string;
  qaRole: string;
};

/** Host-owned Team launch state; absent keeps the existing root-only behavior. */
export type RuntimeTeamState = {
  enabled: true;
  revision: number;
  gates?: RuntimeTeamGates;
};

/**
 * Launch state that describes *what this session may delegate to*: the roster,
 * the providers its pins resolved to, the `Task.model` opt-ins (non-Team), and
 * the Team switches. Electron main owns every field, so a stored roster change
 * can be handed to the live runtime without retiring it.
 */
export type RuntimeDelegationLaunch = {
  subagents?: SubagentDefinition[];
  subagentProviders?: Record<string, RuntimeProviderConfig>;
  /** Resolved keys explicitly opted into Task.model selection; Team mode sends none. */
  subagentModelKeys?: string[];
  team?: RuntimeTeamState;
};

export type AgentRuntimeDiagnostic = {
  kind: "compaction_failure" | "compaction_shape";
  sessionId: string;
  turnId?: string;
  requestId: string;
  data: Record<string, unknown>;
};

export type RuntimeMatchConfig = {
  mode: Mode;
  provider: RuntimeProviderConfig;
  thinkingLevel: SessionThinkingLevel;
  jevApiKey?: string;
  pluginTools?: PluginToolDef[];
  pluginSkills?: PluginSkillDef[];
  trustedExtensions?: TrustedExtensionSpec[];
  customSystemPrompt?: CustomSystemPrompt;
  projectInstructions?: ProjectInstructions;
  projectMemory?: string;
  projectPath?: string;
  /** Remote tool root. Model requests and runtime state remain on this machine. */
  remoteWorkspace?: { hostKey: string; path: string };
  workspaceRoot?: string;
  commandShell: CommandShellOption;
  subagents?: SubagentDefinition[];
  subagentProviders?: Record<string, RuntimeProviderConfig>;
  /** Resolved keys explicitly opted into Task.model selection; pins alone grant no override. */
  subagentModelKeys?: string[];
  team?: RuntimeTeamState;
};

/** Tool calls ride in the assistant content array as `type: "toolCall"`. A
 * message that requested any is never a silent turn: the loop keeps going and
 * the user sees the tool activity. */
function trustedExtensionIds(specs: TrustedExtensionSpec[]): string {
  return specs.map((spec) => spec.id).sort().join("\n");
}

function messageRequestsTools(message: unknown): boolean {
  const content = isRecord(message) ? message.content : undefined;
  return (
    Array.isArray(content) &&
    content.some((part) => isRecord(part) && part.type === "toolCall")
  );
}

/**
 * Announcements of work still in flight (ADR 0356). A clause qualifies only
 * when it names the agent's own action: a first-person future or progressive,
 * an action gerund that opens the clause, or a Chinese self-announcement. A
 * bare "next", "接下来", "will" or "正在" inside an answer is an ordinary word,
 * not evidence of unfinished work.
 */
const PROGRESS_FORWARD_TAIL_PATTERNS = [
  /\bI(?:'ll|’ll| will| am|'m|’m| need to| still need to| am going to)\b/i,
  /^(?:now\s+)?(?:writing|reading|updating|implementing|checking|running|creating|fixing|reviewing|starting|continuing|editing|testing|building|refactoring|merging|pushing|committing|installing)\b/i,
  /^(?:接下来|下一步|下面|先|然后)/,
  /我(?:会|将|先|再|接着|这就|正在|需要)/,
];
/** A closing statement that claims the work is finished, not in flight. */
const PROGRESS_TERMINAL_TAIL =
  /\b(?:done|all done|complete(?:d)?|finished|implemented|resolved|verified|passed|committed|merged|pushed)\b|(?:已完成|已改完|已改好|已修复|已完成全部|已提交|已合并|已推送|已通过|全部通过|跑通|搞定)/i;
/** The closing statement hands the turn back to the user. */
const PROGRESS_HANDOFF_TAIL =
  /\byou (?:can|should|may|need to|might want)\b|(?:你|您)(?:可以|可|需要|要|来|直接|先)|(?:需要|请|交给|由)(?:你|您)/i;
/** A closing question is an answer, not a stall. */
const PROGRESS_QUESTION_TAIL = /[?？]\s*$/;

function hasProgressForwardIntent(tail: string): boolean {
  return PROGRESS_FORWARD_TAIL_PATTERNS.some((pattern) => pattern.test(tail));
}

/**
 * The closing statement of the visible text: the last sentence, line, or
 * paragraph lead. Only it can announce unfinished work; a report may mention a
 * next step in passing and still be the answer the user asked for.
 */
function trailingStatement(text: string): string {
  const statements = text
    .split(/(?<=[.!?。！？])\s*|\n+/u)
    .map((part) => part.trim())
    .filter(Boolean);
  return statements.at(-1) ?? text.trim();
}

/** Clearly forward-looking closing text without a toolCall. */
export function isProgressOnlyAssistantTurn(message: unknown): boolean {
  if (!isRecord(message) || message.role !== "assistant") return false;
  if (messageRequestsTools(message)) return false;
  const content = isRecord(message) ? message.content : undefined;
  const text = assistantContent(content).text.trim();
  if (!text) return false;
  const tail = trailingStatement(text);
  if (!hasProgressForwardIntent(tail)) return false;
  // A question, a completion claim, or a hand-off ends the turn on purpose
  // (ADR 0356); only a first-person announcement of work still to do continues
  // the run automatically.
  if (PROGRESS_QUESTION_TAIL.test(tail)) return false;
  if (PROGRESS_TERMINAL_TAIL.test(tail)) return false;
  if (PROGRESS_HANDOFF_TAIL.test(tail)) return false;
  return true;
}

function boundedText(value: string, maxChars: number): string {
  const text = value.trim();
  if (text.length <= maxChars) return text;
  const marker = "\n\n[context recovery summary shortened]\n\n";
  const available = Math.max(2, maxChars - marker.length);
  const headChars = Math.ceil(available / 2);
  const tailChars = Math.floor(available / 2);
  return `${text.slice(0, headChars)}${marker}${text.slice(-tailChars)}`;
}

type CheckpointPersistResult = "persisted" | "oversized" | "failed";

type CompactionRetentionMode = "active_turn" | "completed_turn";

/**
 * A pi preparation plus the anchor the checkpoint is filed against.
 *
 * pi 0.84 dropped `firstKeptEntryId` from `CompactionPreparation`: the
 * compaction entry it writes *is* the boundary, so nothing needs to name the
 * first kept entry. We still record ours — it becomes
 * `ContextCompactionRecord.firstKeptMessageId`, which is persisted and reported
 * on `compaction_end` — so the Codex-shaped reshape below carries it alongside
 * pi's fields.
 */
type ShapedPreparation = CompactionPreparation & {
  firstKeptEntryId?: string;
};

type CheckpointBuildSuccess = {
  ok: true;
  checkpoint: ContextCompactionRecord;
  entries: Entry[];
  budget: ContextBudget;
  preparation: ShapedPreparation;
};

/**
 * Why a checkpoint had to fall back, recorded on the fallback's `details` so a
 * later report says more than `usage: null` does (issue #827). Deliberately a
 * closed vocabulary: provider error text can carry endpoint details, and ADR
 * 0049 keeps it out of the persisted record.
 */
type CompactionFailureReason =
  | "no_new_history"
  | "summary_budget"
  | "summary_provider"
  | "checkpoint_oversized";

type CheckpointBuildFailure = {
  ok: false;
  entries: Entry[];
  budget: ContextBudget;
  preparation?: ShapedPreparation;
  message: string;
  /** Recorded on the fallback checkpoint when this failure recovers to one. */
  failureReason?: CompactionFailureReason;
  tokensBefore?: number;
  /**
   * False when the failure must be reported as-is instead of falling back to a
   * retained-tail checkpoint: the build was cancelled, or the transcript has no
   * durable boundary to anchor any checkpoint to.
   */
  recoverable: boolean;
};

type CheckpointBuild = CheckpointBuildSuccess | CheckpointBuildFailure;

function compactionRetentionMode(details: unknown): CompactionRetentionMode {
  // Checkpoints written before the task-boundary fix did not record whether
  // their retained users belonged to an in-progress turn. Treat those
  // records as active, but still reduce them to one latest user message so a
  // restart cannot restore a sequence of executable-looking old requests.
  return isRecord(details) && details.retainedTailMode === "completed_turn"
    ? "completed_turn"
    : "active_turn";
}

/**
 * The messages a stored checkpoint replays as real context after its summary.
 *
 * A checkpoint that recorded {@link COMPACTION_RETAINED_TAIL_SHAPE} keeps the
 * whole window it stored: it is a failed compaction's only record of the range
 * behind it, so narrowing the tail back to one user message would reinstate
 * exactly the amnesia the window fixes (#827). Records written before that
 * marker existed — and every successful checkpoint — keep the older
 * normalization: at most the latest user message, and none at all once the turn
 * is complete, so a restart cannot restore a sequence of executable-looking old
 * requests.
 */
function retainedTailForContext(
  value: unknown,
  details?: unknown,
): AgentMessage[] | undefined {
  if (!Array.isArray(value)) return undefined;
  if (
    isRecord(details) &&
    details.retainedTailShape === COMPACTION_RETAINED_TAIL_SHAPE
  ) {
    return replayRetainedTail(value) ?? [];
  }
  const messages = value
    .filter(isRecord)
    .filter((message) => message.role === "user") as unknown as AgentMessage[];
  if (compactionRetentionMode(details) === "completed_turn") return [];
  const latestUser = messages.at(-1);
  return latestUser ? [latestUser] : [];
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

const MIN_COMMAND_TIMEOUT_SECONDS = 1;
/** Host safety bound so every spawn still has a finite deadline (D329). */
const MAX_COMMAND_TIMEOUT_SECONDS = 21_600;
/**
 * Schema ceiling for `Bash.timeout`, not an honoured duration. It has to admit
 * millisecond values models send, then the runtime reads those as seconds and
 * clamps to {@link MAX_COMMAND_TIMEOUT_SECONDS} (D273 / D329).
 */
const MAX_ACCEPTED_COMMAND_TIMEOUT = 100_000_000;
/**
 * Argument names models reach for instead of ours, mapped to the canonical
 * name and folded away by {@link normalizeToolParams} before the host sees the
 * call (D273). Strong models send `query` for `Glob` / `Grep` the way they send
 * `file_path`; the path aliases and why they exist are in `tool-path-args.ts`.
 */
const TOOL_PARAM_ALIASES: Record<string, Record<string, string>> = {
  Read: { ...PATH_ARG_ALIASES },
  Write: { ...PATH_ARG_ALIASES },
  Edit: { ...PATH_ARG_ALIASES },
  BrowserPreview: { ...PATH_ARG_ALIASES },
  Glob: { query: "pattern" },
  Grep: { query: "pattern" },
};
const TOOL_OUTPUT_UPDATE_THROTTLE_MS = 100;
const READ_ONLY_CORE_TOOLS = new Set(["Read", "Glob", "Grep"]);
/**
 * How long a stop request waits for a tool that host-core can actually
 * interrupt (`Bash`, `GenerateImages`) to hand back the output it collected
 * before the kill (#1767). Tools without host-side cancellation do not wait at
 * all: the runtime stops waiting the moment the signal fires.
 */
const TOOL_ABORT_GRACE_MS = 10_000;
const MAX_TOOL_PROGRESS_CHARS = 64 * 1024;
const TOOL_PROGRESS_TRUNCATION_MARKER =
  "\n\n[tool output progress truncated]\n\n";

function shellScratchVariable(shell: CommandShellOption): string {
  switch (shell.dialect) {
    case "powershell":
      return "$env:PI_SCRATCH_DIR";
    case "cmd":
      return "%PI_SCRATCH_DIR%";
    case "posix":
      return "$PI_SCRATCH_DIR";
  }
}

function shellSyntaxGuidance(shell: CommandShellOption): string {
  switch (shell.dialect) {
    case "powershell":
      return "Use native Windows PowerShell syntax and Windows paths such as `C:\\work\\file.txt` or `.\\file.txt`.";
    case "cmd":
      return "Use native cmd.exe syntax and Windows paths such as `C:\\work\\file.txt` or `.\\file.txt`.";
    case "posix":
      return "Use native POSIX shell syntax and forward-slash paths such as `/work/file.txt` or `./file.txt`.";
  }
}

export function formatScratchDirForShell(
  shell: CommandShellOption,
  scratchDir?: string,
): string | undefined {
  if (!scratchDir) return undefined;
  if (shell.dialect === "posix") {
    // POSIX shells (including Git Bash on Windows) require forward slashes.
    return scratchDir.replaceAll("\\", "/");
  }
  return scratchDir;
}

export function commandShellGuidance(
  shell: CommandShellOption,
  scratchDir?: string,
): string {
  const scratchVariable = shellScratchVariable(shell);
  const formattedScratch = formatScratchDirForShell(shell, scratchDir);
  const scratch = formattedScratch
    ? `The session scratch directory is \`${formattedScratch}\`; use ${scratchVariable} for it and keep temporary files there.`
    : `When PI_SCRATCH_DIR is available, use ${scratchVariable} for the session scratch directory and keep temporary files there.`;
  return [
    `Shell commands run through ${shell.label} (${shell.id}). The protocol tool remains named Bash for compatibility, even when the active shell is PowerShell or cmd.`,
    shellSyntaxGuidance(shell),
    scratch,
  ].join(" ");
}

function commandShellToolDescription(
  shell: CommandShellOption,
  scratchDir?: string,
): string {
  const formattedScratch = formatScratchDirForShell(shell, scratchDir);
  return [
    `Run a non-interactive command through ${shell.label} in the workspace root.`,
    "The protocol tool remains named Bash for compatibility; write commands for the active shell dialect.",
    shellSyntaxGuidance(shell),
    `The session scratch directory variable is ${shellScratchVariable(shell)}.`,
    `An optional timeout from 1 to ${MAX_COMMAND_TIMEOUT_SECONDS} seconds may be supplied; without it, the command defaults to a 60-second timeout.`,
    `Set runInBackground: true for long-lived processes the user needs after the turn ends (dev servers, watchers, builds). A background call returns a backgroundTaskId immediately, survives turn aborts and timeouts, and its output is visible in the composer's running-tasks bar; do not set it for commands whose output the current turn depends on.`,
    ...(formattedScratch ? [`The session scratch directory is ${formattedScratch}.`] : []),
  ].join(" ");
}

/**
 * A canonical argument that an alias can stand in for. It has to be optional in
 * the schema — the alias satisfies it — so {@link requireAliasedParams} enforces
 * "exactly one spelling" after {@link normalizeToolParams} has run.
 */
function pathParam(description: string) {
  return Type.Optional(Type.String({ description }));
}

/** The alias spelling of `canonical`, accepted but never advertised as first choice. */
function aliasParam(canonical: string) {
  return Type.Optional(
    Type.String({ description: `Alias for \`${canonical}\`.` }),
  );
}

/**
 * Fails a call that named neither the canonical argument nor its alias. Without
 * this the now-optional canonical argument would reach the host as `undefined`
 * and surface as a confusing host-side error instead of a schema one.
 */
export function requireAliasedParams(toolName: string, params: unknown): void {
  const aliases = TOOL_PARAM_ALIASES[toolName];
  if (!aliases || !isRecord(params)) return;
  for (const canonical of new Set(Object.values(aliases))) {
    if (params[canonical] !== undefined) continue;
    // A weaker model that keeps hitting this error gives up on the tool and
    // silently switches to Bash (issue #454). Naming the accepted spellings and
    // showing a minimal example lets the next call self-correct instead of the
    // whole turn falling back to shell.
    const acceptedAliases = Object.keys(aliases).filter(
      (alias) => aliases[alias] === canonical,
    );
    const aliasHint =
      acceptedAliases.length > 0
        ? ` (the alias${acceptedAliases.length > 1 ? "es" : ""} ${acceptedAliases
            .map((name) => `\`${name}\``)
            .join(", ")} ${acceptedAliases.length > 1 ? "are" : "is"} also accepted)`
        : "";
    throw Object.assign(
      new Error(
        `Invalid arguments for ${toolName}: \`${canonical}\` is required${aliasHint}. Example: {"${canonical}": "..."}.`,
      ),
      { errorCode: "INVALID_ARGUMENT" },
    );
  }
}

/**
 * Folds aliased argument names onto the canonical ones and reads a Bash
 * `timeout` that arrived in milliseconds as seconds (D273). Both rewrites are
 * silent: the call succeeds as the model intended rather than costing a turn on
 * a validation error the model cannot see. Returns `params` unchanged when
 * there is nothing to rewrite so the common path allocates nothing.
 */
export function normalizeToolParams(toolName: string, params: unknown): unknown {
  if (!isRecord(params)) return params;
  const aliases = TOOL_PARAM_ALIASES[toolName];
  // A value above the honoured seconds ceiling is the millisecond habit (D273 /
  // D329). In-range values, including 600 and 1800, are seconds the agent chose.
  const timeoutIsMs =
    toolName === "Bash" &&
    typeof params.timeout === "number" &&
    Number.isFinite(params.timeout) &&
    params.timeout > MAX_COMMAND_TIMEOUT_SECONDS;
  const aliased = aliases
    ? Object.keys(aliases).filter((alias) => params[alias] !== undefined)
    : [];
  if (aliased.length === 0 && !timeoutIsMs) return params;
  const next = { ...params };
  for (const alias of aliased) {
    const canonical = aliases![alias];
    // The canonical spelling wins if a call carries both; either way the alias
    // is dropped so the host and the transcript never see it.
    if (next[canonical] === undefined) next[canonical] = next[alias];
    delete next[alias];
  }
  if (timeoutIsMs) {
    // Above the honoured seconds ceiling is milliseconds (D273 / D329).
    next.timeout = Math.min(
      MAX_COMMAND_TIMEOUT_SECONDS,
      Math.max(
        MIN_COMMAND_TIMEOUT_SECONDS,
        Math.round((params.timeout as number) / 1000),
      ),
    );
  }
  return next;
}

function commandTimeoutMs(params: unknown): number {
  const timeout = isRecord(params) ? params.timeout : undefined;
  if (timeout === undefined) return DEFAULT_COMMAND_TIMEOUT_MS;
  if (
    typeof timeout !== "number" ||
    !Number.isFinite(timeout) ||
    timeout < MIN_COMMAND_TIMEOUT_SECONDS
  ) {
    throw Object.assign(
      new Error(
        `Invalid timeout: must be a finite number of seconds between ${MIN_COMMAND_TIMEOUT_SECONDS} and ${MAX_COMMAND_TIMEOUT_SECONDS}`,
      ),
      { errorCode: "INVALID_ARGUMENT" },
    );
  }
  if (timeout > MAX_COMMAND_TIMEOUT_SECONDS) {
    throw Object.assign(
      new Error(
        `Invalid timeout: maximum is ${MAX_COMMAND_TIMEOUT_SECONDS} seconds`,
      ),
      { errorCode: "INVALID_ARGUMENT" },
    );
  }
  const timeoutMs = Math.ceil(timeout * 1000);
  return timeoutMs;
}

/**
 * A supplementary-plane character is one code point and two UTF-16 code units.
 * The progress cap counts code units, so a point that does not fit is left out
 * whole instead of being sliced through the middle of its surrogate pair.
 */
function takePrefixCodeUnits(text: string, budget: number): string {
  let used = 0;
  let end = 0;
  for (const point of text) {
    if (used + point.length > budget) break;
    used += point.length;
    end += point.length;
  }
  return text.slice(0, end);
}

function takeSuffixCodeUnits(text: string, budget: number): string {
  let used = 0;
  let start = text.length;
  while (start > 0 && used < budget) {
    const low = text.charCodeAt(start - 1);
    const high = start >= 2 ? text.charCodeAt(start - 2) : 0;
    const pair =
      low >= 0xdc00 &&
      low <= 0xdfff &&
      high >= 0xd800 &&
      high <= 0xdbff;
    const size = pair ? 2 : 1;
    if (used + size > budget) break;
    used += size;
    start -= size;
  }
  return text.slice(start);
}

function appendToolProgress(current: string, chunk: string): string {
  const combined = `${current}${chunk}`;
  if (combined.length <= MAX_TOOL_PROGRESS_CHARS) return combined;
  const remaining = Math.max(
    0,
    MAX_TOOL_PROGRESS_CHARS - TOOL_PROGRESS_TRUNCATION_MARKER.length,
  );
  const headBudget = Math.ceil(remaining * 0.6);
  const tailBudget = remaining - headBudget;
  const head = takePrefixCodeUnits(combined, headBudget);
  const tail = tailBudget > 0 ? takeSuffixCodeUnits(combined, tailBudget) : "";
  return `${head}${TOOL_PROGRESS_TRUNCATION_MARKER}${tail}`;
}

/** Bound a checkpoint message's text, naming the cut the way pi's tail does. */
function truncateTextForCheckpoint(text: string, maxChars: number): string {
  return truncateTextWithMarker(text, maxChars, CHECKPOINT_TRUNCATION_MARKER);
}

/**
 * Flatten a user message to plain text so it can be truncated at a token
 * budget. Images and other non-text blocks are named rather than kept: a
 * checkpoint that carried them would spend its whole budget on one of them.
 */
function userMessageTextForCheckpoint(message: UserMessage): string {
  if (typeof message.content === "string") return message.content;
  return message.content
    .map((block) =>
      block.type === "text"
        ? block.text
        : `[${block.type} content omitted from checkpoint]`,
    )
    .join("\n");
}

function truncateUserMessageForCheckpoint(
  message: UserMessage,
  tokenBudget: number,
): UserMessage {
  return {
    ...message,
    content: truncateTextForCheckpoint(
      userMessageTextForCheckpoint(message),
      Math.max(1, Math.floor(tokenBudget * ESTIMATED_TEXT_CHARS_PER_TOKEN)),
    ),
  };
}

/**
 * Choose the user messages that survive a compaction boundary: newest first up
 * to `maxTokens`, truncating the one that crosses the budget instead of
 * dropping it, then restored to chronological order. This is Codex's
 * `build_compacted_history_with_limit` selection.
 */
function selectRetainedUserMessages(
  candidates: UserMessage[],
  maxTokens: number,
): UserMessage[] {
  const selected: UserMessage[] = [];
  let remaining = Math.max(0, maxTokens);
  for (let index = candidates.length - 1; index >= 0 && remaining > 0; index -= 1) {
    const message = candidates[index];
    const tokens = estimateTokens(message);
    if (tokens <= remaining) {
      selected.push(message);
      remaining -= tokens;
      continue;
    }
    selected.push(truncateUserMessageForCheckpoint(message, remaining));
    break;
  }
  return selected.reverse();
}


function estimateToolTokenUsage(
  model: Model<Api>,
  toolCallId: string,
  toolName: string,
  args: unknown,
  result: unknown,
  isError: boolean,
  timestamp: number,
): ToolTokenUsage | undefined {
  const toolCall = {
    role: "assistant" as const,
    content: [
      {
        type: "toolCall" as const,
        id: toolCallId,
        name: toolName,
        arguments: toJsonObject(isRecord(args) ? args : { value: args }),
      },
    ],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: usageToPi(undefined),
    stopReason: "toolUse" as const,
    timestamp,
  } satisfies AssistantMessage;
  // Optional telemetry must not suppress a terminal tool event.
  if (!isValidToolCall(toolCall.content[0])) return undefined;
  const toolRow = {
    id: toolCallId,
    role: "tool" as const,
    content: safeJson(result),
    createdAt: new Date(timestamp).toISOString(),
    toolCallId,
    toolName,
    toolResult: result,
    toolStatus: isError ? ("error" as const) : ("success" as const),
    isError,
  } satisfies UiMessage;
  const resultMessage = toolResultFromUi(toolRow, timestamp);
  const argumentTokens = estimateTokens(toolCall);
  const resultTokens = estimateTokens(resultMessage);

  return {
    argumentTokens,
    resultTokens,
    totalTokens: argumentTokens + resultTokens,
    estimated: true,
  };
}

function estimateVisibleResponseOutputTokens(
  message: Pick<UiMessage, "content" | "thinking">,
): number | undefined {
  const visible = `${message.thinking ?? ""}\n${message.content}`.trim();
  if (!visible) return undefined;
  return Math.max(1, Math.ceil(Array.from(visible).length / 4));
}

/** host-core's `worktree.delegate.settle` result (ADR 0329). */
export type DelegateWorktreeSettlement =
  | { result: "none" }
  | { result: "noChanges" }
  | { result: "merged"; commits: number }
  | { result: "conflict"; files: string[] }
  | { result: "notMerged"; reason: string }
  | { result: "kept" };

/**
 * The line appended to a delegate's report about its worktree. `runFailed`
 * marks a failed Team run whose changes were merged anyway (ADR 0352).
 */
export function delegateWorktreeNote(
  settlement: DelegateWorktreeSettlement,
  resume: string,
  runFailed = false,
): string {
  switch (settlement.result) {
    case "merged":
      return runFailed
        ? `Isolated worktree: the run failed, but the changes it made before failing were merged into the session workspace (${settlement.commits} commit(s)). Review them, then continue the remaining work from there.`
        : `Isolated worktree: merged ${settlement.commits} commit(s) into the session workspace.`;
    case "noChanges":
      return "Isolated worktree: no file changes; the worktree was removed.";
    case "conflict":
      return `Isolated worktree: NOT merged. These files conflict with the session workspace: ${settlement.files.join(", ")}. Continue with ${resume} to resolve them in the subagent's worktree; the merge is retried when it ends.`;
    case "notMerged":
      return `Isolated worktree: not merged yet (${settlement.reason}). Continue with ${resume} to retry.`;
    case "kept":
      return `Isolated worktree: the run did not complete, so its changes were kept unmerged. Continue with ${resume} to finish them.`;
    default:
      return "";
  }
}

/**
 * System-prompt rules for an isolated session (ADR 0329): the workspace is a
 * separate git worktree that the user merges from the app.
 */
export function isolatedWorkspaceGuidance(): string {
  return [
    "Isolated session: the advertised workspace is a separate git worktree on its own branch; the user's main project checkout is outside it.",
    "Edit, build, and test only inside this workspace and never change files in the main checkout.",
    "The worktree is a fresh checkout, so install dependencies first when a build or test needs them.",
    "Start dev servers only on the 10 ports beginning at the PI_PORT environment variable.",
    "Do not switch branches, rebase, or reset in this worktree; the user merges its branch into the project from the app.",
    "To resolve a merge conflict here, remove the conflict markers from text files, and stage binary or deleted files with git add or git rm.",
    "MCP tools act on the main project, not on this workspace.",
    "Subagents that can Write or Edit work in their own worktrees and are merged back when they finish; their report states the merge result.",
  ].join(" ");
}

/** Snapshot kept for a user-ended debate round so a retry can recreate it. */
type PlanDebateEndedRound = {
  requirement: string;
  stoppedAt: number;
  objection: string;
  roles: PlanDebateRoleProposal[];
  integratorRole: string;
  integratorSeat: number;
  sourceRoundId?: number;
};

export class DesktopAgentRuntime {
  private agent: Agent;
  private models: Models;
  private model: Model<Api>;
  private turnId?: string;
  private disposed = false;
  readonly sessionId: string;
  private mode: Mode;
  private provider: RuntimeProviderConfig;
  private thinkingLevel: SessionThinkingLevel;
  private host: RuntimeHost;
  private onEvent: (envelope: AgentEventEnvelope) => void;
  private onDiagnostic: (diagnostic: AgentRuntimeDiagnostic) => void;
  private streamSink: StreamCoalescer;
  private baseSystemPrompt: string;
  /** Persona line, which a custom SYSTEM.md may replace; operational rules are not. */
  private readonly personaSystemPrompt: string;
  private customSystemPrompt?: CustomSystemPrompt;
  private planningState: PlanningState;
  private pendingPlanId?: string;
  private currentAssistant?: UiMessage;
  /** Live tool-call previews of the response currently streaming. */
  private readonly toolDrafts = new ToolCallDraftTracker();
  private pluginTools: PluginToolDef[];
  private pluginSkills: PluginSkillDef[];
  private trustedExtensionSpecs: TrustedExtensionSpec[];
  private extensionRunner?: TrustedExtensionRunner;
  private trustedExtensionLoad?: Promise<void>;
  private extensionSessionName?: string;
  private extensionTurnIndex = 0;
  /** Headers an extension edited in `before_provider_headers` for the current turn. */
  private extensionProviderHeaders?: Record<string, string>;
  /** Host-owned Team launch state used for reuse and owner-derived policy. */
  private team: AgentRuntimeOptions["team"];

  /**
   * Gate runs reserved but not yet registered. A gate start resolves providers
   * and worktrees before its `DelegationRecord` exists, so this counter keeps
   * the session's status `isRunning` across that window: the parent round must
   * not close between a delegate settling and its gate starting.
   */
  private pendingGateStarts = 0;
  /** Gate roles already reported missing, so the diagnostic is emitted once. */
  private readonly missingGateRoles = new Set<string>();

  /**
   * Plan-debate rounds of this session, keyed by round number.
   *
   * A round is a driver, not a delegate: each settlement is recorded here and
   * the driver decides what (if anything) starts next. Keeping the runs on the
   * runtime rather than on any one delegate is what makes the pipeline loop
   * stable.
   */
  private readonly planDebateRuns = new Map<number, PlanDebateRun>();
  /** Snapshot of a user-ended round so retry can reconstruct it without re-reading the transcript. */
  private readonly endedPlanDebateRounds = new Map<number, PlanDebateEndedRound>();
  /** Rounds whose artifacts were deleted; no late write may recreate them. */
  private readonly deletedPlanDebateRounds = new Set<number>();
  /** Rounds the user cancelled; no late settlement may rewrite them. */
  private readonly cancelledPlanDebateRounds = new Set<number>();
  /** Highest round this runtime has issued, so a re-debate numbers forward. */
  private planDebateRound = 0;
  /** Serialize retries of the same source round so only one proposed retry is created. */
  private readonly retryPlanDebateLocks = new Map<number, Promise<unknown>>();
  /**
   * Debate starts reserved but not yet registered, for the same reason as
   * `pendingGateStarts`: the session must not read idle while a phase is being
   * started, or the parent round closes between two phases of one debate.
   */
  private pendingPlanDebateStarts = 0;
  /**
   * Serializes the driver's awaits. A settlement that arrives while the driver
   * is starting a phase queues behind it instead of being dropped, and this
   * queue is the only place a debate phase start is issued from.
   */
  private planDebateAdvance: Promise<void> = Promise.resolve();
  /**
   * One clock per issued seat, keyed by round, phase, role and seat.
   *
   * A seat that never settles is a phase that can never close: the driver waits
   * for its answer and nothing else can supply it. The deadline is what bounds
   * that wait; `sweepPlanDebateWatchdog` is what acts on it.
   */
  private readonly planDebateSeatDeadlines = new Map<
    string,
    { round: number; start: PlanDebateStart; deadline: number }
  >();
  /** The interval that sweeps the deadlines above; armed only while one exists. */
  private planDebateWatchdog: ReturnType<typeof setInterval> | undefined;
  /** Typed failures not yet handed to the parent, delivered with its reports. */
  private readonly planDebateNotices: string[] = [];
  /**
   * Where a settled seat's report is written, so the panel can read a round
   * back from disk after its rows have left the transcript window. Built on
   * first use, because most sessions never debate.
   */
  private planDebateArtifacts: PlanDebateArtifactWriter | undefined;
  /** One line when this session has nowhere local to persist artifacts. */
  private planDebateArtifactsUnavailableLogged = false;

  /** Subagent definitions offered through the `Task` tool (ADR 0062). */
  private subagents: SubagentDefinition[];
  private subagentProviders: Record<string, RuntimeProviderConfig>;
  private subagentModelKeys: Set<string>;
  /** On-demand Task.model grants; never mixed into launch opt-in matching. */
  private subagentOverrideProviders: Record<string, RuntimeProviderConfig>;
  /**
   * Background delegations of this session (ADR 0089). `Task` starts one and
   * returns; `TaskWait`/`TaskList`/`TaskStop` drive it afterwards.
   */
  private readonly delegations = new DelegationRegistry();
  /** Resumable chains rebuilt from the transcript and updated as Task settles. */
  private readonly delegationChains = new DelegationChainRegistry();
  /** Transcript rows used to rebuild a resumed delegate's context (ADR 0279):
   * the seed history at launch plus every row this session's delegates emit. */
  private readonly transcriptHistory: UiMessage[];
  /** Row ids already in `transcriptHistory` from live delegate events, so a
   * retried stream appends once. */
  private readonly appendedDelegationRowIds = new Set<string>();
  /** Name and arguments of a delegate's in-flight call: `tool_end` carries the
   * result only, and the row a resume replays needs both. */
  private readonly delegateToolCalls = new Map<
    string,
    { name: string; args: unknown }
  >();
  /** The prompt this runtime composed last, so a mid-turn refresh can tell its
   * own prompt from a transient variant it must not clobber. */
  private composedSystemPrompt?: string;
  /** Set by `abort` / `dispose` so a finishing delegate cannot restart the parent. */
  private runCancelled = false;
  /**
   * Permission scope of the delegate currently executing one tool call,
   * keyed by tool call id (ADR 0089). The host reads it on `tools.execute` and
   * resolves the delegate's permission under it instead of the session mode.
   */
  private delegatePermissionScopes = new Map<string, SubagentPermission>();
  /** Worktree key of the delegate executing one tool call (ADR 0329). */
  private delegateWorktrees = new Map<string, string>();
  /** Serializes same-path mutations across the parent and its delegates. */
  private writeLocks = new PathMutex();
  /** Orders one parallel batch's calls by the resources they claim. */
  private batchPlanner: BatchPlanner;
  /** Complete tool registry; only the active subset is sent to the provider. */
  private toolCatalog = new Map<string, AgentTool>();
  /** Tools intentionally omitted from the initial provider request. */
  private deferredToolNames = new Set<string>();
  /** Deferred tools activated for this runtime and declaration epoch. */
  private activeDeferredToolNames = new Set<string>();
  private declarationPolicy?: ToolDeclarationPolicy;
  private trackToolActivation = false;
  private activationHydrated = false;
  private scratchDir?: string;
  private visualizationsDir?: string;
  private projectPath?: string;
  private remoteWorkspace?: { hostKey: string; path: string };
  /** Set only for an isolated session; see `RuntimeConfig.workspaceRoot`. */
  private workspaceRoot?: string;
  private commandShell: CommandShellOption;
  private baseProjectInstructions?: ProjectInstructions;
  private projectInstructions?: ProjectInstructions;
  /** Weak argument identity binds preparation to the exact validated call, without retained IDs. */
  private preparedPathToolArgs = new WeakMap<object, unknown>();
  private builtinTools = new WeakSet<AgentTool>();
  private instructionExecution = new AsyncLocalStorage<(instructions: ProjectInstructions | undefined) => void>();
  private projectMemory?: string;
  /** Per-prompt claims prevent repeated path-resolution RPCs for one directory. */
  private pathInstructionClaims = new Map<
    string,
    Promise<PathInstructionResolution>
  >();
  /* Timing anchors (D137). `requestStartedAt` marks the moment the agent is
   * free to issue the next provider request — turn start, or the last tool
   * result coming back — so `providerWaitMs` below is the model's own latency
   * rather than the whole turn. With parallel tool calls the last one wins,
   * which is the correct anchor: the request goes out once all have resolved. */
  private requestStartedAt?: number;
  private streamStartedAt?: number;
  private agentActivity?: AgentActivity;
  /** Targets of the in-flight parent wait; live snapshots refresh this set. */
  private delegationWaitTargets?: DelegationRecord[];
  private providerResponseStatus?: number;
  private providerRetryHeaders?: Record<string, string>;
  /**
   * Size and message count of the provider attempt in flight. A failed request
   * has to be correlatable with how much context it carried, and on a network
   * failure the request never returns a response to read it from (issue #234).
   */
  private providerRequestBytes?: number;
  private providerRequestMessages?: number;
  /**
   * The estimate that describes the provider attempt in flight, parked by
   * `streamFn` and consumed when that attempt settles with a usage report.
   * Without the pair there is nothing to measure the estimator against.
   */
  private inFlightContextEstimate?: ContextCalibration;
  private readonly contextCalibration = new ContextEstimateCalibration();
  /**
   * Transport cause of the last provider attempt that rejected before any
   * response arrived, captured where the original Error still exists. pi-ai
   * only forwards a flattened `errorMessage`, so without this the real errno is
   * gone before classification and `fetch failed` reaches the log as
   * `networkCategory: "unknown"` (issue #234).
   */
  private providerFetchFailure?: ProviderFetchFailure;
  /**
   * Consecutive-failure policy for the shared undici pool. Rebuilding the pool
   * is a process-wide action, so the evidence stays per session and the pool is
   * rebuilt only when the same origin keeps failing unanswered (issue #234).
   */
  private readonly providerTransportHealth: ProviderTransportHealth =
    createProviderTransportHealth();
  private pendingProviderRetry?: ReturnType<typeof classifyAgentError>;
  /** Non-429 setup + stream failures since the last successful response. */
  private providerTransientRetryAttempt = 0;
  /** Shared OpenCode-style 429 retry count across setup and stream phases. */
  private providerRateLimitRetryAttempt = 0;
  /** Opt-in mode removes only the retry-count ceiling; abort and backoff stay intact. */
  private infiniteProviderRetry = false;
  private fastMode = false;
  /** Silent checklist progress reminder (ADR 0355): its switch and tracker. */
  private todoReminderEnabled = true;
  private todoReminder: TodoReminderState = createTodoReminderState(Date.now());
  private browserApproval: "manual" | "allowlist" | "auto" = "auto";
  private jevApiKey?: string;
  private activeProviderRetryAttempt = 0;
  private providerRetryInProgress = false;
  private suppressProviderRetryRunEnd = false;
  private providerRetryAbort?: AbortController;
  /* Silent-turn recovery: a turn that ends with no tool call and no visible
   * text is invisible to the user. 15 of 255 recorded sessions ended a turn
   * that way, and every one of them was followed by the user typing "继续".
   * One automatic re-run per prompt, then the failure becomes visible. */
  private pendingSilentTurnRerun = false;
  private silentTurnRerunAttempted = false;
  /**
   * The first settled reply to a current Host-ledger completion notice may
   * need no acknowledgement (D446). Spent by that reply, and revoked as soon
   * as accepted user steering enters the model context.
   */
  private allowSilentCompletion = false;
  private silentTurnRerunInProgress = false;
  private suppressSilentTurnRunEnd = false;
  /** Approved plan/goal execution runs its own loop. */
  private autonomousExecution = false;
  private pendingProgressTurnRerun = false;
  /**
   * Progress-only nudges spent since the last response that carried a tool
   * call. Consecutive narration without work stays bounded; a real tool batch
   * re-arms the budget (ADR 0356).
   */
  private progressTurnNudges = 0;
  private progressTurnRerunInProgress = false;
  private suppressProgressTurnRunEnd = false;
  private activeToolCalls = new Map<
    string,
    { toolName: string; args: unknown; startedAt: number }
  >();
  private pendingAskTools = new Map<
    string,
    {
      request: AskToolRequest;
      resolve: (answers: Array<string[] | null>) => void;
    }
  >();
  /** Host failures need to reach pi-agent-core's tool error channel without
   * discarding the structured diagnostics returned in `details`. */
  private failedHostToolCalls = new Set<string>();
  /** Per-prompt mutation failures provide one recovery attempt, then stop. */
  private mutationFailureCounts = new Map<string, number>();
  /** `<failure key> <error code>` pairs that already spent their free retry. */
  private mutationRecoveryGraces = new Set<string>();
  /** Tool-call ownership keeps concurrent delegates' mutation budgets apart. */
  private mutationOwners = new Map<string, string>();
  /** Why the recovery guard ended the turn, pending its visible error row. */
  private pendingMutationTermination?: {
    kind: "edit" | "patch-command";
    target: string;
    lastErrorCode?: string;
  };
  private terminatingToolCalls = new Set<string>();
  private delegateMutationTerminations = new Map<string, { code: string; message: string }>();
  private fullEntries: MessageEntry[];
  private readonly uniqueToolCalls: ReturnType<typeof createToolCallIdentity>;
  private readonly systemJournal = new SystemTranscriptJournal();
  private composedSections: Record<string, string> = {};
  private activeCompaction?: ContextCompactionRecord;
  private compactionEnabled: boolean;
  private readonly compactionStrategy: CompactionStrategy;
  private pendingUserMessageId?: string;
  private acceptingSteering = false;
  private steeringContinuation = false;
  private steeringWaitAbort?: AbortController;
  private pendingSteering = new Map<AgentMessage, { id: string; toolNames: string[] }>();
  private pendingOverflow = false;
  private overflowRecoveryAttempted = false;
  private overflowRecoveryInProgress = false;
  private suppressOverflowRunEnd = false;
  private turnHadError = false;
  /** Bumped at the start of each parent `prompt()` / `executeApprovedPlan()`. */
  private turnEpoch = 0;
  private compactionAbort?: AbortController;
  private compactionInProgress = false;
  /** Runtime operations that own a durable turn until their async cleanup ends. */
  private readonly activeTurnSettlements = new Map<string, Promise<void>>();
  /** The in-flight checkpoint was cut short by Stop/dispose, not by a failure. */
  private compactionAborted = false;
  /** Set by the `new_context` tool, consumed at the next turn boundary. */
  private pendingModelCompaction = false;
  /** One-shot request to finish the current turn at the next boundary. */
  private gracefulStopRequested = false;
  /** Codex's `claim_*` flags: one of each reminder per context window. */
  private contextReminderClaimed = false;
  private contextFallbackReminderClaimed = false;
  private activeToolProgressCleanups = new Set<(flush: boolean) => void>();
  /**
   * Abort handlers for the tool calls currently awaiting `tools.execute`.
   * `abort()` drives these directly: a tool must be released even when the
   * signal it was handed never fires, or the stop RPC stays pending forever.
   */
  private activeToolAborts = new Set<() => void>();
  private hostCloseUnsubscribe?: () => void;
  private turnSubagentUsage?: MessageUsage;
  private compactionRequestShape?: CompactionRequestShape;
  private compactionShapeLogged = false;
  private compactionDiagnosticBudget?: {
    hardLimit: number;
    outputBudget: number;
    plannedChunks: number;
  };

  constructor(opts: AgentRuntimeOptions) {
    this.sessionId = opts.sessionId;
    this.turnId = opts.turnId;
    this.mode = opts.mode;
    this.planningState = proposalKindForMode(this.mode) ? "planning" : "inactive";
    this.provider = opts.provider;
    this.thinkingLevel = clampThinkingLevel(opts.provider, opts.thinkingLevel);
    this.infiniteProviderRetry = opts.infiniteProviderRetry === true;
    this.fastMode = opts.fastMode === true;
    this.todoReminderEnabled = opts.todoProgressReminderEnabled !== false;
    this.browserApproval = opts.browserApproval ?? "auto";
    this.jevApiKey = opts.jevApiKey;
    this.host = opts.host;
    this.batchPlanner = new BatchPlanner(this.host, this.sessionId);
    this.onDiagnostic = opts.onDiagnostic ?? (() => undefined);
    this.hostCloseUnsubscribe = this.host.onClose?.(() => {
      this.cleanupActiveToolProgress();
    });
    this.streamSink = createStreamCoalescer(opts.onEvent);
    this.onEvent = (envelope) => this.streamSink.push(envelope);
    this.pluginTools = opts.pluginTools ?? [];
    this.pluginSkills = [...(opts.pluginSkills ?? [])].sort((left, right) => left.id.localeCompare(right.id));
    this.trustedExtensionSpecs = opts.trustedExtensions ?? [];
    this.team = opts.team ? { ...opts.team } : undefined;
    this.subagents = opts.subagents ?? [];
    this.subagentProviders = opts.subagentProviders ?? {};
    this.subagentModelKeys = new Set(opts.subagentModelKeys ?? []);
    this.subagentOverrideProviders = {};
    if (!isCommandShellOption(opts.commandShell) || !opts.commandShell.available) {
      throw Object.assign(new Error("active command shell is invalid or unavailable"), {
        errorCode: "COMMAND_SHELL_INVALID",
      });
    }
    this.commandShell = opts.commandShell;
    this.remoteWorkspace = opts.remoteWorkspace;
    this.scratchDir = opts.remoteWorkspace ? undefined : opts.scratchDir;
    this.visualizationsDir = opts.remoteWorkspace ? undefined : opts.visualizationsDir;
    this.projectPath = opts.remoteWorkspace?.path ?? (opts.projectPath?.trim() || undefined);
    // Remote workspaces are never isolated (ADR 0329).
    this.workspaceRoot = opts.remoteWorkspace ? undefined : opts.workspaceRoot?.trim() || undefined;
    this.customSystemPrompt = opts.customSystemPrompt;
    this.baseProjectInstructions = opts.projectInstructions;
    this.projectInstructions = opts.projectInstructions;
    this.projectMemory = opts.projectMemory?.trim() || undefined;
    this.compactionEnabled = compactionEnabled(opts.compactionSettings);
    this.compactionStrategy = resolveCompactionStrategy(opts.compactionStrategy);

    this.rebuildToolCatalog();
    const model = buildProviderModel(this.provider);
    this.model = model;
    const models = createProviderModels(this.provider, model);
    this.models = models;
    const runtimeApiKey = providerRequestKey(this.provider);

    this.transcriptHistory = [...(opts.history ?? [])];
    this.fullEntries = this.historyToEntries(this.transcriptHistory);
    this.uniqueToolCalls = createToolCallIdentity(this.fullEntries.map((entry) => entry.message));
    this.activeCompaction = opts.compaction;
    this.delegationChains.hydrate(
      rebuildChainsFromTranscript(this.transcriptHistory),
    );
    this.personaSystemPrompt = (
      opts.customSystemPrompt?.replace ??
      opts.systemPrompt ??
      DEFAULT_RUNTIME_SYSTEM_PROMPT
    ).trim();
    this.baseSystemPrompt = this.composeBaseSystemPrompt();
    this.refreshToolDeclarationPolicy();
    this.restoreDeferredToolsFromContext();
    const tools = this.declaredTools();
    this.agent = new Agent({
      identity: DESKTOP_AGENT_IDENTITY,
      streamFn: (m, context, options) => {
        this.setAgentActivity({ phase: "waiting-model", since: Date.now() });
        this.providerResponseStatus = undefined;
        this.providerRetryHeaders = undefined;
        this.providerRequestBytes = undefined;
        this.providerRequestMessages = context.messages?.length;
        // Park what this request is expected to cost, so the usage report that
        // settles it can be measured against it (`contextBudget` corrects the
        // same shape).
        // The target model travels with the estimate: hosted search only
        // costs what this model's adapter will actually replay.
        this.inFlightContextEstimate = estimateContextTokens(
          context.messages ?? [],
          m,
        );
        // A new model request starts a new transport streak: the evidence that
        // justified a rebuild does not carry into the next request (issue #234).
        this.providerFetchFailure = undefined;
        this.providerTransportHealth.reset();
        const requestOptions: SimpleStreamOptions = withProviderHeaders(
          withOpenCodeSessionHeaders(
            {
              ...options,
              maxRetries: PROVIDER_REQUEST_MAX_RETRIES,
              sessionId: this.sessionId,
              // pi-ai only exposes onResponse after a request succeeds. Capture the
              // failed response separately so a 429 can honor Retry-After headers,
              // and capture the transport cause of a rejection while the original
              // Error still exists (issue #234).
              fetch: providerRequestFetch(
                m.api,
                captureProviderResponse(
                  options?.fetch,
                  (response, requestBytes, failure) => {
                    this.providerResponseStatus = response?.status;
                    this.providerRequestBytes = requestBytes;
                    this.providerFetchFailure = failure;
                    if (failure) this.recoverProviderTransport(failure);
                    // A gateway 502/503 can also state Retry-After, so keep headers
                    // for every status whose delay is usable, not only for 429.
                    this.providerRetryHeaders = carriesRetryDelayHeaders(
                      response?.status,
                    )
                      ? response?.headers
                      : undefined;
                  },
                ),
                this.provider.authKind,
              ),
              onResponse: async (response, responseModel) => {
                this.providerResponseStatus = response.status;
                await options?.onResponse?.(response, responseModel);
              },
            },
            {
              ...openCodeEndpointFromProvider(this.provider, m),
              sessionId: this.sessionId,
            },
          ),
          mergeProviderHeaders(
            copilotRequestHeaders(this.provider, context),
            this.provider.headers,
          ),
          m.api,
        );
        // Only main turns ask for the priority tier: subagents, compaction and
        // one-shot requests build their own options and keep the default.
        const hookedOptions = withFastModeOptions(
          withToolPairingOptions(
            withSessionAffinityOptions(
              this.withExtensionProviderHooks(requestOptions, m),
              {
                provider: this.provider,
                api: m.api,
                baseUrl: m.baseUrl,
                sessionId: this.sessionId,
              },
            ),
          ),
          m.api,
          this.fastMode,
        );
        // Both output clamps, ours and pi-ai's inside `streamSimple`, must see
        // the instructions the adapter sends, not every superseded snapshot.
        const requestContext = requestTranscript(m, context);
        const attemptOptions: SimpleStreamOptions = {
          ...hookedOptions,
          // Cap the output budget at the pi-harbor layer so the estimate
          // holds for both adapter branches: `streamSimple` re-derives
          // max_tokens, but the low-level `stream` path used by
          // `thinkingLevel: "omit"` would otherwise send it untouched, and
          // both consume an estimate that under-counts CJK text (issue B).
          maxTokens: clampOutputToContext(m, requestContext, hookedOptions.maxTokens),
        };
        const usageTurnId = this.turnId;
        const retryStream = createProviderRetryStream(
          m,
          requestContext,
          attemptOptions,
          (retryOptions) => {
            // Each network attempt owns its idle clock and abort signal.
            // Deliberate backoff must not look like a stalled provider stream.
            const stallAbort = new AbortController();
            const timedOptions = {
              ...retryOptions,
              signal: AbortSignal.any([
                ...(retryOptions.signal ? [retryOptions.signal] : []),
                stallAbort.signal,
              ]),
            };
            const stream = accountModelStream(m, () =>
              this.thinkingLevel === "omit"
                ? this.models.stream(omitThinkingModel(m), requestContext, timedOptions)
                : this.models.streamSimple(m, requestContext, timedOptions), {
                providerId: this.provider.id,
                nativeCost: this.provider.modelConfig?.nativeCost,
                onUsage: (usage) => this.emit({ type: "usage", usage }, usageTurnId),
              });
            return withStreamIdleTimeout(stream, m, streamIdleTimeoutMs(), () => stallAbort.abort());
          },
          {
            claim: (error, phase) => this.claimProviderRetry(error, phase),
            headers: () => this.providerRetryHeaders,
            status: () => this.providerResponseStatus,
            failure: () => this.providerFetchFailure,
            onRetry: ({ error, attempt, delayMs }) => {
              this.setAgentActivity({
                phase: "retrying",
                since: Date.now(),
                attempt,
                ...(this.infiniteProviderRetry ? { infinite: true } : {}),
                retryDelayMs: delayMs,
                error: this.retryActivityError(error),
              });
            },
          },
        );
        return this.uniqueToolCalls(retryStream, context.messages);
      },
      // A vendor account has no long-lived key. Leaving it unset keeps pi-ai
      // from overriding the auth the provider just resolved for this request.
      getApiKey: async () => runtimeApiKey || undefined,
      // The provider's rule that a tool-call id is unique is enforced here, on
      // the last view before the wire: the request is the only place it can be
      // guaranteed for both a rebuilt context and one that grew in this process.
      convertToLlm: async (messages) => {
        await this.systemJournal.persist(messages, this.fullEntries, async (message) => {
          await this.host.call("session.appendMessage", {
            sessionId: this.sessionId, turnId: this.turnId, message,
          });
        });
        return alignRetainedReasoningIdentity(
          convertToLlm(this.dropDuplicateToolCalls(messages)), this.reasoningReplayIdentity(),
        );
      },
      prepareRequest: ({ context }) => this.prepareToolDeclarations(context),
      // Extensions see every provider request, including the first one of a
      // run, which `prepareNextTurn` never reaches (spec 16 §6, issue #1838).
      // The checklist reminder rides the same seam, ahead of the extensions,
      // so they see the request that is actually sent (ADR 0355).
      transformContext: (messages) => this.extensionContext(this.withTodoProgressReminder(messages)),
      prepareNextTurnWithContext: (context, signal) =>
        this.prepareNextTurn(context, signal),
      afterToolCall: async (context) => this.afterToolCall(context),
      initialState: {
        model,
        tools: [],
        thinkingLevel: agentThinkingLevel(this.thinkingLevel),
        messages: initialSystemTranscript(this.composeSystemPrompt(), tools, this.liveSessionContext().messages, this.composedSections),
      },
      // Plan transitions must be the only tool call in an assistant batch.
      // Sequential execution also makes the host-confirmed mode change visible
      // before the next model request in the same run.
      beforeToolCall: (context) => this.beforeToolCall(context),
      // pi prepares the entire parallel batch in source order before launching
      // execution. Any sequential member still makes the whole batch sequential.
      toolExecution: "parallel",
      steeringMode: "all",
      // pi-agent-core 0.87 replaces shouldStopAfterTurn with finishTurn. A
      // queued renderer prompt ends a completed turn at the next boundary,
      // without treating an error or abort as a graceful stop.
      finishTurn: async ({ message }) => {
        if (!this.gracefulStopRequested) return;
        if (message.stopReason === "error" || message.stopReason === "aborted") return;
        this.gracefulStopRequested = false;
        return { action: "end" };
      },
    });

    // Avoid Pi inserting a tool-only baseline ahead of restored legacy rows.
    this.setAgentTools(tools);

    // pi awaits every listener, so a throw here would reject the run in
    // progress and, with nothing awaiting that rejection, could take the whole
    // sidecar down. Contain it: log with the session attached and let the
    // loop continue; a handler that failed on one event still sees the next.
    this.agent.subscribe((event) =>
      this.handleAgentEvent(event).catch((error: unknown) => {
        this.logEventHandlerFailure(event, error);
      }),
    );
  }

  private logEventHandlerFailure(event: AgentEvent, error: unknown): void {
    const detail =
      error instanceof Error
        ? `${error.name}: ${error.message}${error.stack ? `\n${error.stack}` : ""}`
        : String(error);
    process.stderr.write(
      `[agent-runtime] event handler failed (session=${this.sessionId} turn=${this.turnId} event=${event.type}): ${detail}\n`,
    );
  }

  /** Update the opt-in retry policy without rebuilding an idle runtime. */
  setInfiniteProviderRetry(enabled: boolean): void {
    if (this.disposed) throw new Error("runtime disposed");
    this.infiniteProviderRetry = enabled;
  }

  /** Apply the session `/fast` switch to the next turn of a reused runtime. */
  setFastMode(enabled: boolean): void {
    if (this.disposed) throw new Error("runtime disposed");
    this.fastMode = enabled;
  }

  /** Turn the silent checklist reminder on or off from the next provider request. */
  setTodoProgressReminder(enabled: boolean): void {
    if (this.disposed) throw new Error("runtime disposed");
    this.todoReminderEnabled = enabled;
  }

  /**
   * Attach the silent checklist note when it is due, or revoke one an earlier
   * request left in the folded system state (ADR 0355). Revocation depends on
   * neither the switch nor the mode, so a note never outlives its request.
   */
  private withTodoProgressReminder(messages: AgentMessage[]): AgentMessage[] {
    const decision = decideTodoReminder(this.todoReminder, {
      enabled: this.todoReminderEnabled,
      agentMode: this.mode === "agent",
      messages,
      now: Date.now(),
    });
    this.todoReminder = decision.state;
    return withTodoProgressNote(messages, decision.note);
  }

  /** Refresh catalog instructions without changing the running session owner. */
  setPluginSkills(skills: PluginSkillDef[]): void {
    if (this.disposed) throw new Error("runtime disposed");
    if (this.getStatus().isRunning) throw new Error("cannot update skills during an active turn");
    const sorted = [...skills].sort((left, right) => left.id.localeCompare(right.id));
    if (pluginSkillsDigest(this.pluginSkills) === pluginSkillsDigest(sorted)) return;
    this.pluginSkills = sorted;
    this.rebuildToolCatalog();
    this.setAgentTools(this.activeTools());
    this.setAgentSystemPrompt(this.composeSystemPrompt());
  }

  /**
   * Replace the delegation launch state Main recomposed for this session.
   *
   * A roster setting (a member's model, tools, thinking level, or an on/off or
   * gate switch) travels with the prompt, so a card the user edits while the
   * main model is still replying would otherwise keep delegating on the
   * previous round's state until the turn settled and the runtime was rebuilt.
   * Main pushes the same catalog a fresh launch would have composed, which
   * makes the next `Task` of the running turn resolve exactly like a launch.
   *
   * Only a start observes this: a delegate that is already running keeps its
   * own binding and its own transcript (ADR 0279), so nothing in flight is
   * stopped or rewritten here.
   */
  applyDelegationLaunch(launch: RuntimeDelegationLaunch): void {
    if (this.disposed) throw new Error("runtime disposed");
    this.team = launch.team ? { ...launch.team } : undefined;
    this.subagents = launch.subagents ?? [];
    this.subagentProviders = launch.subagentProviders ?? {};
    this.subagentModelKeys = new Set(launch.subagentModelKeys ?? []);
    // The delegation paragraph is part of the system prompt, so recompose it
    // before the tool catalog: a roster that just gained its first member also
    // gains the `Task` tool and the guidance that explains it.
    this.baseSystemPrompt = this.composeBaseSystemPrompt();
    this.rebuildToolCatalog();
    this.setAgentSystemPrompt(this.composeSystemPrompt());
    this.setAgentTools(this.activeTools());
  }

  /** Switch the planning state on this Agent without creating another Agent. */
  setMode(mode: Mode): void {
    if (this.disposed) throw new Error("runtime disposed");
    // Plan and Goal are both contract-negotiating states (D198); only Agent
    // executes freely.
    const kind = proposalKindForMode(mode);
    const planningState: PlanningState = kind ? "planning" : "inactive";
    const details = kind ? { kind } : {};
    if (this.mode === mode) {
      this.setPlanningState(planningState, details);
      return;
    }
    this.mode = mode;
    this.activeDeferredToolNames.clear();
    this.rebuildToolCatalog();
    this.restoreDeferredToolsFromContext();
    this.setAgentSystemPrompt(this.composeSystemPrompt());
    this.setAgentTools(this.activeTools());
    this.setPlanningState(planningState, details);
  }

  getMode(): Mode {
    return this.mode;
  }

  private agentUsesTranscriptSystemMessages(): boolean {
    let current: object | null = this.agent.state as unknown as object;
    while (current) {
      const descriptor = Object.getOwnPropertyDescriptor(current, "systemPrompt");
      if (descriptor) return typeof descriptor.get === "function" && !descriptor.set;
      current = Object.getPrototypeOf(current) as object | null;
    }
    return false;
  }

  private setAgentSystemPrompt(prompt: string): void {
    if (!this.agentUsesTranscriptSystemMessages()) {
      (this.agent.state as unknown as { systemPrompt: string }).systemPrompt = prompt;
      return;
    }
    this.agent.state.messages = prompt === this.composedSystemPrompt
      ? syncSystemSections(this.agent.state.messages, this.composedSections)
      : replaceSystemPrompt(this.agent.state.messages, prompt);
  }

  private setAgentMessages(messages: AgentMessage[]): void {
    if (!this.agentUsesTranscriptSystemMessages()) {
      this.agent.state.messages = messages;
      return;
    }
    this.agent.state.messages = rebuildSystemTranscript(
      this.agent.state.messages.filter((message) => message.role !== "system" || !this.systemJournal.isPersisted(message)), messages,
    );
  }

  /**
   * The tools and transcript the next provider request starts from: the
   * declared tools plus any declaration or activation change the transcript
   * does not carry yet. Pure: `prepareToolDeclarations` applies the change,
   * and the BTW snapshot (ADR 0346) only reads it.
   */
  private nextRequestDeclarations(base: AgentMessage[]): { messages: AgentMessage[]; tools: AgentTool[] } {
    const tools = this.declaredTools();
    let messages = base;
    const changes = getToolStateChanges(getCurrentTools(messages), tools.map(toToolDeclaration));
    if (changes.toolsAdded.length || changes.toolsRemoved.length) {
      messages = [...messages, {
        role: "system", content: "", ...changes, timestamp: Date.now(),
      }];
    }
    if (this.trackToolActivation && this.declarationPolicy) {
      messages = syncToolActivation(messages, toolActivationSection(
        this.declarationPolicy.key, this.activeDeferredToolNames,
      ));
    }
    return { messages, tools };
  }

  /** Steering is consumed after next-turn preparation; sync before dispatch. */
  private prepareToolDeclarations(context: AgentContext): AgentLoopTurnUpdate {
    const { messages, tools } = this.nextRequestDeclarations(context.messages);
    for (const message of messages.slice(context.messages.length)) {
      this.agent.state.messages.push(message);
    }
    return { context: { ...context, messages, tools } };
  }

  private setAgentTools(tools: AgentTool[]): void {
    this.agent.state.tools = this.declarationPolicy?.tools ?? tools;
    if (this.trackToolActivation && this.declarationPolicy) {
      const section = toolActivationSection(this.declarationPolicy.key, this.activeDeferredToolNames);
      this.composedSections = { ...this.composedSections, [TOOL_ACTIVATION_SECTION]: section };
      this.composedSystemPrompt = Object.values(this.composedSections).filter(Boolean).join("\n\n");
      this.agent.state.messages = syncToolActivation(this.agent.state.messages, section);
    }
  }

  private agentSystemPromptContent(): string {
    return this.agentUsesTranscriptSystemMessages()
      ? systemPromptContent(this.agent.state.messages)
      : this.agent.state.systemPrompt;
  }
  /**
   * Persona line plus the operational rules a custom SYSTEM.md must not
   * remove (tool guidance, delegation, editing, scratch, skills).
   *
   * Composed from the current launch state rather than only at construction,
   * because a live delegation roster change (`applyDelegationLaunch`) can add
   * or remove the delegation paragraph mid-turn.
   */
  private composeBaseSystemPrompt(): string {
    const parts = [
      // Workflow rules.
      "Complete the requested work and relevant checks without expanding scope. Preserve unrelated user changes. Resolve recoverable blockers yourself.",
      // Visibility rules.
      "Before each tool batch, briefly state its purpose. Keep the user informed during long work. The final response must state the outcome, verification, and remaining blockers. Never claim actions or checks you did not perform.",
      // File-reference formatting.
      "File references: when citing a real local file, use a Markdown link with a short label and the exact absolute path as its target, e.g. [file.ts](/workspace/src/file.ts:42). Add only a starting line (:line or :line:column) when useful; do not use ranges or GitHub #L anchors. Wrap destinations containing spaces in angle brackets. Do not wrap links in backticks or use file://, vscode://, or https:// for local files. Link only to existing files in the accessible workspace; mention unavailable or other-repository files as code text.",
      // Delegation steering (ADR 0089); Team mode replaces it and has no
      // Task `model` argument to summarize (ADR 0339).
      ...(this.subagents.length
        ? [
            delegationGuidance(this.team?.enabled === true),
            ...(this.team?.enabled !== true && this.subagentModelSummary()
              ? [this.subagentModelSummary()!]
              : []),
          ]
        : []),
      // Editing workflow.
      `Editing workflow: inside the advertised workspace, use Edit for small, uniquely anchored changes and Write for new files or intentional whole-file rewrites. Never modify the same path concurrently. Do not use shell apply_patch, git apply, patch, or hand-edited unified-diff files. On failure, diagnose the cause, refresh content or anchors with Read or a complete tool-provided reveal when needed, and correct the payload before retrying. After three failed edit attempts on the same path in one user turn, stop editing that path, report the exact error, and continue unblocked work. For an authorized worktree outside the advertised workspace, use a guarded, deterministic Bash edit that aborts on unexpected content, then verify the diff.`,
      // Shell dialect and scratch variable are selected by host-core.
      commandShellGuidance(this.commandShell, this.scratchDir),
      // Session scratch directory (D114).
      ...(this.scratchDir
        ? [
            `Your scratch directory for this session is \`${formatScratchDirForShell(this.commandShell, this.scratchDir)}\` (in Bash: ${shellScratchVariable(this.commandShell)}). Store ad-hoc temporary and intermediate files there using absolute paths. Workspace writes must be task-related project files or required toolchain outputs. Scratch persists across turns and is deleted with the session.`,
          ]
        : []),
      // Inline visualizations (ADR gen-ui-inline-visualization).
      ...(this.visualizationsDir
        ? [
            `Visualization directory (absolute paths only, .html fragments only; see the ${GEN_UI_SKILL_ID} skill): \`${this.visualizationsDir}\``,
          ]
        : []),
      // Isolated session (ADR 0329).
      ...(this.workspaceRoot ? [isolatedWorkspaceGuidance()] : []),
    ];
    // A custom SYSTEM.md replaces only the product persona line, never the
    // operational rules: tool guidance, delegation steering and scratch
    // mechanics keep the desktop working (issue #542).
    return [this.personaSystemPrompt, ...parts].join("\n\n");
  }

  private composeSystemPrompt(): string {
    const projectPrompt = projectInstructionsPrompt(this.projectInstructions);
    const memoryPrompt = projectMemoryPrompt(this.projectMemory);
    const optionalToolsPrompt = this.optionalToolsPrompt();
    this.composedSections = {
      runtime: this.baseSystemPrompt,
      ...(this.trackToolActivation && this.declarationPolicy ? {
        [TOOL_ACTIVATION_SECTION]: toolActivationSection(this.declarationPolicy.key, this.activeDeferredToolNames),
      } : {}),
      ...pluginSkillsPromptSections(this.pluginSkills),
      // The resumable-delegation list deliberately stays out: it changes on
      // every settlement, and a system-prompt change rewrites the request
      // prefix provider prompt caches key on (ADR 0337). `TaskList` carries it
      // instead, so the parent pays for it only when it reads it.
      context: composeModeSystemPrompt(this.mode, [
        ...(this.customSystemPrompt?.append ? [this.customSystemPrompt.append] : []),
        ...(optionalToolsPrompt ? [optionalToolsPrompt] : []),
        ...(projectPrompt ? [projectPrompt] : []),
        ...(memoryPrompt ? [memoryPrompt] : []),
      ].join("\n\n")),
    };
    const composed = Object.values(this.composedSections).filter(Boolean).join("\n\n");
    this.composedSystemPrompt = composed;
    return composed;
  }
  /**
   * Host failures and mutation-failure termination are recorded per tool-call
   * id while the call runs; this is where they reach pi's tool-error channel.
   * Subagents reuse it so a delegate's host failure behaves like the parent's.
   */
  private resolveOwnToolOutcome({
    toolCall,
  }: AfterToolCallContext): SubagentToolOutcome | undefined {
    const terminate = this.terminatingToolCalls.delete(toolCall.id);
    const failed = this.failedHostToolCalls.delete(toolCall.id);
    const error = this.delegateMutationTerminations.get(toolCall.id);
    this.delegateMutationTerminations.delete(toolCall.id);
    if (!failed) return terminate ? { terminate: true } : undefined;
    return {
      isError: true,
      ...(terminate ? { terminate: true } : {}),
      ...(error ? { error } : {}),
    };
  }

  private async afterToolCall(
    context: AfterToolCallContext,
  ): Promise<AfterToolCallResult | undefined> {
    const own = this.resolveOwnToolOutcome(context);
    // The tracker records the arguments of a write the host accepted and
    // forgets the list on any failure. It trusts the host's verdict, not an
    // extension's later report; `own` is reused because resolving the outcome
    // again would drop a recorded host failure (ADR 0355).
    this.todoReminder = observeTodoToolCall(this.todoReminder, {
      name: context.toolCall.name,
      args: context.args,
      failed: context.isError || own?.isError === true,
    }, Date.now());
    const fromExtensions = await this.extensionToolResult(context, own);
    if (!fromExtensions) return own;
    return { ...(own ?? {}), ...fromExtensions };
  }

  /** `tool_call` hook: an extension may block a call with a reason (spec 16 §6). */
  private async extensionToolCall(
    context: BeforeToolCallContext,
  ): Promise<BeforeToolCallResult | undefined> {
    const runner = this.extensionRunner;
    if (!runner?.hasHandlers("tool_call")) return undefined;
    const result = await runner.emit<BeforeToolCallResult>("tool_call", {
      type: "tool_call",
      toolName: context.toolCall.name,
      toolCallId: context.toolCall.id,
      input: context.args,
    }, (acc, next) => (acc?.block ? acc : next));
    if (!result?.block) return undefined;
    return { block: true, reason: result.reason ?? "blocked by a trusted extension" };
  }

  /** `tool_result` hook: an extension may replace content, details, or the error flag. */
  private async extensionToolResult(
    context: AfterToolCallContext,
    own: AfterToolCallResult | undefined,
  ): Promise<AfterToolCallResult | undefined> {
    const runner = this.extensionRunner;
    if (!runner?.hasHandlers("tool_result")) return undefined;
    const result = await runner.emit<AfterToolCallResult>("tool_result", {
      type: "tool_result",
      toolName: context.toolCall.name,
      toolCallId: context.toolCall.id,
      input: context.args,
      content: context.result.content,
      details: context.result.details,
      isError: own?.isError ?? context.isError,
    }, (acc, next) => ({ ...(acc ?? {}), ...next }));
    if (!result) return undefined;
    const out: AfterToolCallResult = {};
    if (result.content !== undefined) out.content = result.content;
    if (result.details !== undefined) out.details = result.details;
    if (result.isError !== undefined) out.isError = result.isError;
    return Object.keys(out).length ? out : undefined;
  }

  /**
   * `context` hook: extensions may rewrite the message list of one provider
   * request. The replacement only shapes that request; the run's working
   * context and the transcript keep the original messages.
   */
  private async extensionContext(messages: AgentMessage[]): Promise<AgentMessage[]> {
    const runner = this.extensionRunner;
    if (!runner?.hasHandlers("context")) return messages;
    const result = await runner.emit<{ messages?: AgentMessage[] }>(
      "context",
      { type: "context", messages },
      (_acc, next) => next,
    );
    return Array.isArray(result?.messages) ? result.messages : messages;
  }

  /** Mirror pi-agent-core events to extension handlers (spec 16 §6). */
  private forwardAgentEventToExtensions(event: AgentEvent): void {
    const runner = this.extensionRunner;
    if (!runner) return;
    const payload: Record<string, unknown> | undefined = (() => {
      switch (event.type) {
        case "agent_start":
          return { type: "agent_start" };
        case "agent_end":
          return { type: "agent_end", messages: (event as { messages?: unknown }).messages ?? [] };
        case "turn_start":
          this.extensionTurnIndex += 1;
          return { type: "turn_start", turnIndex: this.extensionTurnIndex, timestamp: Date.now() };
        case "turn_end":
          return {
            type: "turn_end",
            turnIndex: this.extensionTurnIndex,
            message: (event as { message?: unknown }).message,
            toolResults: (event as { toolResults?: unknown }).toolResults ?? [],
          };
        case "message_start":
        case "message_update":
        case "message_end":
          return { type: event.type, message: (event as { message?: unknown }).message };
        case "tool_execution_start":
        case "tool_execution_update":
        case "tool_execution_end":
          return { ...(event as unknown as Record<string, unknown>) };
        default:
          return undefined;
      }
    })();
    if (!payload || !runner.hasHandlers(payload.type as string)) return;
    void runner.emit(payload.type as any, payload);
  }

  private async beforeToolCall(
    context: BeforeToolCallContext,
  ): Promise<BeforeToolCallResult | undefined> {
    if (this.deferredToolNames.has(context.toolCall.name) && !this.activeDeferredToolNames.has(context.toolCall.name)) {
      return { block: true, reason: `Call ${TOOL_SEARCH_NAME} to activate ${context.toolCall.name} before using it. A tool declaration does not grant execution permission.` };
    }
    const toolCalls = (context.assistantMessage.content as Array<{ type?: string }>).filter(
      (block) => block.type === "toolCall",
    );
    const transition = MODE_TRANSITION_TOOL_NAMES.has(context.toolCall.name);
    const transitionInBatch = toolCalls.some((block) =>
      MODE_TRANSITION_TOOL_NAMES.has((block as { name?: string }).name ?? ""),
    );
    if (transitionInBatch && toolCalls.length !== 1) {
      return {
        block: true,
        reason: `${[...MODE_TRANSITION_TOOL_NAMES].join(", ")} must be the only tool call in the assistant message.`,
      };
    }
    if (!transition) {
      if (!this.isToolAllowedInMode(context.toolCall.name)) {
        return { block: true, reason: modeToolDenial(context.toolCall.name, this.mode) };
      }
      const blocked = await this.extensionToolCall(context);
      if (blocked?.block) return blocked;
      await this.preparePathToolCall(context);
      await this.registerBatchCall(context);
      return undefined;
    }
    const enterKind = enterToolKind(context.toolCall.name);
    if (enterKind && this.mode !== "agent") {
      return {
        block: true,
        reason: `${context.toolCall.name} is available only in Agent mode.`,
      };
    }
    const submitKind = submitToolKind(context.toolCall.name);
    if (submitKind && this.mode !== submitKind) {
      return {
        block: true,
        reason: `${context.toolCall.name} is available only in ${modeLabel(submitKind)} mode.`,
      };
    }
    return undefined;
  }

  private setPlanningState(
    state: PlanningState,
    details: {
      kind?: ProposalKind;
      proposalId?: string;
      title?: string;
      markdown?: string;
      question?: string;
      artifact?: PlanProposal["artifact"];
      version?: number;
      plan?: string;
      action?: "approve" | "reject";
      targetPermissionMode?: "ask" | "accept-edits" | "auto";
      executionId?: string;
      executionState?: PlanProposal["executionState"];
      proposal?: PlanProposal;
    } = {},
  ): void {
    this.planningState = state;
    this.pendingPlanId = details.proposalId;
    this.emit({ type: "planning_state", state, ...details });
  }

  /**
   * First reason this runtime cannot be reused for the given config, or null
   * when it matches. Field names are diagnostics, not API: they name the
   * comparison that failed so a rebuild can be attributed (#1948) instead of
   * leaving "why did my cache reset" unanswerable.
   */
  firstMismatch(config: RuntimeMatchConfig): string | null {
    const requestedPluginTools = config.pluginTools ?? [];
    const current = safeJson([...this.pluginTools].sort((a, b) => a.name.localeCompare(b.name)));
    const next = safeJson([...requestedPluginTools].sort((a, b) => a.name.localeCompare(b.name)));
    const currentThinkingLevels = [
      ...(this.provider.supportedThinkingLevels ?? ["off"]),
    ]
      .sort()
      .join(",");
    const nextThinkingLevels = [
      ...(config.provider.supportedThinkingLevels ?? ["off"]),
    ]
      .sort()
      .join(",");
    const extensionAgentMatches =
      Boolean(this.provider.extensionAgentKey) &&
      this.provider.extensionAgentKey === config.provider.extensionAgentKey &&
      this.provider.modelId === config.provider.modelId;
    // An extension agent is identified by its key and model alone; the other
    // provider fields belong to the plugin that declared it.
    if (!extensionAgentMatches) {
      const providerChecks: Array<[string, boolean]> = [
        ["provider.id", this.provider.id === config.provider.id],
        ["provider.modelId", this.provider.modelId === config.provider.modelId],
        ["provider.baseUrl", (this.provider.baseUrl ?? "") === (config.provider.baseUrl ?? "")],
        ["provider.apiKey", this.provider.apiKey === config.provider.apiKey],
        ["provider.authKind", this.provider.authKind === config.provider.authKind],
        ["provider.apiStyle", (this.provider.apiStyle ?? "") === (config.provider.apiStyle ?? "")],
        ["provider.headers", providerHeadersEqual(this.provider.headers, config.provider.headers)],
        ["provider.supportsReasoning", this.provider.supportsReasoning === config.provider.supportsReasoning],
        ["provider.supportedThinkingLevels", currentThinkingLevels === nextThinkingLevels],
        ["provider.modelConfig", safeJson(this.provider.modelConfig ?? null) === safeJson(config.provider.modelConfig ?? null)],
      ];
      for (const [field, ok] of providerChecks) {
        if (!ok) return field;
      }
    }
    const checks: Array<[string, boolean]> = [
      ["disposed", !this.disposed],
      ["mode", this.mode === config.mode],
      ["jevApiKey", this.jevApiKey === config.jevApiKey],
      ["thinkingLevel", this.thinkingLevel === clampThinkingLevel(config.provider, config.thinkingLevel)],
      ["pluginTools", current === next],
      ["commandShell", safeJson(this.commandShell) === safeJson(config.commandShell)],
      ["projectInstructions", safeJson(this.baseProjectInstructions ?? null) === safeJson(config.projectInstructions ?? null)],
      // Editing SYSTEM.md / APPEND_SYSTEM.md retires the runtime so the next
      // prompt recomposes from the fresh content.
      ["customSystemPrompt", safeJson(this.customSystemPrompt ?? null) === safeJson(config.customSystemPrompt ?? null)],
      ["projectMemory", (this.projectMemory ?? "") === (config.projectMemory?.trim() ?? "")],
      ["projectPath", (this.projectPath ?? "") === (config.remoteWorkspace?.path ?? config.projectPath?.trim() ?? "")],
      ["remoteWorkspace", safeJson(this.remoteWorkspace ?? null) === safeJson(config.remoteWorkspace ?? null)],
      ["workspaceRoot", (this.workspaceRoot ?? "") === (config.workspaceRoot?.trim() ?? "")],
      ["team", (this.team?.enabled === true) === (config.team?.enabled === true)],
      ["teamRevision", (this.team?.revision ?? null) === (config.team?.revision ?? null)],
      // Toggling a quality gate mid-session must retire the runtime, or the
      // next prompt would keep enforcing the previous round policy.
      ["teamGates", safeJson(this.team?.gates ?? null) === safeJson(config.team?.gates ?? null)],
      // Editing `~/.agents/subagents/*.md` must reach the next prompt. Definition
      // bodies are part of the `Task` tool's behavior, so unlike skills they
      // are compared in full.
      ["subagents", safeJson(this.subagents) === safeJson(config.subagents ?? [])],
      ["subagentProviders", safeJson(this.subagentProviders) === safeJson(config.subagentProviders ?? {})],
      ["subagentModelKeys", safeJson([...this.subagentModelKeys].sort()) === safeJson([...new Set(config.subagentModelKeys ?? [])].sort())],
      // Enabling or disabling a trusted extension retires the runtime so the
      // next prompt reloads the set (spec 16 §4.3).
      ["trustedExtensions", trustedExtensionIds(this.trustedExtensionSpecs) === trustedExtensionIds(config.trustedExtensions ?? [])],
    ];
    for (const [field, ok] of checks) {
      if (!ok) return field;
    }
    return null;
  }

  /** True when this runtime can be reused for a prompt with the given config. */
  matches(config: RuntimeMatchConfig): boolean {
    return this.firstMismatch(config) === null;
  }

  /**
   * Load the enabled trusted extensions (D387). Called once by the sidecar
   * after construction; a failing entry is reported through diagnostics and
   * never fails the session.
   */
  async loadTrustedExtensions(): Promise<void> {
    if (this.disposed || this.extensionRunner || this.trustedExtensionSpecs.length === 0) return;
    if (this.trustedExtensionLoad) return this.trustedExtensionLoad;
    const loading = this.loadTrustedExtensionsForSession();
    this.trustedExtensionLoad = loading;
    try {
      await loading;
    } finally {
      if (this.trustedExtensionLoad === loading) this.trustedExtensionLoad = undefined;
    }
  }

  private async loadTrustedExtensionsForSession(): Promise<void> {
    const { TrustedExtensionRunner } = await import("./extensions/runner.js");
    if (this.disposed || this.extensionRunner || this.trustedExtensionSpecs.length === 0) return;
    const runner = new TrustedExtensionRunner({
      specs: this.trustedExtensionSpecs,
      bridge: this.createExtensionBridge(),
      reservedToolNames: () => this.toolCatalog.keys(),
    });
    this.extensionRunner = runner;
    await runner.load();
    if (this.disposed) return;
    this.rebuildToolCatalog();
    this.setAgentTools(this.activeTools());
  }

  /** Run a registered extension slash command in this session (spec 16 §8). */
  async runTrustedExtensionCommand(name: string, args: string): Promise<{ handled: boolean }> {
    if (!this.extensionRunner) return { handled: false };
    return { handled: await this.extensionRunner.runCommand(name, args) };
  }

  private extensionProviderFor(agent: RegisteredTrustedExtensionAgent, model: Model<Api>): RuntimeProviderConfig {
    const supportedThinkingLevels: ThinkingLevel[] = model.reasoning
      ? ["off", "low", "medium", "high"]
      : ["off"];
    return {
      id: agent.providerId,
      name: agent.name,
      modelId: model.id,
      apiKey: "",
      authKind: "none",
      extensionAgentKey: agent.key,
      supportsReasoning: model.reasoning,
      supportedThinkingLevels,
      modelConfig: genericModelConfig(model.id, ""),
    };
  }

  private applyExtensionAgent(agent: RegisteredTrustedExtensionAgent, model: Model<Api>): void {
    // `/fast` was authorized for the model the session launched with: Main only
    // sends it when that binding has `fastModeAllowed` (ADR 0334). An extension
    // model has no such opt-in, so switching to it must not carry the priority
    // tier along. The next launch re-applies the switch from the session's
    // stored model through `setFastMode`.
    this.fastMode = false;
    this.provider = this.extensionProviderFor(agent, model);
    this.model = model;
    this.models = createExtensionAgentModels({
      providerId: agent.providerId,
      providerName: agent.name,
      model,
      stream: { stream: agent.stream, streamSimple: agent.stream },
    });
    this.thinkingLevel = clampThinkingLevel(this.provider, this.thinkingLevel);
    this.agent.state.model = model;
    this.agent.state.thinkingLevel = agentThinkingLevel(this.thinkingLevel);
  }

  async activateTrustedExtensionAgent(agentKey: string, modelId: string): Promise<boolean> {
    const found = this.extensionRunner?.findAgent(agentKey, modelId);
    if (!found) return false;
    this.applyExtensionAgent(found.agent, found.model);
    return true;
  }

  private async setExtensionModel(model: unknown, signal?: AbortSignal): Promise<boolean> {
    if (!this.extensionRunner || !this.isIdle()) return false;
    const agent = this.extensionRunner.findAgentModel(model);
    if (!agent) return false;
    const modelId = model && typeof model === "object" && typeof (model as { id?: unknown }).id === "string"
      ? (model as { id: string }).id
      : "";
    const candidate = agent.models.find((item) => item.id === modelId);
    if (!candidate) return false;
    try {
      const result = await this.host.call<{ ok?: boolean }>("extensions.model.configure", {
        sessionId: this.sessionId,
        mode: this.mode,
        providerId: agent.providerId,
        modelId: candidate.id,
        thinkingLevel: this.thinkingLevel,
      });
      if (signal?.aborted || this.disposed || result?.ok === false) return false;
      this.applyExtensionAgent(agent, candidate);
      return true;
    } catch {
      return false;
    }
  }

  private isIdle(): boolean {
    return !this.agent.state.isStreaming;
  }

  private extensionModelRegistry(): Record<string, unknown> {
    const getRunner = () => this.extensionRunner;
    const models = () => [this.model, ...(getRunner()?.getAgentModels() ?? [])];
    const hasConfiguredProvider = (providerId: string) =>
      providerId === this.provider.id ||
      providerId === this.model.provider ||
      (getRunner()?.getAgents().some((agent) => agent.providerId === providerId) ?? false);
    return {
      getAll: () => [...new Map(models().map((model) => [`${model.provider}/${model.id}`, model])).values()],
      getAvailable: () => [...new Map(models().map((model) => [`${model.provider}/${model.id}`, model])).values()],
      find: (providerId: string, modelId: string) =>
        models().find((model) => model.provider === providerId && model.id === modelId),
      getProviderDisplayName: (providerId: string) =>
        getRunner()?.getAgents().find((agent) => agent.providerId === providerId)?.name ??
        (providerId === this.provider.id ? this.provider.name : providerId),
      getProviderAuthStatus: (providerId: string) => ({
        configured: hasConfiguredProvider(providerId),
        source: "plugin",
      }),
      hasConfiguredAuth: (model: { provider?: string }) =>
        typeof model.provider === "string" && hasConfiguredProvider(model.provider),
    };
  }

  getTrustedExtensionReports() {
    return this.extensionRunner?.getLoadReports() ?? [];
  }
  /**
   * The working directory extensions see: the project root, or the session
   * scratch for a temporary session. Scratch is otherwise created lazily by the
   * first host tool call (D114), so it is created here; a failure leaves the
   * path in place, because loading extensions must not fail the session.
   */
  private extensionCwd(): string {
    const root = this.workspaceRoot ?? this.projectPath;
    if (root) return root;
    if (!this.scratchDir) return process.cwd();
    try {
      mkdirSync(this.scratchDir, { recursive: true });
    } catch {
      // pi.exec reports the missing directory itself.
    }
    return this.scratchDir;
  }

  private createExtensionBridge(): TrustedExtensionBridge {
    const runtime = this;
    return {
      sessionId: this.sessionId,
      cwd: this.extensionCwd(),
      remoteWorkspace: Boolean(this.remoteWorkspace),
      getModel: () => runtime.model,
      setModel: (model, signal) => runtime.setExtensionModel(model, signal),
      modelRegistry: runtime.extensionModelRegistry(),
      getThinkingLevel: () => agentThinkingLevel(runtime.thinkingLevel),
      setThinkingLevel: (level) => {
        runtime.thinkingLevel = clampThinkingLevel(runtime.provider, level as ThinkingLevel);
      },
      isIdle: () => !runtime.agent.state.isStreaming,
      abort: () => {
        void runtime.abort();
      },
      hasPendingMessages: () => false,
      getContextUsage: () => {
        const budget = runtime.contextBudget(runtime.agent.state.messages);
        return {
          tokens: budget.tokens,
          contextWindow: budget.hardLimit,
          percent: budget.hardLimit > 0 ? Math.round((budget.tokens / budget.hardLimit) * 100) : null,
        };
      },
      compact: () => {
        runtime.pendingModelCompaction = true;
      },
      getSystemPrompt: () => runtime.agent.state.systemPrompt,
      getActiveTools: () => runtime.activeTools().map((tool) => tool.name),
      getAllTools: () => {
        const active = new Set(runtime.activeTools().map((tool) => tool.name));
        return [...runtime.toolCatalog.values()].map((tool) => ({
          name: tool.name,
          description: tool.description,
          active: active.has(tool.name),
        }));
      },
      setActiveTools: (names) => {
        const wanted = new Set(names);
        for (const name of runtime.deferredToolNames) {
          if (wanted.has(name)) runtime.activeDeferredToolNames.add(name);
          else runtime.activeDeferredToolNames.delete(name);
        }
        runtime.setAgentTools(runtime.activeTools());
      },
      getSessionName: () => runtime.extensionSessionName,
      setSessionName: async (name, signal) => {
        await runtime.host.call("session.rename", { id: runtime.sessionId, title: name });
        if (signal?.aborted || runtime.disposed) return;
        runtime.extensionSessionName = name;
        void runtime.extensionRunner?.emit("session_info_changed", {
          type: "session_info_changed",
          name,
        });
      },
      sendUserMessage: async (content, options, signal) => {
        const text = Array.isArray(content)
          ? content
              .map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : ""))
              .join("")
          : String(content);
        // Host-owned queue (D386): Electron main routes this to the Agent
        // Host module, which drains it at the next turn boundary, or right
        // away when the session is idle. `steer` moves it to the head.
        const pushed = await runtime.host.call<{ id?: string }>("session.queuePush", {
          sessionId: runtime.sessionId,
          idempotencyKey: randomUUID(),
          content: text,
        });
        if (!signal?.aborted && !runtime.disposed && options?.deliverAs === "steer" && pushed?.id) {
          await runtime.host
            .call("session.queuePrioritize", { sessionId: runtime.sessionId, id: pushed.id })
            .catch(() => undefined);
        }
      },
      waitForIdle: () => runtime.agent.waitForIdle(),
      newSession: async () => {
        try {
          await runtime.host.call("session.create", {
            projectPath: runtime.projectPath,
            mode: runtime.mode,
          });
          return { cancelled: false };
        } catch {
          return { cancelled: true };
        }
      },
      fork: async (entryId) => {
        try {
          await runtime.host.call("session.fork", {
            sessionId: runtime.sessionId,
            throughMessageId: entryId || undefined,
          });
          return { cancelled: false };
        } catch {
          return { cancelled: true };
        }
      },
      requestUi: (extension, request, signal) => requestExtensionUi(
        (envelope) => runtime.host.call<TrustedExtensionUiResponse>("extensions.ui.request", envelope), {
          sessionId: runtime.sessionId,
          extensionId: extension.id,
          extensionLabel: extension.label,
          request,
        }, signal),
      publishCommands: (commands: TrustedExtensionCommand[]) => {
        void runtime.host
          .call("extensions.commands.publish", { sessionId: runtime.sessionId, commands })
          .catch(() => undefined);
      },
      publishDiagnostics: (diagnostics: TrustedExtensionDiagnostic[]) => {
        void runtime.host
          .call("extensions.diagnostics.publish", {
            sessionId: runtime.sessionId,
            diagnostics,
            reports: runtime.extensionRunner?.getLoadReports() ?? [],
          })
          .catch(() => undefined);
      },
    };
  }

  /** The transcript projection lives in `history-projection.ts`, shared with the context viewer. */
  private historyToEntries(history: UiMessage[]): MessageEntry[] {
    const api = apiBindingForProviderModel(this.provider).api;
    const compat = this.model.compat as { requiresReasoningContentOnAssistantMessages?: boolean } | undefined;
    return projectHistoryEntries(history, {
      api,
      accountProviderId: this.provider.id,
      modelProvider: this.model.provider,
      modelId: this.model.id,
      requiresReasoningContentOnAssistantMessages:
        api === "openai-completions" && compat?.requiresReasoningContentOnAssistantMessages === true,
    }, (row) => this.systemJournal.restore(row));
  }

  /**
   * A `tool_use` id has to be unique across the request: Anthropic-family
   * endpoints (DeepSeek's included) reject the whole turn with "tool_use ids
   * must be unique" (issue #718), and a session that hits that 400 cannot
   * continue. Every message the next request carries passes through here, so
   * this is the one place that can guarantee the provider's rule for both a
   * rebuilt context and one that grew during this process.
   *
   * The transcript is append-only and tolerates a retried append, so the same
   * call can reach the request twice: under the same row id (which the host's
   * keep-last dedupe already collapses) or a new one (which it cannot). The
   * first pending occurrence wins; a later completed pair is retained under
   * a fresh request id. New streamed executions are normalized before they
   * reach this guard or the journal. What was dropped is logged with its ids,
   * because the next report should name the writer instead of only the
   * provider's sentence.
   */
  private dropDuplicateToolCalls(messages: AgentMessage[]): AgentMessage[] {
    const drop = dedupeToolCallMessages(messages);
    reportDuplicateToolCallDrop(this.sessionId, drop);
    return drop.messages;
  }

  private entriesWithCompaction(
    checkpoint: ContextCompactionRecord | undefined = this.activeCompaction,
  ): Entry[] {
    const entries: Entry[] = [...this.fullEntries];
    if (!checkpoint) return entries;
    if (isRecord(checkpoint.details) && checkpoint.details.systemMessageJson) {
      this.systemJournal.rememberCheckpoint(checkpoint.details.systemMessageJson);
    }
    const throughIndex = entries.findIndex(
      (entry) => entry.id === checkpoint.throughMessageId,
    );
    if (throughIndex < 0) return entries;
    const compactionEntry: CompactionEntry = {
      type: "compaction",
      id: checkpoint.id,
      seq: throughIndex + 1,
      parentId: checkpoint.throughMessageId,
      timestamp: timestampMs(checkpoint.createdAt),
      summary: checkpoint.summary,
      tokensBefore: checkpoint.tokensBefore,
      // pi 0.84 dereferences `retainedTail` unconditionally when it finds a
      // previous compaction entry, so a checkpoint restored without a usable
      // tail has to read as empty rather than absent.
      retainedTail:
        retainedTailForContext(checkpoint.retainedTail, checkpoint.details) ??
        [],
      details: toJsonValue(checkpoint.details),
      // Desktop-owned checkpoints are not pi extension-hook compactions.
      fromHook: false,
      usage: checkpoint.usage as Usage | undefined,
    };
    entries.splice(throughIndex + 1, 0, compactionEntry);
    // Inserting mid-path breaks the seq/position correspondence the rest of
    // this file maintains. Renumber into fresh objects: `this.fullEntries`
    // holds the live entries and must not be mutated through the copy.
    return entries.map((entry, seq) =>
      entry.seq === seq ? entry : { ...entry, seq },
    );
  }

  private appendLiveEntry(id: string, message: AgentMessage): void {
    if (!id || this.fullEntries.some((entry) => entry.id === id)) return;
    this.fullEntries.push({
      type: "message",
      id,
      seq: this.fullEntries.length,
      parentId: this.fullEntries.at(-1)?.id ?? null,
      timestamp: timestampMs(message.timestamp),
      message,
    });
  }

  private buildToolDefinitions(): AgentTool[] {
    // With a scratch dir provisioned, file tools accept absolute paths into
    // it as a second root (D114); keep the wording in sync with host-core.
    const scratchPathHint = this.scratchDir
      ? " `path` is workspace-relative, or an absolute path inside the session scratch directory."
      : "";
    const externalPathHint =
      " An explicit path outside the workspace and session scratch roots requires permission unless the effective mode is Auto.";
    const editOpsExample = "PUT 48.=48:\n+replacement";
    const describe = (toolName: string): string => {
      if (toolName === "GenerateImages") return imageGenerationDescription;
      if (scheduledToolDescriptions[toolName]) return scheduledToolDescriptions[toolName];
      switch (toolName) {
        case "Computer":
          return (
            "Drive the desktop through the native computer-use controller (1-4 actions per call, executed in order): " +
            "screenshot, move, click, drag, scroll, type, keypress, wait, press_element, set_value, focus_element, " +
            "select_row, list_windows, focus_window, launch_app. Observe before acting, address elements by their " +
            "snapshot id (press_element/set_value) instead of coordinates when the accessibility tree provides one, " +
            "and re-observe after each batch. Every action is judged by the controller: sensitive applications, " +
            "password fields, and consequential actions (submit, purchase, delete, install, sign-in) are refused or " +
            "need confirmation, and a result with `handoff.userTookOver` means the user took the machine back — stop " +
            "and wait instead of re-sending the action. The tool is unavailable when the build has no native " +
            "controller or the OS permissions were not granted; for web pages prefer the Browser tool."
          );
        case "Browser":
          return (
            "Drive the session's work-panel browser page over CDP. `action` is required and is one of " +
            `${BROWSER_ACTIONS.join(", ")}. ` +
            "Call navigate (url, or a workspace-relative path) first when no page is connected; the first page " +
            "opens its Browser tab automatically. For a workspace HTML file, call BrowserPreview instead so the " +
            "page live-reloads. Then snapshot for the accessibility tree: every entry carries a stable `eN` uid " +
            "that stays valid only until the next snapshot, and click/fill/hover address elements by that uid " +
            "rather than by coordinates. Use back/forward/reload for history, press_key for shortcuts " +
            "(\"CTRL+ENTER\" or [\"CTRL\",\"C\"]), scroll (optionally at a uid), and wait_for to wait for " +
            "load, a selector, page text, or a URL fragment before the next snapshot. The page stays usable " +
            "while its panel is hidden or another session is visible; background actions never take focus, " +
            "so do not ask the user to open the Browser panel."
          );
        case "BrowserPreview":
          return "Open an HTML file in PI-Harbor Desktop's built-in browser panel. `path` may be relative to a project folder or this session's scratch directory, or an absolute path inside those roots. No project is required for scratch previews. The preview live-reloads on later edits to the file or its sibling assets, so call once per page.";
        case "Read":
          return (
            "Read a bounded window from an existing regular text file, never a directory. " +
            "The result always includes `totalLines` so you know the file\'s scale upfront. " +
            "`content` is line-numbered (`N:`) under a `[path#TAG]` header; `tag` is the whole-file 4-hex Edit anchor. " +
            "`truncated` is true only when this window was cut short, not merely because the file continues. " +
            "For files beyond the default window, use Grep to locate the target content first, then Read " +
            "the relevant range with `offset` and `limit`. Activate and use Glob " +
            "when a directory must be listed or the file name is uncertain." +
            `${scratchPathHint}${externalPathHint}`
          );
        case "Glob":
          return (
            "List files by glob pattern, newest first. Use `path` to scope the " +
            "directory and `limit` to bound results; patterns use `/` as a " +
            "portable separator." +
            `${scratchPathHint}${externalPathHint}`
          );
        case "Grep":
          return (
            "Search file contents with a Rust-compatible regex. `path` may name one file " +
            "or a directory tree. Use `path` and " +
            "`include` to narrow the scan, `headLimit` to bound results, and " +
            'outputMode: "filesWithMatches" or "count" when content is unnecessary; ' +
            "`path` accepts portable relative paths." +
            `${scratchPathHint}${externalPathHint}`
          );
        case "Write":
          return `Create or overwrite a file. Deliverables go into the workspace; temporary/intermediate files go into the scratch directory.${scratchPathHint}${externalPathHint}`;
        case "Edit":
          return `Replace, insert, or delete lines in an existing file. Names positions and supplies new content only — never old_string. Required: path, tag (4 hex from the latest Read/Grep/Write/Edit), ops. Ops: PUT N.=M: replace inclusive lines N–M; PUT <N: insert before N; PUT >N: insert after N; PUT >$: append; CUT N.=M delete; REM delete the file; MV DEST rename after other ops. A complete ops value for a one-line replacement is:\n${editOpsExample}\nBody rows are + plus the final line text. A PUT with body rows requires a trailing colon. PUT 48.=48 followed by + rows is invalid. A colonless PUT is only for a register paste such as PUT <1 @name. Omit -old and context rows, diff hunk headers, and apply_patch markers such as *** End Patch. Ranges name only the lines being changed. Re-ground on the tag returned by every successful write. After one failed Edit, classify the error: Read the live file for a stale tag or unseen lines (or retry unchanged on a complete EDIT_LINES_UNSEEN reveal), but correct syntax or range errors directly; do not guess. Do not edit the same path concurrently.${scratchPathHint}${externalPathHint}`;
        case "Bash":
          return `${commandShellToolDescription(this.commandShell, this.scratchDir)} Use Edit or Write instead of apply_patch, git apply, or patch; do not retry a failed shell patch command repeatedly.`;
        case "TodoWrite":
          return todoWriteDescription;
        case ASK_TOOL_NAME:
          return `Ask the user one or more questions. Keep each question to ${MAX_ASK_TOOL_QUESTION_CHARS} characters or fewer. Use Markdown in question text and option labels when formatting helps (for example, emphasis, inline code, or lists); the desktop card renders it safely. Plain strings and existing { label, description? } options are accepted; descriptions remain plain text and answers return the selected source label. The card always provides a custom user-input option.`;
        case "PluginScaffold":
          return "Create a PI-Harbor Desktop plugin from a template and load it for development. `directory` is workspace-relative and must be empty or new; `template` is one of panel-basic, agent-tool-basic, skill-pack, full-demo. Use this instead of hand-writing plugin files.";
        case "PluginCheck":
          return "Validate a PI-Harbor Desktop plugin directory against every rule the installer enforces (manifest, entry file, panel, skills, permissions, package limits). `directory` is workspace-relative. Run this before packaging.";
        case "PluginPack":
          return "Package a PI-Harbor Desktop plugin directory into an installable dist/<id>-<version>.piplug. `directory` is workspace-relative. Runs the same validation as PluginCheck first and refuses to package a plugin with errors. Never build a .piplug with shell tools — the installer only accepts uncompressed archives.";
        default:
          return `${toolName} tool via PI-Harbor Desktop host-core`;
      }
    };
    // One entry per tool: the shapes diverge enough that a chain of ternaries
    // stopped being readable.
    const parameters: Record<string, Parameters<typeof Type.Object>[0]> = {
      GenerateImages: imageGenerationParameters,
      TodoWrite: todoWriteParameters,
      Read: {
        path: pathParam(
          "Existing regular file only, never a directory; workspace-relative or explicitly approved.",
        ),
        file_path: aliasParam("path"),
        offset: Type.Optional(
          Type.Number({ minimum: 0, description: "0-based line offset; defaults to 0." }),
        ),
        limit: Type.Optional(
          Type.Number({ minimum: 1, description: "Maximum lines to return; defaults to 2000." }),
        ),
      },
      Computer: {
        actions: Type.Array(
          Type.Object(
            {
              type: Type.String({
                description: "screenshot, move, click, drag, scroll, type, keypress, wait, press_element, set_value, focus_element, select_row, list_windows, focus_window, launch_app.",
              }),
            },
            { additionalProperties: true },
          ),
          {
            minItems: 1,
            maxItems: 4,
            description: "Actions executed in order against one observation.",
          },
        ),
        surface: Type.Optional(
          Type.Union([Type.Literal("app"), Type.Literal("desktop")], {
            description: "app (default) uses the focused window and its accessibility tree; desktop uses the whole screen.",
          }),
        ),
        displayIndex: Type.Optional(
          Type.Number({ minimum: 0, description: "Display to act on; defaults to the focused window's display." }),
        ),
        windowId: Type.Optional(
          Type.String({ description: "Pin the target window from a previous observation." }),
        ),
        observation: Type.Optional(
          Type.Union(
            [
              Type.Literal("auto"),
              Type.Literal("ax"),
              Type.Literal("pixels"),
              Type.Literal("none"),
            ],
            { description: "What the result should carry; defaults to auto." },
          ),
        ),
      },
      Browser: {
        action: Type.String({
          description: "One of navigate, snapshot, screenshot, click, fill, evaluate, console, cdp.",
        }),
        url: Type.Optional(
          Type.String({ description: "http(s) URL for action=navigate." }),
        ),
        path: Type.Optional(
          Type.String({
            description: "Workspace-relative HTML file for action=navigate.",
          }),
        ),
        uid: Type.Optional(
          Type.String({
            description: "Snapshot uid (e1, e2, ...) for click/fill; valid until the next snapshot.",
          }),
        ),
        text: Type.Optional(
          Type.String({ description: "Text to enter for action=fill." }),
        ),
        expression: Type.Optional(
          Type.String({ description: "JavaScript source for action=evaluate." }),
        ),
        method: Type.Optional(
          Type.String({ description: "Allowlisted CDP method for action=cdp." }),
        ),
        params: Type.Optional(
          Type.Object({}, { additionalProperties: true, description: "CDP parameters for action=cdp." }),
        ),
        fullPage: Type.Optional(
          Type.Boolean({ description: "Capture the full page for action=screenshot." }),
        ),
        limit: Type.Optional(
          Type.Number({
            minimum: 1,
            maximum: 500,
            description: "Maximum console or network log lines to return.",
          }),
        ),
        offset: Type.Optional(
          Type.Number({
            minimum: 0,
            description: "Line offset into the console or network log.",
          }),
        ),
        since: Type.Optional(
          Type.Number({
            minimum: 0,
            description:
              "Console message sequence or network line index to resume from; pass the `since` of the previous result.",
          }),
        ),
        level: Type.Optional(
          Type.String({
            description: "Console level filter: all, log, info, warn, error, or debug.",
          }),
        ),
        key: Type.Optional(
          Type.String({
            description: "Chord for action=press_key, for example \"CTRL+ENTER\".",
          }),
        ),
        keys: Type.Optional(
          Type.Array(Type.String(), {
            description: "Key tokens for action=press_key, for example [\"CTRL\", \"C\"].",
          }),
        ),
        deltaX: Type.Optional(
          Type.Number({ description: "Horizontal scroll delta for action=scroll." }),
        ),
        deltaY: Type.Optional(
          Type.Number({ description: "Vertical scroll delta for action=scroll." }),
        ),
        unit: Type.Optional(
          Type.Union([Type.Literal("px"), Type.Literal("page")], {
            description: "Scroll unit for action=scroll; defaults to px.",
          }),
        ),
        until: Type.Optional(
          Type.String({
            description: "Condition for action=wait_for: load, selector, text, or url.",
          }),
        ),
        checked: Type.Optional(
          Type.Boolean({
            description: "Target state for action=set_checked.",
          }),
        ),
        panel: Type.Optional(
          Type.Union([Type.Literal("computed"), Type.Literal("matched")], {
            description:
              "Style panel for action=styles: computed properties, or the selectors of matching rules too.",
          }),
        ),
        tabId: Type.Optional(
          Type.String({
            description:
              "Tab id from action=tabs; every other action defaults to the session's active tab.",
          }),
        ),
        value: Type.Optional(
          Type.String({
            description: "Selector, page text, or URL fragment the wait_for condition tests.",
          }),
        ),
        tabAction: Type.Optional(
          Type.Union(
            [
              Type.Literal("list"),
              Type.Literal("new"),
              Type.Literal("select"),
              Type.Literal("close"),
            ],
            { description: "Sub-action for action=tabs; defaults to list." },
          ),
        ),
        timeoutMs: Type.Optional(
          Type.Number({
            minimum: 50,
            maximum: 15000,
            description: "Upper bound for action=wait_for; defaults to 5000.",
          }),
        ),
      },
      BrowserPreview: {
        path: pathParam("File to preview inside the session's project folders or scratch directory."),
        file_path: aliasParam("path"),
      },
      Glob: {
        pattern: pathParam("Glob pattern, for example **/*.ts."),
        query: aliasParam("pattern"),
        path: Type.Optional(
          Type.String({
            description:
              "Directory to search; defaults to the workspace root and accepts an absolute scratch path.",
          }),
        ),
        limit: Type.Optional(
          Type.Number({ minimum: 1, description: "Maximum entries; defaults to 100." }),
        ),
      },
      Grep: {
        pattern: pathParam("Rust-compatible regex matched per line."),
        query: aliasParam("pattern"),
        path: Type.Optional(
          Type.String({
            description:
              "File or directory to search; defaults to the workspace root and accepts an absolute scratch path.",
          }),
        ),
        include: Type.Optional(
          Type.String({ description: "Glob filter, for example **/*.{ts,tsx}." }),
        ),
        outputMode: Type.Optional(
          Type.Union([
            Type.Literal("content"),
            Type.Literal("filesWithMatches"),
            Type.Literal("count"),
          ]),
        ),
        headLimit: Type.Optional(
          Type.Number({ minimum: 1, description: "Maximum matches or files; defaults to 200." }),
        ),
        caseInsensitive: Type.Optional(Type.Boolean()),
      },
      Write: {
        path: pathParam("File to write; workspace-relative."),
        file_path: aliasParam("path"),
        content: Type.String(),
      },
      Edit: {
        path: pathParam("File to edit; workspace-relative."),
        file_path: aliasParam("path"),
        tag: Type.Optional(
          Type.String({
            description:
              "4 uppercase hex from the latest Read, Grep, Write, or Edit for this path. Required unless legacy old_string/new_string is used.",
          }),
        ),
        ops: Type.Optional(
          Type.String({
            description: `Newline-separated operation headers and + body rows. A PUT with body rows requires a trailing colon. Complete example:\n${editOpsExample}\nOmit -old rows, context rows, and patch markers. A colonless PUT is only for a register paste such as PUT <1 @name. Required unless legacy old_string/new_string is used.`,
          }),
        ),
        old_string: Type.Optional(
          Type.String({
            description:
              "Legacy text replacement: exact text to be replaced (must match exactly once in the target file).",
          }),
        ),
        new_string: Type.Optional(
          Type.String({
            description:
              "Legacy text replacement: new text to replace old_string with.",
          }),
        ),
      },
      Bash: {
        command: Type.String(),
        timeout: Type.Optional(
          Type.Number({
            minimum: MIN_COMMAND_TIMEOUT_SECONDS,
            // Models routinely send milliseconds; a wider schema bound lets the
            // runtime read the intent instead of burning the turn (D273 / D329).
            maximum: MAX_ACCEPTED_COMMAND_TIMEOUT,
            description:
              `Optional command timeout in seconds from 1 to ${MAX_COMMAND_TIMEOUT_SECONDS}; defaults to 60 seconds.`,
          }),
        ),
        runInBackground: Type.Optional(
          Type.Boolean({
            description:
              "Start the command as a background task that outlives the turn (dev servers, watchers, builds). Returns backgroundTaskId immediately; ignored with timeout.",
          }),
        ),
      },
      PluginScaffold: {
        template: Type.String(),
        directory: Type.String(),
        id: Type.Optional(Type.String()),
        name: Type.Optional(Type.String()),
      },
      PluginCheck: { directory: Type.String() },
      PluginPack: { directory: Type.String() },
    };
    const exec = (toolName: string): AgentTool => {
      const run: AgentTool["execute"] = async (
        toolCallId,
        params,
        signal,
        onUpdate,
      ) => {
        const mutationPath = PATH_MUTATING_TOOLS.has(toolName) && isRecord(params) && typeof params.path === "string"
          ? this.remoteWorkspace
            ? remoteMutationIdentity(this.remoteWorkspace, params.path)
            : await mutationFailureKey(
                params.path,
                this.workspaceRoot ?? this.projectPath ?? this.scratchDir,
              )
          : undefined;
        const isBash = toolName === "Bash";
        const timeoutMs = isBash ? commandTimeoutMs(params) : undefined;
        let progress = "";
        let progressDirty = false;
        let progressTimer: ReturnType<typeof setTimeout> | undefined;
        let settled = false;
        let abortRequested = false;
        let cleaned = false;
        let abortError: unknown;
        let abortPromise: Promise<void> | undefined;
        let cleanup: (flush: boolean) => void = () => undefined;
        const flushProgress = () => {
          progressTimer = undefined;
          if (!onUpdate || !progress || !progressDirty) return;
          progressDirty = false;
          try {
            onUpdate({
              content: [{ type: "text", text: progress }],
              details: { output: progress },
            });
          } catch {
            // Progress is advisory; a renderer callback must not fail the tool.
          }
        };
        const scheduleProgress = () => {
          if (!onUpdate || progressTimer || settled) return;
          progressTimer = setTimeout(flushProgress, TOOL_OUTPUT_UPDATE_THROTTLE_MS);
        };
        // Every tool can report progress: a command shell's output, a plugin
        // tool's own progress, an MCP server's `notifications/progress`, or a
        // delegate's step. The frame is display-only and the call still settles
        // into one `tool_end` carrying the final result.
        const unsubscribeOutput = this.host.onNotification
          ? this.host.onNotification((method, params) => {
              if (
                settled ||
                method !== "tools.output" ||
                !isToolProgressParams(params) ||
                params.sessionId !== this.sessionId ||
                params.toolCallId !== toolCallId
              ) {
                return;
              }
              // A command shell's report names the shell generation it belongs
              // to, so a replaced shell's late chunk cannot land in this call.
              if (
                params.commandShellId !== undefined &&
                params.commandShellId !== this.commandShell.id
              ) {
                return;
              }
              progress = appendToolProgress(progress, params.chunk);
              progressDirty = true;
              scheduleProgress();
            })
          : undefined;
        // Read-only core tools may be abandoned locally if host-core is still
        // waiting on a blocking read/search. Mutating, MCP, and plugin calls
        // must settle before the turn is reported stopped. Bash and image
        // generation retain their host process-abort path and grace window.
        const hostAbortsProcess = isBash || toolName === "GenerateImages";
        const canAbandonWait = READ_ONLY_CORE_TOOLS.has(toolName);
        const abortedMarker = Symbol("tool-aborted");
        let resolveAborted: (marker: typeof abortedMarker) => void = () => undefined;
        const aborted = new Promise<typeof abortedMarker>((resolve) => {
          resolveAborted = resolve;
        });
        let abortGraceTimer: ReturnType<typeof setTimeout> | undefined;
        let stopped = false;
        const abort = () => {
          if (abortRequested || settled) return;
          abortRequested = true;
          abortPromise = this.host
            .call("tools.abort", {
              sessionId: this.sessionId,
              toolCallId,
              toolName,
            })
            .then(
              () => undefined,
              (error) => {
                abortError = error;
              },
            );
          // Release progress/output resources before arming the grace window:
          // cleanup is idempotent and must not race the timer it would clear.
          cleanup(true);
          if (hostAbortsProcess) {
            // Bounded window for the partial output the host collected before
            // the kill; past it the turn ends regardless.
            abortGraceTimer = setTimeout(
              () => resolveAborted(abortedMarker),
              TOOL_ABORT_GRACE_MS,
            );
          } else if (canAbandonWait) {
            // These tools are read-only, so returning before their host-side
            // work drains cannot leave a write or external action behind.
            resolveAborted(abortedMarker);
          }
        };

        cleanup = (flush: boolean) => {
          if (cleaned) return;
          cleaned = true;
          settled = true;
          if (progressTimer) clearTimeout(progressTimer);
          if (flush) flushProgress();
          unsubscribeOutput?.();
          signal?.removeEventListener("abort", abort);
          this.activeToolProgressCleanups.delete(cleanup);
          this.activeToolAborts.delete(abort);
        };
        this.activeToolProgressCleanups.add(cleanup);
        if (signal?.aborted) {
          cleanup(false);
          throw Object.assign(new Error("tool execution aborted before it started"), {
            errorCode: "TOOL_ABORTED",
          });
        }
        if (signal) {
          signal.addEventListener("abort", abort, { once: true });
        }
        this.activeToolAborts.add(abort);

        let result: {
          ok: boolean;
          content: unknown;
          isError?: boolean;
          errorCode?: string;
          denied?: boolean;
        } | undefined;
        let executionError: unknown;
        let executionFailed = false;
        try {
          const execution = this.host.call<{
              ok: boolean;
              content: unknown;
              isError?: boolean;
              errorCode?: string;
              denied?: boolean;
            }>("tools.execute", {
              sessionId: this.sessionId,
              turnId: this.turnId,
              toolCallId,
              toolName,
              args: params,
              ...(this.batchPlanner.ticket(toolCallId) ? { fileBatchTicket: this.batchPlanner.ticket(toolCallId) } : {}),
              mode: this.mode,
              ...(isBash
                ? {
                    expectedCommandShellId: this.commandShell.id,
                    expectedCommandShellDialect: this.commandShell.dialect,
                    timeoutMs,
                    ...(isRecord(params) && params.runInBackground === true
                      ? { runInBackground: true }
                      : {}),
                  }
                : {}),
              ...(toolName === "Browser"
                ? this.browserPermissionParams(params)
                : {}),
              ...(toolName.startsWith("plugin_")
                ? (() => {
                    const def = this.pluginTools.find(
                      (tool) => tool.name === toolName,
                    );
                    return {
                      declaredRisk: def?.risk,
                      // Plan-safe action list lets host-core admit the
                      // plugin tool in Plan/Goal modes (ADR 0211).
                      ...(Array.isArray(def?.planSafeActions) &&
                      def!.planSafeActions.length > 0
                        ? { planSafeActions: [...def!.planSafeActions] }
                        : {}),
                    };
                  })()
                : {}),
              // A delegate's tool call carries its definition's permission
              // scope (ADR 0089); the host resolves the call under that scope
              // instead of the session mode. Parent calls never carry it.
              ...(this.delegatePermissionScopes.has(toolCallId)
                ? { permissionScope: this.delegatePermissionScopes.get(toolCallId) }
                : {}),
              // A Write/Edit delegate of an isolated session runs in its own
              // worktree; host-core resolves the key against its registry.
              ...(this.delegateWorktrees.has(toolCallId)
                ? { delegationId: this.delegateWorktrees.get(toolCallId) }
                : {}),
            });
          // #1767: read-only host work must not keep the user-facing turn open
          // indefinitely. Other tool classes deliberately wait for the Host
          // result so a write or extension action cannot outlive a reported
          // stop.
          const raced = await Promise.race([execution, aborted]);
          if (raced === abortedMarker) {
            stopped = true;
          } else {
            result = raced;
          }
        } catch (error) {
          executionFailed = true;
          executionError = error;
        } finally {
          this.delegatePermissionScopes.delete(toolCallId);
          cleanup(true);
          // cleanup is a no-op once the abort path has run, so the grace timer
          // it armed is released here instead.
          if (abortGraceTimer) clearTimeout(abortGraceTimer);
        }
        // A local read-only stop cannot depend on the same Host answering a
        // second RPC. Its abort request already observes late rejections.
        // Other tools retain Host settlement ownership for their side effects.
        if (!canAbandonWait) {
          if (abortPromise) await abortPromise;
          if (abortError) throw abortError;
        }
        if (stopped) {
          throw Object.assign(
            new Error(`tool execution aborted while ${toolName} was running`),
            { errorCode: "TOOL_ABORTED" },
          );
        }
        if (executionFailed) throw executionError;
        if (!result) throw new Error("tool execution returned no result");
        const recordParams = isRecord(params) ? params : undefined;
        const failedToolExecution = !result.ok && result.denied !== true;
        const failedEditPath =
          toolName === "Edit" &&
          failedToolExecution &&
          typeof recordParams?.path === "string"
            ? recordParams.path
            : undefined;
        const failedPatchCommand =
          toolName === "Bash" &&
          failedToolExecution &&
          isPatchCommand(recordParams?.command);
        const mutationOwner = this.mutationOwners.get(toolCallId);
        const targetKey = failedEditPath
          ? mutationPath
          : failedPatchCommand
            ? BASH_PATCH_FAILURE_KEY
            : undefined;
        const failureKey = targetKey
          ? `${mutationOwner ?? "parent"}\0${targetKey}`
          : undefined;
        const mutationFailureKind = failedEditPath
          ? "edit"
          : failedPatchCommand
            ? "patch-command"
            : undefined;
        // A recoverable code is forgiven once per path, not once per call: a
        // stale tag followed by unseen lines is two different honest failures,
        // while the same code twice on the same path is a model that ignored
        // what the first error told it.
        const graceKey =
          failureKey !== undefined &&
          typeof result.errorCode === "string" &&
          RECOVERABLE_MUTATION_ERROR_CODES.has(result.errorCode)
            ? `${failureKey} ${result.errorCode}`
            : undefined;
        const grantedRecoveryGrace =
          graceKey !== undefined && !this.mutationRecoveryGraces.has(graceKey);
        if (graceKey !== undefined && grantedRecoveryGrace) {
          this.mutationRecoveryGraces.add(graceKey);
        }
        const mutationFailureAttempt =
          failureKey && !grantedRecoveryGrace
            ? (this.mutationFailureCounts.get(failureKey) ?? 0) + 1
            : undefined;
        const terminateAfterMutationFailure =
          mutationFailureAttempt !== undefined &&
          mutationFailureAttempt >= MAX_MUTATION_RECOVERY_FAILURES;
        if (failureKey && mutationFailureAttempt !== undefined) {
          this.mutationFailureCounts.set(failureKey, mutationFailureAttempt);
        }
        // The guard counts consecutive failures. A write that landed is
        // progress, so it clears that path's history instead of leaving one
        // stale strike to terminate the next unrelated failure.
        if (!failureKey && result.ok) {
          const succeededTarget =
            PATH_MUTATING_TOOLS.has(toolName) && typeof recordParams?.path === "string"
              ? mutationPath
              : toolName === "Bash" && isPatchCommand(recordParams?.command)
                ? BASH_PATCH_FAILURE_KEY
                : undefined;
          const succeededKey = succeededTarget
            ? `${mutationOwner ?? "parent"}\0${succeededTarget}`
            : undefined;
          if (succeededKey !== undefined) {
            this.mutationFailureCounts.delete(succeededKey);
            for (const key of this.mutationRecoveryGraces) {
              if (key.startsWith(`${succeededKey} `)) {
                this.mutationRecoveryGraces.delete(key);
              }
            }
          }
        }
        if (terminateAfterMutationFailure) {
          this.terminatingToolCalls.add(toolCallId);
          // The loop stops after this batch, so nothing downstream would
          // explain why. Hold the reason for agent_end to turn into a visible
          // row instead of a turn that just ends.
          if (!mutationOwner) {
            this.pendingMutationTermination = {
              kind: mutationFailureKind ?? "edit",
              target: failedEditPath ?? "the patch command",
              ...(typeof result.errorCode === "string"
                ? { lastErrorCode: result.errorCode }
                : {}),
            };
          } else {
            const kind = mutationFailureKind ?? "edit";
            this.delegateMutationTerminations.set(toolCallId, {
              code: "MUTATION_RETRY_BUDGET_EXHAUSTED",
              message: mutationTerminationMessage(
                kind,
                failedEditPath ?? "the patch command",
                result.errorCode,
              ),
            });
          }
        }
        const converted = hostToolResultContent(
          result.content,
          visionFromModelConfig(this.provider.modelConfig),
        );
        const { imageBlocks, details } = converted;
        let text = converted.text;
        if (!result.ok) this.failedHostToolCalls.add(toolCallId);
        // A visualization fragment gets one cheap static check in its Write
        // result, so a broken card is fixed in one Edit instead of left blank.
        if (
          toolName === "Write" &&
          result.ok &&
          typeof recordParams?.content === "string" &&
          isGenUiFragmentPath(recordParams.path, this.visualizationsDir)
        ) {
          const issues = checkGenUiFragment(recordParams.content);
          if (issues.length > 0) text += `\n${genUiFragmentCheckNote(issues)}`;
        }
        return {
          content: [{ type: "text", text }, ...imageBlocks],
          details,
          ...(terminateAfterMutationFailure ? { terminate: true } : {}),
          isError: result.isError === true || result.ok === false,
        };
      };
      return {
        name: toolName,
        label: toolName,
        description: describe(toolName),
        parameters: Type.Object(
          scheduledToolParameters[toolName] ?? parameters[toolName] ?? { command: Type.String() },
        ),
        // Normalizing here, above the write lock, means every consumer below
        // this line — the lock key, the host call, the transcript record — sees
        // canonical argument names only (D273).
        execute: async (toolCallId, rawParams, signal, onUpdate) => {
          const prepared = typeof rawParams === "object" && rawParams !== null
            && this.preparedPathToolArgs.has(rawParams);
          const params = prepared
            ? this.preparedPathToolArgs.get(rawParams as object)
            : normalizeToolParams(toolName, rawParams);
          if (prepared) this.preparedPathToolArgs.delete(rawParams as object);
          requireAliasedParams(toolName, params);
          if (READ_ONLY_CORE_TOOLS.has(toolName)) {
            await this.waitForBatchWritableDelegations(toolCallId, signal);
          }
          // Direct/internal invocations retain preflight. pi invocations have
          // already committed instructions in the ordered preparation phase.
          if (!prepared) await this.loadPathInstructions(toolName, params, this.instructionExecution.getStore());
          if (!this.batchPlanner.supported && PATH_MUTATING_TOOLS.has(toolName)) {
            return this.writeLocks.run(
              this.pathLockKey(toolCallId, params),
              () => run(toolCallId, params, signal, onUpdate),
            );
          }
          if (!this.batchPlanner.supported && toolName === "Read") {
            return this.writeLocks.read(
              this.pathLockKey(toolCallId, params),
              () => run(toolCallId, params, signal, onUpdate),
            );
          }
          return run(toolCallId, params, signal, onUpdate);
        },
      };
    };

    const askTool: AgentTool = {
      name: ASK_TOOL_NAME,
      label: "Ask questions",
      description: describe(ASK_TOOL_NAME),
      parameters: Type.Object({
        questions: Type.Array(
          Type.Object({
            question: Type.String({ maxLength: MAX_ASK_TOOL_QUESTION_CHARS }),
            options: Type.Array(
              Type.Union([
                Type.String(),
                Type.Object({
                  label: Type.String(),
                  description: Type.Optional(Type.String()),
                }),
              ]),
            ),
            multiSelect: Type.Optional(Type.Boolean()),
          }),
        ),
      }),
      executionMode: "sequential",
      execute: async (toolCallId, params, signal) => {
        const questions = this.normalizeAskQuestions(params);
        if (!questions) {
          return {
            content: [
              {
                type: "text",
                text: `${ASK_TOOL_NAME} requires 1–20 questions. Each question must contain 1–${MAX_ASK_TOOL_QUESTION_CHARS} characters and at least one option.`,
              },
            ],
            details: { errorCode: "ASKTOOL_INVALID_ARGUMENT" },
            isError: true,
          };
        }
        const request: AskToolRequest = {
          requestId: randomUUID(),
          sessionId: this.sessionId,
          toolCallId,
          questions,
        };
        const answers = await this.waitForAskTool(request, signal);
        const text = formatAskToolOutput(questions, answers);
        return {
          content: [{ type: "text", text }],
          details: { questions, answers },
        };
      },
    };

    // BrowserPreview is non-mutating (renders an existing workspace file in
    // the work panel browser), so it ships in every mode. PluginCheck only
    // reads a directory; PluginScaffold and PluginPack write and remain
    // Agent-only. Write/Edit keep guarded declarations in contract modes.
    const tools =
      this.mode === "agent"
        ? [
            "Read",
            "Bash",
            "Edit",
            "Write",
            "Glob",
            "Grep",
            "BrowserPreview",
            "Browser",
            "Computer",
            "PluginCheck",
            "TodoWrite",
          ]
        : ["Read", "Glob", "Grep", "BrowserPreview", "Browser", "Bash", "Write", "Edit"];
    if (this.mode === "agent") {
      tools.push("PluginScaffold", "PluginPack", "GenerateImages", ...Object.keys(scheduledToolParameters));
    }
    const builtins = tools.map(exec);
    for (const tool of builtins) this.builtinTools.add(tool);
    const jevTools: AgentTool[] =
      this.mode === "agent" && this.jevApiKey
        ? [createJevClassifierTool(this.jevApiKey)]
        : [];

    // Plugins contribute Agent tools by default. Plan/Goal modes only
    // expose plugins that declare plan-safe actions (ADR 0211); the
    // host still enforces the per-action restriction at execute time.
    const visiblePluginTools =
      this.mode === "agent"
        ? this.pluginTools
        : this.pluginTools.filter(
            (def) =>
              Array.isArray(def.planSafeActions) &&
              def.planSafeActions.length > 0,
          );
    const pluginTools: AgentTool[] = visiblePluginTools.map((def) => {
      // Plan/Goal modes annotate the description so the model knows which
      // actions it may actually call.
      const baseDescription =
        def.description || `${def.name} plugin tool`;
      const description =
        this.mode !== "agent" &&
        Array.isArray(def.planSafeActions) &&
        def.planSafeActions.length > 0
          ? `${baseDescription} (${this.mode} mode: only ${def.planSafeActions.join(", ")} actions)`
          : baseDescription;
      return {
        name: def.name,
        label: def.name,
        description,
        parameters: (def.parameters ??
          Type.Object({})) as AgentTool["parameters"],
        executionMode: "sequential" as const,
        execute: exec(def.name).execute,
      };
    });
    // Only offered when a plugin actually taught a skill; Electron main serves
    // it locally (host-core never sees the skill documents).
    const skillTools: AgentTool[] =
      this.mode === "agent" && this.pluginSkills.length
      ? [
          {
            name: SKILL_TOOL_NAME,
            label: "Skill",
            description:
              "Load the full instructions of one skill listed in the Skills section of your system prompt. Pass its exact id (for example \"demo.hello/release-notes\"). Returns the skill document; follow it for the current task.",
            parameters: Type.Object({
              id: Type.String({
                description: "Skill id exactly as listed in the Skills section.",
              }),
            }),
            execute: exec(SKILL_TOOL_NAME).execute,
          },
        ]
      : [];
    const modeTools =
      this.mode === "agent"
        ? [this.buildEnterModeTool("plan"), this.buildEnterModeTool("goal")]
        : [this.buildSubmitTool(this.mode)];
    // Keep configured delegation declarations stable across mode changes.
    // Contract modes reject execution before handlers can spawn/control a
    // delegate; publishing a schema never grants delegation permission.
    const subagentTools = this.buildSubagentTools();
    for (const tool of subagentTools) this.builtinTools.add(tool);
    const contextTools = this.compactionEnabled
      ? [this.buildContextCompactionTool()]
      : [];
    // Trusted extension tools are non-core: the per-mode allowlist and
    // ToolSearch deferral treat them like plugin tools (spec 16 §7).
    const extensionTools = this.extensionRunner?.getAgentTools() ?? [];
    return [
      ...builtins,
      ...jevTools,
      askTool,
      ...pluginTools,
      ...skillTools,
      ...modeTools,
      // Planning proposes and runs the debate, so it sits with the mode tools
      // rather than with the delegation tools it feeds. Like `Skill`, it only
      // exists when this session has roles a debate could run.
      ...(this.subagentDefinitionsForOwner(null).length > 0 ? [this.buildPlanDebateTool()] : []),
      ...subagentTools,
      ...contextTools,
      ...extensionTools,
    ];
  }

  /**
   * Build the complete registry before selecting fixed or on-demand
   * declarations. Execution activation and Host permissions remain separate
   * from the provider-visible schemas.
   */
  private rebuildToolCatalog(): void {
    const catalog = new Map<string, AgentTool>();
    for (const tool of this.buildToolDefinitions()) {
      if (!this.isToolAllowedInMode(tool.name) && !retainModeToolDeclaration(tool.name)) continue;
      // Team mode routes every delegation through the roster (ADR 0339).
      if (this.team?.enabled === true && isNonRegistryAgentSpawner(tool.name)) continue;
      // The execution mode is decided here, in one place, so no tool can grow
      // an accidental parallel batch: unknown tools remain sequential.
      // pi runs a whole batch sequentially when it holds one sequential tool;
      // the batch-level policy also keeps Task mixed with any file tool
      // (Read/Glob/Grep/Write/Edit) sequential; only reads ordered after a
      // writable Task wait for that delegate to settle. A batch with two or
      // more TodoWrite calls runs sequentially too, so the last write commits
      // last (ADR 0355).
      // The provider-facing schema is settled here too, at the single origin of
      // every tool, so the session agent and a delegated `Task` run send the
      // same declaration (#864).
      const builtin = this.builtinTools.has(tool);
      const guarded = withModeExecutionGuard(
        withExplicitRequired({
          ...tool,
          executionMode: builtin ? toolExecutionMode(tool.name, this.batchPlanner.supported) : "sequential",
        }),
        () => this.isToolAllowedInMode(tool.name) ? undefined : modeToolDenial(tool.name, this.mode),
      );
      // Batch ordering wraps the mode guard: a call the guard rejects must
      // still release the calls ordered behind it in its batch.
      const catalogTool = withDynamicBatchExecutionMode(
        builtin && TOOL_EXECUTION_SPECS[tool.name]?.file ? withBatchTurn(guarded, this.batchPlanner) : guarded,
        () => this.agent?.state.messages.at(-1),
      );
      if (builtin) this.builtinTools.add(catalogTool);
      catalog.set(tool.name, catalogTool);
    }
    this.toolCatalog = catalog;
    this.deferredToolNames = new Set(
      [...this.toolCatalog.keys()].filter(
        (name) => !this.isCoreTool(name) && name !== TOOL_SEARCH_NAME,
      ),
    );
    for (const name of this.activeDeferredToolNames) {
      if (!this.deferredToolNames.has(name)) {
        this.activeDeferredToolNames.delete(name);
      }
    }
    if (this.deferredToolNames.size > 0) {
      this.toolCatalog.set(
        TOOL_SEARCH_NAME,
        withExplicitRequired({
          ...this.buildToolSearchTool(),
          executionMode: "sequential",
        }),
      );
    }
    if (this.model) this.refreshToolDeclarationPolicy();
  }

  private refreshToolDeclarationPolicy(): void {
    const previous = this.declarationPolicy;
    const policy = toolDeclarationPolicy(this.model, [...this.toolCatalog.values()], this.deferredToolNames, this.composeSystemPrompt(), this.provider.id);
    if (previous && previous.key !== policy.key && this.trackToolActivation) {
      this.activeDeferredToolNames.clear();
      this.activationHydrated = true;
    }
    this.declarationPolicy = policy;
    this.trackToolActivation ||= Boolean(policy.tools || policy.fallback);
    if (policy.fallback && (previous?.key !== policy.key || previous.fallback !== policy.fallback)) {
      process.stderr.write(`[agent-runtime] fixed tool declarations unavailable (${policy.fallback}); using on-demand declarations; ToolSearch cache stability is not guaranteed.\n`);
    }
  }

  private declaredTools(): AgentTool[] {
    return this.declarationPolicy?.tools ?? this.activeTools();
  }

  /**
   * Contract-mode admission for the builtin Browser tool (ADR 0353 section
   * 9.2). Host-core admits `Browser` in Plan/Goal only when the runtime
   * forwards the read-only action it is about to run, so this decision has to
   * stay per call rather than per tool. The declaration also raises the
   * permission card for the two actions that execute page-supplied script.
   */
  private browserPermissionParams(params: unknown): {
    planSafeActions?: string[];
    declaredRisk?: "high";
  } {
    const action =
      isRecord(params) && typeof params.action === "string" ? params.action : "";
    const planSafe = BROWSER_PLAN_SAFE_ACTIONS.some((name) => name === action);
    // `manual` asks for every action that can change the page, whichever
    // permission mode is in force; host-core keeps the card unless the session
    // already granted this tool.
    const requiresConfirmation =
      this.browserApproval === "manual" && browserActionClass(action) !== "low";
    const declaredRisk =
      action === "evaluate" || action === "cdp" ? "high" : undefined;
    return {
      ...(planSafe ? { planSafeActions: [action] } : {}),
      ...(declaredRisk ? { declaredRisk } : {}),
      ...(requiresConfirmation ? { requiresConfirmation: true } : {}),
    };
  }

  private isPlanSafePluginTool(name: string): boolean {
    return this.pluginTools.some(
      (def) =>
        def.name === name &&
        Array.isArray(def.planSafeActions) &&
        def.planSafeActions.length > 0,
    );
  }

  private isToolAllowedInMode(name: string): boolean {
    const kind = proposalKindForMode(this.mode);
    if (!kind) return true;
    // Contract modes are read-only: inspection tools, plan-safe plugin
    // actions (ADR 0211), and the one submit tool that belongs to this kind.
    // `PlanDebate` is deliberately absent for the same reason `Task` is: a
    // debate spends delegates, and a role may be allowed to write, so it is not
    // a read-only tool however read-only its own parameters look.
    if (this.isPlanSafePluginTool(name)) return true;
    return new Set([
      "Read",
      "Glob",
      "Grep",
      "BrowserPreview",
      "Browser",
      "Bash",
      ASK_TOOL_NAME,
      CONTEXT_COMPACTION_TOOL_NAME,
      SUBMIT_TOOL_NAMES[kind],
    ]).has(name);
  }

  private isCoreTool(name: string): boolean {
    return (
      name === CONTEXT_COMPACTION_TOOL_NAME ||
      retainModeToolDeclaration(name) ||
      MODE_TRANSITION_TOOL_NAMES.has(name) ||
      // The whole delegation lifecycle stays in the core set rather than the
      // on-demand catalog: a capability the model has to go looking for is one
      // it will not use, and delegation is worth the extra schemas per request.
      name === SUBAGENT_TOOL_NAME ||
      name === SUBAGENT_WAIT_TOOL_NAME ||
      name === SUBAGENT_LIST_TOOL_NAME ||
      name === SUBAGENT_STOP_TOOL_NAME ||
      (this.mode === "agent"
        ? AGENT_CORE_TOOL_NAMES.has(name)
        : proposalKindForMode(this.mode)
          ? new Set([
              "Read",
              "Glob",
              "Grep",
              "Bash",
              "BrowserPreview",
              ASK_TOOL_NAME,
            ]).has(name) || this.isPlanSafePluginTool(name)
          : CHAT_CORE_TOOL_NAMES.has(name))
    );
  }

  private activeTools(): AgentTool[] {
    return [...this.toolCatalog.entries()]
      .filter(
        ([name]) =>
          this.isCoreTool(name) ||
          name === TOOL_SEARCH_NAME ||
          this.activeDeferredToolNames.has(name),
      )
      .map(([, tool]) => tool);
  }

  private optionalToolsPrompt(): string {
    const entries: ToolCatalogEntry[] = [...this.deferredToolNames]
      .map((name) => this.toolCatalog.get(name))
      .filter((tool): tool is AgentTool => tool !== undefined)
      .map((tool) => ({
        name: tool.name,
        description: this.toolCatalogDescription(tool),
      }));
    if (entries.length === 0) return "";

    const visibleEntries = entries.slice(0, MAX_ON_DEMAND_TOOL_PROMPT_ENTRIES);
    const lines = visibleEntries.map(
      (entry) => `- ${entry.name}: ${this.compactToolDescription(entry.description)}`,
    );
    if (entries.length > visibleEntries.length) {
      lines.push(
        `- ... ${entries.length - visibleEntries.length} more; search by exact name or capability`,
      );
    }
    return [
      "# On-demand tools",
      `The following capabilities are available on demand. Call ${TOOL_SEARCH_NAME} with an exact tool name or a short capability description before using an on-demand tool that has not been activated. A visible schema is not activation; the tool_activation section, when present, records active names.`,
      ...lines,
    ].join("\n");
  }

  private compactToolDescription(description: string): string {
    const compact = description.replace(/\s+/g, " ").trim();
    return compact.length <= 120 ? compact : `${compact.slice(0, 117)}...`;
  }

  private toolCatalogDescription(tool: AgentTool): string {
    switch (tool.name) {
      case "BrowserPreview":
        return "Preview an HTML file in the built-in browser panel.";
      case "PluginCheck":
        return "Validate a PI-Harbor Desktop plugin directory.";
      case "PluginScaffold":
        return "Create a PI-Harbor Desktop plugin from a template.";
      case "PluginPack":
        return "Validate and package a PI-Harbor Desktop plugin.";
      default:
        return this.compactToolDescription(tool.description);
    }
  }

  private buildToolSearchTool(): AgentTool {
    return {
      name: TOOL_SEARCH_NAME,
      label: "Tool Search",
      description:
        "Find and activate an on-demand tool by exact name or capability. Use this before calling an inactive tool listed under On-demand tools, even when its schema is already visible. Activation does not bypass approval or mode restrictions.",
      parameters: Type.Object({
        query: Type.String({
          description:
            "Exact tool name or a short capability description, for example `BrowserPreview` or `validate plugin`.",
        }),
      }),
      execute: async (_toolCallId, params) => {
        const query =
          isRecord(params) && typeof params.query === "string"
            ? params.query.trim()
            : "";
        const matches = this.findDeferredTools(query);
        const activated = this.activateDeferredTools(matches);
        const available = [...this.deferredToolNames];
        const availablePreview = available.slice(0, MAX_TOOL_SEARCH_RESULT_NAMES);
        const remaining = available.length - availablePreview.length;
        const text =
          activated.length > 0
            ? `Activated on-demand tools: ${activated.join(", ")}. They are available on the next model turn.`
            : matches.length > 0
              ? `These tools are already active: ${matches.join(", ")}.`
              : `No matching on-demand tool. Available names: ${availablePreview.join(", ")}${remaining > 0 ? `, and ${remaining} more` : ""}.`;
        return {
          content: [{ type: "text", text }],
          details: {
            query,
            matches,
            activated,
            ...(activated.length > 0 ? { addedToolNames: activated } : {}),
          },
        };
      },
    };
  }

  private buildEnterModeTool(kind: ProposalKind): AgentTool {
    const name = ENTER_TOOL_NAMES[kind];
    const label = modeLabel(kind);
    return {
      name,
      label: `Enter ${label} Mode`,
      description:
        kind === "plan"
          ? "Switch this same agent into Plan mode after the host confirms the durable session transition. Use when the user wants to agree on the implementation steps before any change is made."
          : "Switch this same agent into Goal mode after the host confirms the durable session transition. Use when the user states an outcome and wants you to agree on the goal and its acceptance criteria, then reach it autonomously.",
      parameters: Type.Object({}),
      executionMode: "sequential",
      execute: async (toolCallId) => {
        await this.host.call("plans.enter", {
          sessionId: this.sessionId,
          turnId: this.turnId,
          toolCallId,
          kind,
        });
        // The host is authoritative. Rebuild the live prompt and tool set only
        // after plans.enter has committed the new mode.
        this.setMode(kind);
        return {
          content: [
            {
              type: "text",
              text:
                kind === "plan"
                  ? "Plan mode is active. Inspect the workspace, formulate the plan, then call SubmitPlan for approval."
                  : "Goal mode is active. Clarify the outcome and how it will be verified, then call SubmitGoal for approval.",
            },
          ],
          details: { mode: kind, kind, planningState: "planning" },
        };
      },
    };
  }

  /** Provider a delegate runs on: the definition's pin resolved by Electron
   * main, or the session's own provider when it pins nothing. */
  private subagentProvider(
    definition: SubagentDefinition,
  ): RuntimeProviderConfig | undefined {
    if (!definition.model) return this.provider;
    return this.subagentProviders[subagentModelKey(definition.model)];
  }

  /**
   * An explicit override that names the session's own provider/model is
   * semantically the same as omitting `Task.model`. Models sometimes echo the
   * current model id even when the delegation catalog is empty; accepting this
   * exact inheritance case avoids turning that harmless echo into a false
   * "model is not available" tool error while keeping other overrides gated.
   */
  private isSessionModelOverride(key: string): boolean {
    const slash = key.indexOf("/");
    if (slash < 1) return false;
    const requestedProvider = key
      .slice(0, slash)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "");
    const requestedModel = key.slice(slash + 1).trim().toLowerCase();
    if (!requestedProvider || requestedModel !== this.provider.modelId.toLowerCase()) {
      return false;
    }
    return [this.provider.id, this.provider.vendorKey, this.provider.name]
      .filter((value): value is string => Boolean(value))
      .some(
        (value) =>
          value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "") ===
          requestedProvider,
      );
  }

  /**
   * Repeating the target definition's own pin is omit, not an override. The
   * Task catalog prints that key, and models copy it back into `model`.
   */
  private isDefinitionPinOverride(
    definition: SubagentDefinition,
    key: string,
  ): boolean {
    if (!definition.model) return false;
    if (key === subagentModelKey(definition.model)) return true;
    const slash = key.indexOf("/");
    if (slash < 1) return false;
    const requestedProvider = key
      .slice(0, slash)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "");
    const requestedModel = key.slice(slash + 1).trim().toLowerCase();
    const pinProvider = definition.model.providerId
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "");
    return (
      Boolean(requestedProvider) &&
      requestedProvider === pinProvider &&
      requestedModel === definition.model.modelId.toLowerCase()
    );
  }

  /**
   * On-demand model resolution for Task-time model overrides. Asks Electron
   * main to authorize and resolve a `providerId/modelId` key outside the
   * opted-in launch catalog. Grants live in a separate cache so they cannot
   * rewrite definition pins or change launch-time reuse matching. Each new
   * parent turn replaces the cache so revoked grants must be authorized again.
   */
  private async resolveSubagentModel(
    key: string,
  ): Promise<RuntimeProviderConfig | undefined> {
    const grants = this.subagentOverrideProviders;
    const cached = grants[key];
    if (cached) return cached;
    try {
      const result = await (this.host as any).call(
        "provider.resolveSubagentModel",
        { key },
      );
      // A late response cannot authorize work in a newer turn or after disposal.
      if (this.disposed || grants !== this.subagentOverrideProviders) return undefined;
      if (result && typeof result === "object" && "modelId" in result) {
        const provider = result as RuntimeProviderConfig;
        const pinned = this.subagentProviders[key];
        if (pinned && pinned.id !== provider.id) {
          // Another account's opt-in must use its exact provider-id key.
          return undefined;
        }
        // Vendor-account (OAuth) providers need a resolveAuth callback so
        // pi-ai can obtain short-lived credentials per request. The JSON-RPC
        // result does not carry the callback, so we attach one that calls
        // back to Electron main — the same pattern sidecar.ts uses at launch.
        if (provider.authKind === OAUTH_AUTH_KIND) {
          provider.resolveAuth = () =>
            (this.host as any).call("provider.resolveAuth", {
              sessionId: this.sessionId,
              providerId: provider.id,
            });
        }
        grants[key] = provider;
        return provider;
      }
    } catch {
      // Host does not support on-demand resolution or the key is invalid.
    }
    return undefined;
  }

  /**
   * Keys explicitly enabled for Task.model at launch or authorized by main
   * on demand. A binding resolved only for a definition pin is not an opt-in.
   */
  private availableSubagentModelKeys(): string[] {
    const keys = new Set<string>();
    for (const key of this.subagentModelKeys) {
      if (this.subagentProviders[key] || this.subagentOverrideProviders[key]) {
        keys.add(key);
      }
    }
    for (const key of Object.keys(this.subagentOverrideProviders)) keys.add(key);
    return [...keys];
  }

  /**
   * Build a markdown summary of models available for delegation, so the parent
   * agent can make informed model choices for Task.model overrides.
   */
  private subagentModelSummary(): string | undefined {
    const keys = this.availableSubagentModelKeys();
    if (keys.length === 0) {
      return [
        "No delegation model overrides are configured.",
        DELEGATION_DEFAULT_MODEL_GUIDANCE,
        DELEGATION_MODEL_OPT_IN_GUIDANCE,
      ].join(" ");
    }
    const lines: string[] = [
      "Available models for delegation (pass as `model` parameter on Task):\n",
    ];
    for (const key of keys) {
      const provider =
        this.subagentProviders[key] ?? this.subagentOverrideProviders[key];
      if (!provider) continue;
      const reasoning = provider.supportsReasoning ? "reasoning" : "standard";
      const levels = provider.supportedThinkingLevels?.length
        ? provider.supportedThinkingLevels.join("/")
        : "none";
      lines.push(
        `- \`${key}\` — ${provider.name}, ${reasoning}, thinking: ${levels}`,
      );
    }
    lines.push(
      "",
      "Pick cheaper/faster models for simple searches and read-only reviews. Reserve expensive reasoning models for complex multi-step analysis.",
    );
    return lines.join("\n");
  }

  /**
   * Session facts a delegate needs and cannot discover: the shell dialect, the
   * scratch directory, and the project's own instruction chain. The parent's
   * collaboration rules are deliberately left out — a delegate has no user to
   * talk to, and its report format is set by `composeSubagentSystemPrompt`.
   */
  private subagentGuidance(definition: SubagentDefinition, instructions: ProjectInstructions | null | undefined = this.projectInstructions): string[] {
    const tools = new Set(
      resolveSubagentToolNames(definition, [...this.toolCatalog.keys()]),
    );
    const blocks: string[] = [];
    if (tools.has("Read") || tools.has("Grep") || tools.has("Glob")) {
      blocks.push(
        "Searching and reading: prefer Read, Grep, and Glob over shell text utilities. Read accepts only an existing regular text file, never a directory. If a file name is uncertain or a directory must be listed, use Glob when it is available; otherwise use a bounded available search or listing tool instead of guessing a file name or reading the directory. Scope every call — Grep takes a file-or-directory `path` plus `include`, `outputMode`, and `headLimit`; Glob takes a directory `path` and `limit`; Read takes `offset` and `limit` and always reports `totalLines`; use Grep to locate content in large files before reading a targeted range. Use `outputMode: \"filesWithMatches\"` or `\"count\"` when contents are not needed. Grep uses the system's `rg` when installed and an in-process searcher otherwise — call Grep rather than shelling out to `rg`. Your context is finite too: an unscoped search over the whole workspace costs the tokens you need to finish.",
      );
    }
    if (tools.has("Edit") || tools.has("Write")) {
      blocks.push(
        "Editing: use Edit for one small unique replacement and Write for a coherent whole-file rewrite. Treat a failed edit as stale content — Read the file once, regenerate the change, and if it fails again report the exact mismatch instead of looping. Never write a file the task did not ask you to change; another agent may be working in the same tree.",
      );
    }
    if (tools.has("Bash")) {
      blocks.push(commandShellGuidance(this.commandShell, this.scratchDir));
    }
    if (this.scratchDir && (tools.has("Bash") || tools.has("Write"))) {
      blocks.push(
        `Write temporary and intermediate files into the session scratch directory \`${formatScratchDirForShell(this.commandShell, this.scratchDir)}\` (in Bash: ${shellScratchVariable(this.commandShell)}) using absolute paths, never into the workspace.`,
      );
    }
    if (tools.has(SKILL_TOOL_NAME)) {
      const skillsPrompt = pluginSkillsPrompt(this.pluginSkills);
      if (skillsPrompt) blocks.push(skillsPrompt);
    }
    const projectPrompt = projectInstructionsPrompt(instructions ?? undefined);
    if (projectPrompt) blocks.push(projectPrompt);
    return blocks;
  }

  /**
   * A `Task` call that never reached a delegate. pi ignores an `isError` field
   * on a tool result — only a thrown error or `afterToolCall` marks one — so
   * the failure is registered the same way host tool failures are, and throwing
   * is avoided to keep the explanation in the result the model reads.
   */
  private subagentToolError(
    toolCallId: string,
    text: string,
  ): AgentToolResult<unknown> {
    this.failedHostToolCalls.add(toolCallId);
    return {
      content: [{ type: "text", text }],
      details: { error: text },
    };
  }

  /** Every delegation still working; a resume of one is a queueing attempt. */
  private runningDelegationIds(
    ownerDelegationId?: string | null,
  ): Set<string> {
    return new Set(
      this.delegations
        .running()
        .filter(
          (record) =>
            ownerDelegationId === undefined ||
            record.ownerDelegationId === ownerDelegationId,
        )
        .map((record) => record.delegationId),
    );
  }

  /**
   * Resolve a `Task.resume` id to its chain, or fail with a message that tells
   * the model how to proceed (ADR 0276). The parent only ever sees
   * `delegationId`; the chain identity behind it stays internal.
   */
  private resolveResumeChain(
    resume: string,
    agentName: string,
  ):
    | { ok: true; chain: DelegationChain }
    | { ok: false; message: string } {
    const lookup = this.delegationChains.resolveResume({
      resume,
      agentName,
      runningDelegationIds: this.runningDelegationIds(),
    });
    if (lookup.ok) return lookup;
    const error = lookup.error;
    switch (error.kind) {
      case "unknown":
        return { ok: false, message: this.unknownResumeMessage(resume) };
      case "running":
        return {
          ok: false,
          message: `Delegation ${error.delegationId} is still running. Call TaskWait to converge with it first, or start a new delegation. Resuming a running delegation is not queued.`,
        };
      case "not-resumable":
        return {
          ok: false,
          message:
            error.status === "interrupted"
              ? `Delegation ${resume} was interrupted — the app closed while it worked — so there is nothing to continue. Start a new delegation instead.`
              : `Delegation ${resume} ended as "${error.status}" and cannot be resumed. Only completed or failed delegations continue; start a new delegation instead.`,
        };
      case "agent-mismatch":
        return {
          ok: false,
          message: `Delegation ${resume} belongs to the ${error.expected} subagent, not ${error.actual}. Resume it with the matching agent name, or start a new delegation.`,
        };
      case "over-budget":
        return {
          ok: false,
          message: `Delegation ${resume} has read too much to resume cheaply. Start a new delegation and point it at the specific files it should re-read.`,
        };
    }
  }

  private unknownResumeMessage(resume: string): string {
    return this.delegationChains.unknownResumeError(
      resume,
      this.delegationChains.resumableList({
        runningDelegationIds: this.runningDelegationIds(),
      }),
    );
  }

  /**
   * A chain resolved but has nothing to replay. The caller drops it first, so
   * the id can never be advertised as reusable in its own error (ADR 0279 §4).
   */
  private noHistoryResumeMessage(resume: string): string {
    return this.delegationChains.noHistoryResumeError(
      resume,
      this.delegationChains.resumableList({
        runningDelegationIds: this.runningDelegationIds(),
      }),
    );
  }

  /**
   * The binding a resumed run keeps (ADR 0279 §4). A live chain records the
   * `providerId/modelId` key it resolved, which is preferred here; a chain
   * rebuilt from the transcript only knows the model id. Both paths are limited
   * to this definition's pins, session inheritance, and current override grants.
   */
  private async resumedChainProvider(
    chain: DelegationChain,
    definition: SubagentDefinition,
  ): Promise<RuntimeProviderConfig | undefined> {
    const modelId = chain.latestModelId?.trim().toLowerCase();
    if (!modelId) return undefined;
    const keys = new Set(this.availableSubagentModelKeys());
    if (definition.model) keys.add(subagentModelKey(definition.model));
    for (const pin of definition.fallbackModels ?? []) keys.add(subagentModelKey(pin));
    const binding = (key: string) => keys.has(key)
      ? this.subagentProviders[key] ?? this.subagentOverrideProviders[key]
      : undefined;
    const matches = (candidate: RuntimeProviderConfig | undefined) =>
      candidate?.modelId.trim().toLowerCase() === modelId;
    if (chain.latestModelKey) {
      const keyed = binding(chain.latestModelKey) ??
        await this.resolveSubagentModel(chain.latestModelKey);
      // A known binding must not silently become a different account with the
      // same model id after its grant disappears.
      return matches(keyed) ? keyed : undefined;
    }
    return [
      this.subagentProvider(definition),
      this.provider,
      ...[...keys].map(binding),
    ].find(matches);
  }

  /** The delegation-model key a resolved binding is registered under, if any. */
  private delegationModelKeyFor(
    provider: RuntimeProviderConfig,
  ): string | undefined {
    for (const [key, candidate] of Object.entries(this.subagentProviders)) {
      if (candidate === provider) return key;
    }
    for (const [key, candidate] of Object.entries(
      this.subagentOverrideProviders,
    )) {
      if (candidate === provider) return key;
    }
    return undefined;
  }

  /**
   * Rebuild the delegate's prior conversation from its transcript rows. The
   * rows carry `parentToolCallId` for exactly the chain's `Task` calls, so the
   * replay never picks up the parent's own rows or a sibling delegate's.
   */
  private seedResumedDelegate(
    chain: DelegationChain,
    provider: RuntimeProviderConfig,
  ): AgentMessage[] | undefined {
    const originalTask =
      chain.originalTask ??
      originalTaskFromTranscript(this.transcriptHistory, chain);
    if (!originalTask) return undefined;
    const rows = selectChainRows(this.transcriptHistory, chain);
    if (rows.length === 0) return undefined;
    // The seed is truncated against the delegate's own budget (ADR 0299 §7),
    // derived from the same model the resumed run will use, so the first
    // request fits the window instead of overflowing on arrival.
    const model = buildProviderModel(provider);
    return seedDelegateMessages({
      originalTask,
      rows,
      provider,
      model,
      budget: contextBudgetLimitsFor(model),
    });
  }

  private subagentDefinitionsForOwner(
    ownerDelegationId: string | null,
  ): SubagentDefinition[] {
    if (ownerDelegationId === null) return this.subagents;
    const owner = this.delegations.get(ownerDelegationId);
    return owner
      ? nestedCatalogFor(
          owner.definition,
          owner.resolvedToolNames,
          this.subagents,
        )
      : [];
  }

  /** Build one complete Task family, or none when an owner has no candidates. */
  private buildSubagentTools(
    ownerDelegationId: string | null = null,
  ): AgentTool[] {
    if (this.subagentDefinitionsForOwner(ownerDelegationId).length === 0) {
      return [];
    }
    return [
      this.buildSubagentTool(ownerDelegationId),
      this.buildSubagentWaitTool(ownerDelegationId),
      this.buildSubagentListTool(ownerDelegationId),
      this.buildSubagentStopTool(ownerDelegationId),
    ];
  }

  /**
   * `PlanDebate`: one validated roster proposes a whole plan debate.
   *
   * A debate spends one delegate per role, then one per role again for the
   * objections, then one integrator, so the roster is checked against the
   * catalog this session can really launch before anything starts. A valid
   * roster creates the round in `proposing` and returns; only the user's
   * start (`startPlanDebate`) opens it, and every later phase is chained from
   * `advancePlanDebateRuns` when the delegates settle, so a debate is a driver
   * with many delegates rather than a second delegation executor.
   *
   * Opening a round is the user's gesture, so the tool also requires
   * `intent: "start"` — a discriminator only the renderer's own debate request
   * carries. Without it the call is answered with the round that already
   * exists and creates nothing at all: a model that decides on its own turn to
   * "continue the debate" cannot manufacture the empty next round that used to
   * hide the round the delegates belonged to.
   */
  private buildPlanDebateTool(ownerDelegationId: string | null = null): AgentTool {
    const definitions = this.subagentDefinitionsForOwner(ownerDelegationId);
    const catalog = definitions.map((definition) => definition.name).join(", ");
    return {
      name: PLAN_DEBATE_TOOL_NAME,
      label: "PlanDebate",
      description: `${planDebateDescription}\n\nAvailable roles:\n${catalog}`,
      parameters: Type.Object(planDebateParameters),
      // Starting a round allocates delegates; it must never batch with work
      // that could change the tree before the debate has a roster.
      executionMode: "sequential",
      execute: async (_toolCallId, params) => {
        // A debate is a session-level pipeline: its delegates are started by
        // the runtime at L1, so a delegate may not open one from inside a run
        // whose own depth it could escape.
        if (ownerDelegationId !== null) {
          return {
            content: [
              {
                type: "text" as const,
                text: "PlanDebate is not available inside a delegated run: only the session agent can start a plan debate.",
              },
            ],
            details: { error: "PlanDebate is not available inside a delegated run" },
          };
        }
        // Second gate, before anything is created: a call the model made by
        // itself opens no round. It is answered with the round that already
        // exists, so the panel never groups a second, empty scaffold beside it.
        const request = planDebateRoundRequest(params);
        if (request.intent !== "start") {
          const current = this.newestPlanDebateRun();
          const guided = planDebateUserOnlyResult({
            round:
              current === undefined
                ? null
                : {
                    round: current.round,
                    requirement: current.requirement,
                    roles: current.roles,
                    stage: current.stage,
                  },
          });
          return {
            content: guided.content.map((part) => ({ type: "text" as const, text: part.text })),
            details: guided.details,
          };
        }
        const validation = validatePlanDebateRoles(params, definitions);
        if (!validation.ok) {
          const rejected = planDebateToolResult(validation);
          return {
            content: rejected.content.map((part) => ({ type: "text" as const, text: part.text })),
            details: rejected.details,
          };
        }
        const outcome = await this.startPlanDebateRound(validation, params);
        return {
          content: outcome.content.map((part) => ({ type: "text" as const, text: part.text })),
          details: outcome.details,
        };
      },
    };
  }

  /**
   * The newest round this session created, live or finished.
   *
   * A `PlanDebate` call the model made by itself is answered with this round:
   * naming the real round is what stops the model from numbering the next one,
   * and an answer carrying no round at all left the panel free to group the
   * call into an empty scaffold beside the round its delegates belonged to.
   */
  private newestPlanDebateRun(): PlanDebateRun | undefined {
    let newest: PlanDebateRun | undefined;
    for (const run of this.planDebateRuns.values()) {
      if (newest === undefined || run.round > newest.round) newest = run;
    }
    return newest;
  }

  /** Round numbers already on disk for this session, so reloads never reuse them. */
  private async planDebateRoundNumbersOnDisk(): Promise<number[]> {
    const path = this.remoteWorkspace ? undefined : this.projectPath;
    if (!path) return [];
    try {
      const root = planDebateSessionRootDirectory(path, this.sessionId);
      const entries = await readdir(root, { withFileTypes: true });
      const numbers: number[] = [];
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const match = entry.name.match(/^round-(\d+)$/);
        if (!match) continue;
        const round = parseInt(match[1], 10);
        if (Number.isInteger(round) && round >= 1) numbers.push(round);
      }
      return numbers;
    } catch {
      return [];
    }
  }

  /**
   * Pick the next round number. Always moves forward from live memory, ended
   * snapshots, deletion/cancellation barriers, and whatever is already on disk.
   */
  private async nextPlanDebateRound(requestedRound?: number): Promise<number> {
    const disk = await this.planDebateRoundNumbersOnDisk();
    let max = this.planDebateRound;
    for (const round of [
      ...this.planDebateRuns.keys(),
      ...this.endedPlanDebateRounds.keys(),
      ...this.deletedPlanDebateRounds.keys(),
      ...this.cancelledPlanDebateRounds.keys(),
      ...disk,
    ]) {
      max = Math.max(max, round);
    }
    const round = Math.max(requestedRound ?? 0, max + 1);
    this.planDebateRound = Math.max(this.planDebateRound, round);
    return round;
  }

  /**
   * Propose one debate round: create the driver in `proposing` and return.
   *
   * Only a call carrying the renderer's `intent: "start"` reaches this far. A
   * round a live debate already occupies is then refused as text the model can
   * act on (the user re-debates once the running round settles) rather than as a
   * second pipeline racing the first: this refusal is the second line of
   * defence behind the intent gate. A proposed round that nothing has started
   * yet also occupies the session: its own start comes from the user, never from
   * a second tool call.
   */
  private async startPlanDebateRound(
    validation: Extract<PlanDebateValidation, { ok: true }>,
    params: unknown,
  ): Promise<{
    content: { type: "text"; text: string }[];
    details: Record<string, unknown>;
  }> {
    const request = planDebateRoundRequest(params);
    // A stopped turn can leave a round in the map with no delegate still
    // running: the stop only aborted the parent turn, so `abandonPlanDebates`
    // never ran. Those leftovers are not a live debate — clear them before
    // deciding whether a new round may start, or the user can never re-debate.
    for (const run of [...this.planDebateRuns.values()]) {
      if (
        run.stage !== "proposing" &&
        run.stage !== "done" &&
        run.stage !== "failed" &&
        !this.planDebateRoundHasRunningDelegate(run.round)
      ) {
        this.planDebateRuns.delete(run.round);
      }
    }
    const live = [...this.planDebateRuns.values()].filter(
      (run) => run.stage !== "done" && run.stage !== "failed",
    );
    if (live.length > 0) {
      const running = live.map((run) => `round ${run.round} (${run.stage})`).join(", ");
      // The refusal answers with the round that already exists instead of the
      // proposal just dropped. The panel groups transcript rows by round, so a
      // refusal carrying the live round keeps every drawing of the debate —
      // the dock, the timeline and the composer's button — pointing at the
      // round its delegates belong to, and the model has the live round's
      // number instead of an invitation to number the next one.
      const current = live[live.length - 1];
      return planDebateLiveRoundResult({
        round: current.round,
        requirement: current.requirement,
        roles: current.roles,
        stage: current.stage,
        summary: running,
      });
    }
    // The model may number the round itself (a re-debate after a reload), but a
    // number it re-uses or skips backwards would rewrite history, so the driver
    // only ever moves forward. Disk is scanned so a reload does not reuse a
    // round number already written by a previous runtime.
    const round = await this.nextPlanDebateRound(request.round ?? 0);
    const integrator = planDebateResolveIntegrator(request.integrator ?? "", validation.roles);
    // An explicit integratorSeat parameter takes precedence over '#N' parsing
    // so the renderer's exact seat choice survives proposal/start/retry.
    const integratorSeat = request.integratorSeat ?? integrator.seat;
    const run = createPlanDebateRun({
      round,
      requirement: request.requirement,
      objection: request.objection,
      roles: validation.roles,
      integratorRole: integrator.role,
      integratorSeat,
    });
    this.planDebateRuns.set(round, run);
    // The round only exists so far: the user's start in the panel opens it.
    return planDebateProposedResult({
      roles: validation.roles,
      ...(validation.rationale ? { rationale: validation.rationale } : {}),
      round,
      requirement: request.requirement,
      integratorRole: run.integratorRole,
    });
  }

  /**
   * Start a round the user confirmed in the panel.
   *
   * This is the user gesture that opens the pipeline — never the tool call.
   * The flip is `startPlanDebate` (proposing → draft), and the dispatch runs
   * through the same serialized queue every settlement uses, so two driver
   * passes can never issue a seat for the same round at once. Starting a
   * round that is not waiting for its start is a no-op: the result says so
   * (`started: false`) instead of erroring, so a double click cannot fail.
   */
  async startPlanDebate(round: number): Promise<{
    ok: boolean;
    started: boolean;
    round: number;
    delegationIds: string[];
    errorCode?: string;
    message?: string;
  }> {
    const run = this.planDebateRuns.get(round);
    if (!run) {
      return {
        ok: false,
        started: false,
        round,
        delegationIds: [],
        errorCode: "PLAN_DEBATE_NOT_FOUND",
        message: `No plan debate round ${round} is waiting for a start in this session.`,
      };
    }
    const opened = startPlanDebate(run);
    if (opened === run) {
      return { ok: true, started: false, round, delegationIds: this.planDebateDelegationIds(round) };
    }
    // A runtime whose last turn was stopped, aborted or fatally failed refuses
    // to dispatch. Refusing here — with the round still in `proposing` — is
    // what keeps the panel's start control alive for a retry instead of
    // flipping a round that then starts nothing.
    if (this.disposed || this.runCancelled || this.turnHadError) {
      return {
        ok: false,
        started: false,
        round,
        delegationIds: [],
        errorCode: "PLAN_DEBATE_UNAVAILABLE",
        message:
          "This session is not accepting new work: its last turn was stopped or failed. Send a message, then start the debate again.",
      };
    }
    this.planDebateRuns.set(round, opened);
    // The roster is durable before the first seat is dispatched, so a reload
    // whose window lost the proposal row still names who debated and what each
    // seat was briefed with.
    this.persistPlanDebateRoster(opened);
    await this.queuePlanDebateAdvance();
    const delegationIds = this.planDebateDelegationIds(round);
    // No seat could be dispatched (every catalog entry was gone, the runtime
    // went away mid-start): put the round back where the user can retry it.
    // Restoring it goes through the live map too: a round abandoned mid-start
    // must stay abandoned rather than come back from this older copy.
    if (delegationIds.length === 0 && (this.planDebateRuns.get(round)?.stage ?? "draft") === "draft") {
      this.updatePlanDebateRun(round, () => run);
      return {
        ok: false,
        started: false,
        round,
        delegationIds: [],
        errorCode: "PLAN_DEBATE_UNAVAILABLE",
        message: "No debate delegate could be started. Check the roster's subagents, then try again.",
      };
    }
    return { ok: true, started: true, round, delegationIds };
  }

  async endPlanDebate(round: number): Promise<{
    ok: boolean;
    stopped: boolean;
    round: number;
    delegationIds: string[];
    errorCode?: string;
    message?: string;
  }> {
    const run = this.planDebateRuns.get(round);
    const delegationIds = this.planDebateDelegationIds(round);
    if (!run) {
      return {
        ok: false,
        stopped: false,
        round,
        delegationIds,
        errorCode: "PLAN_DEBATE_NOT_FOUND",
        message: `No plan debate round ${round} is running in this session.`,
      };
    }
    if (run.stage === "done" || run.stage === "failed") {
      return { ok: true, stopped: false, round, delegationIds };
    }
    const stoppedAt = Date.now();
    this.endedPlanDebateRounds.set(round, {
      requirement: run.requirement,
      stoppedAt,
      objection: run.objection,
      roles: [...run.roles],
      integratorRole: run.integratorRole,
      integratorSeat: run.integratorSeat,
      sourceRoundId: run.sourceRoundId,
    });
    // Close the driver before aborting: a synchronous settlement must not
    // advance the round or start another phase while End is awaiting disk.
    this.planDebateRuns.delete(round);
    for (const key of [...this.planDebateSeatDeadlines.keys()]) {
      if (key.startsWith(`${round}:`)) this.planDebateSeatDeadlines.delete(key);
    }
    if (this.planDebateSeatDeadlines.size === 0) this.stopPlanDebateWatchdog();
    this.stopPlanDebateDelegations(round);
    const writer = this.planDebateArtifactWriter();
    if (writer) await writer.recordStopped(round, stoppedAt);
    this.planDebateNotices.length = 0;
    this.refreshDelegationWait();
    return { ok: true, stopped: true, round, delegationIds };
}

  /**
   * Cancel a running debate round: stop every seat, wait for them to settle,
   * then drain the artifact writer so nothing can overwrite a later round.
   *
   * This is the real cancellation path; it does not merely hide the round from
   * the UI. Idempotent: cancelling an already-finished round returns
   * `cancelled: false` instead of an error.
   */
  async cancelPlanDebate(round: number): Promise<{
    ok: boolean;
    cancelled: boolean;
    round: number;
    stopTimedOut: boolean;
    errorCode?: string;
    message?: string;
  }> {
    const run = this.planDebateRuns.get(round);
    if (!run) {
      // A round that was already ended, deleted, or cancelled is not an error:
      // the caller wanted it stopped, and it is stopped.
      if (
        this.endedPlanDebateRounds.has(round) ||
        this.deletedPlanDebateRounds.has(round) ||
        this.cancelledPlanDebateRounds.has(round)
      ) {
        return { ok: true, cancelled: false, round, stopTimedOut: false };
      }
      return {
        ok: false,
        cancelled: false,
        round,
        stopTimedOut: false,
        errorCode: "PLAN_DEBATE_NOT_FOUND",
        message: `No plan debate round ${round} is running in this session.`,
      };
    }
    if (run.stage === "done" || run.stage === "failed") {
      return { ok: true, cancelled: false, round, stopTimedOut: false };
    }
    const ended = await this.endPlanDebate(round);
    if (!ended.ok) {
      return { ...ended, cancelled: false, stopTimedOut: false };
    }

    // Stamp the cancellation barrier immediately, before waiting for seats to
    // stop. Late settlements landing during the cooperative stop window are
    // dropped, and a reloaded runtime still sees cancelledAt on disk.
    this.cancelledPlanDebateRounds.add(round);
    const writer = this.planDebateArtifactWriter();
    writer?.markCancelled(round);
    if (writer) {
      await writer.recordCancelled(round);
    }

    // Match TaskStop's bounded cooperative cancellation: give every seat one
    // window to finish its async writes before the caller considers the round
    // fully cancelled.
    let stopTimedOut = false;
    let stopTimeout: ReturnType<typeof setTimeout> | undefined;
    const settling = (async () => {
      await this.queuePlanDebateAdvance();
      const targets = this.stopPlanDebateDelegations(round);
      await Promise.all(targets.map((record) => record.completion));
      await this.queuePlanDebateAdvance();
    })();
    try {
      await Promise.race([
        settling,
        new Promise<void>((resolve) => {
          stopTimeout = setTimeout(() => {
            stopTimedOut = true;
            resolve();
          }, DELEGATION_CANCELLATION_WAIT_MS);
        }),
      ]);
    } finally {
      if (stopTimeout !== undefined) clearTimeout(stopTimeout);
    }
    if (stopTimedOut) this.stopPlanDebateDelegations(round);

    // The cancellation barrier was stamped before the wait; drain any queued
    // writes that were already behind it so the caller knows they are settled.
    await writer?.drain(round);
    return { ok: true, cancelled: true, round, stopTimedOut };
  }

  /**
   * Retry or restart a settled round as a new round, preserving its
   * requirement, roster, integrator and constraints. The runtime creates the
   * next round and attempts to start it, so the caller never has to compose a
   * separate `planDebateStart` after a retry.
   *
   * Idempotent: if a retry for this source already exists, that round is
   * returned and, when it is still `proposing`, started. If it is already
   * drafting/running, the call returns without dispatching duplicate delegates.
   */
  async retryPlanDebate(sourceRound: number): Promise<{
    ok: boolean;
    round: number;
    sourceRoundId: number;
    proposed: boolean;
    started?: boolean;
    phase?: PlanDebatePhase | "proposing";
    errorCode?: string;
    message?: string;
    retryable?: boolean;
  }> {
    if (!Number.isInteger(sourceRound) || sourceRound < 1) {
      return {
        ok: false,
        round: 0,
        sourceRoundId: sourceRound,
        proposed: false,
        errorCode: "INVALID_ARGUMENT",
        message: "source round must be a positive integer",
      };
    }
    const previous = this.retryPlanDebateLocks.get(sourceRound) ?? Promise.resolve();
    const runLocked = async (): Promise<{
      ok: boolean;
      round: number;
      sourceRoundId: number;
      proposed: boolean;
      started?: boolean;
      phase?: PlanDebatePhase | "proposing";
      errorCode?: string;
      message?: string;
      retryable?: boolean;
    }> => {
      await previous.catch(() => undefined);
      return this.retryPlanDebateUnlocked(sourceRound);
    };
    const lock = runLocked();
    this.retryPlanDebateLocks.set(sourceRound, lock.catch(() => undefined));
    return lock;
  }

  private async retryPlanDebateUnlocked(sourceRound: number): Promise<{
    ok: boolean;
    round: number;
    sourceRoundId: number;
    proposed: boolean;
    started?: boolean;
    phase?: PlanDebatePhase | "proposing";
    errorCode?: string;
    message?: string;
    retryable?: boolean;
  }> {
    // In-memory idempotency: any retry round for this source.
    const existingRun = this.findPlanDebateRetryInMemory(sourceRound);
    if (existingRun) {
      if (existingRun.stage === "proposing") {
        return this.retryPlanDebateStart(existingRun.round, sourceRound, false);
      }
      // Already drafting/running/done/failed: return idempotent.
      const phase = this.planDebateRunPhase(existingRun);
      return {
        ok: true,
        round: existingRun.round,
        sourceRoundId: sourceRound,
        proposed: false,
        started: false,
        ...(phase ? { phase } : {}),
      };
    }

    // Disk idempotency: a retry for this source already exists on disk. The
    // scan and creation are serialized per session/source so concurrent callers
    // and a reloaded runtime cannot create duplicate retries. After a reload the
    // old delegates are gone, so the recovered round is started here.
    const projectPath = this.remoteWorkspace ? undefined : this.projectPath;
    if (projectPath) {
      return withPlanDebateRetryLock(projectPath, this.sessionId, sourceRound, async () => {
        const existingRound = await this.findPlanDebateRetryOnDisk(sourceRound);
        if (existingRound !== undefined) {
          return this.retryPlanDebateLoadAndStart(existingRound, sourceRound);
        }
        const created = await this.retryPlanDebateCreate(sourceRound);
        if (!created.ok) return created;
        return this.retryPlanDebateStart(created.round, sourceRound, true);
      });
    }

    const existingRound = await this.findPlanDebateRetryOnDisk(sourceRound);
    if (existingRound !== undefined) {
      return this.retryPlanDebateLoadAndStart(existingRound, sourceRound);
    }
    const created = await this.retryPlanDebateCreate(sourceRound);
    if (!created.ok) return created;
    return this.retryPlanDebateStart(created.round, sourceRound, true);
  }

  private async retryPlanDebateCreate(sourceRound: number): Promise<
    | { ok: true; round: number }
    | { ok: false; round: number; sourceRoundId: number; proposed: boolean; errorCode: string; message: string }
  > {
    const live = this.planDebateRuns.get(sourceRound);
    if (live && live.stage !== "done" && live.stage !== "failed") {
      return {
        ok: false,
        round: 0,
        sourceRoundId: sourceRound,
        proposed: false,
        errorCode: "PLAN_DEBATE_ACTIVE",
        message: `Round ${sourceRound} is still active; cancel or wait for it to finish before retrying.`,
      };
    }
    const source = live
      ? {
          requirement: live.requirement,
          objection: live.objection,
          roles: [...live.roles],
          integratorRole: live.integratorRole,
          integratorSeat: live.integratorSeat,
        }
      : this.endedPlanDebateRounds.get(sourceRound) ??
        (this.projectPath && !this.remoteWorkspace
          ? await recoverPlanDebateRound(this.projectPath, this.sessionId, sourceRound)
          : undefined);
    if (!source) {
      return {
        ok: false,
        round: 0,
        sourceRoundId: sourceRound,
        proposed: false,
        errorCode: "PLAN_DEBATE_NOT_FOUND",
        message: `No plan debate round ${sourceRound} is available to retry in this session.`,
      };
    }
    const round = await this.nextPlanDebateRound(sourceRound + 1);
    const run = createPlanDebateRun({
      round,
      requirement: source.requirement,
      objection: source.objection,
      roles: source.roles,
      integratorRole: source.integratorRole,
      integratorSeat: source.integratorSeat,
      sourceRoundId: sourceRound,
    });
    this.planDebateRuns.set(round, run);
    // Persist the proposed retry roster so a reload finds it before it starts.
    // Await inside the creation lock so a second retry (or a reloaded runtime)
    // cannot create a duplicate before the first roster reaches disk.
    await this.persistPlanDebateRoster(run);
    return { ok: true, round };
  }

  private findPlanDebateRetryInMemory(sourceRound: number): PlanDebateRun | undefined {
    for (const run of this.planDebateRuns.values()) {
      if (run.sourceRoundId === sourceRound) return run;
    }
    return undefined;
  }

  private planDebateRunPhase(run: PlanDebateRun | undefined): PlanDebatePhase | undefined {
    if (!run) return undefined;
    if (run.stage === "draft" || run.stage === "critique" || run.stage === "integrate") return run.stage;
    return undefined;
  }

  private async retryPlanDebateStart(
    round: number,
    sourceRound: number,
    newlyCreated: boolean,
  ): Promise<{
    ok: boolean;
    round: number;
    sourceRoundId: number;
    proposed: boolean;
    started?: boolean;
    phase?: PlanDebatePhase | "proposing";
    errorCode?: string;
    message?: string;
    retryable?: boolean;
  }> {
    const startResult = await this.startPlanDebate(round);
    if (!startResult.ok) {
      return {
        ok: false,
        round: 0,
        sourceRoundId: sourceRound,
        proposed: false,
        errorCode: startResult.errorCode,
        message: startResult.message,
        retryable: startResult.errorCode === "PLAN_DEBATE_UNAVAILABLE",
      };
    }
    const run = this.planDebateRuns.get(round);
    const phase = this.planDebateRunPhase(run);
    return {
      ok: true,
      round,
      sourceRoundId: sourceRound,
      proposed: newlyCreated,
      started: startResult.started,
      ...(phase ? { phase } : {}),
    };
  }

  private async retryPlanDebateLoadAndStart(
    round: number,
    sourceRound: number,
  ): Promise<{
    ok: boolean;
    round: number;
    sourceRoundId: number;
    proposed: boolean;
    started?: boolean;
    phase?: PlanDebatePhase | "proposing";
    errorCode?: string;
    message?: string;
    retryable?: boolean;
  }> {
    const projectPath = this.projectPath;
    if (!projectPath || this.remoteWorkspace) {
      return {
        ok: false,
        round: 0,
        sourceRoundId: sourceRound,
        proposed: false,
        errorCode: "PLAN_DEBATE_NOT_FOUND",
        message: `No plan debate round ${sourceRound} is available to retry in this session.`,
      };
    }
    const recovered = await recoverPlanDebateRound(projectPath, this.sessionId, round);
    if (!recovered) {
      return {
        ok: false,
        round: 0,
        sourceRoundId: sourceRound,
        proposed: false,
        errorCode: "PLAN_DEBATE_NOT_FOUND",
        message: `Retry round ${round} could not be recovered from disk.`,
      };
    }
    const run = createPlanDebateRun({
      round: recovered.round,
      requirement: recovered.requirement,
      objection: recovered.objection,
      roles: recovered.roles,
      integratorRole: recovered.integratorRole,
      integratorSeat: recovered.integratorSeat,
      sourceRoundId: recovered.sourceRoundId,
    });
    this.planDebateRuns.set(round, run);
    // Refresh the roster on disk so a later reload still sees it.
    await this.persistPlanDebateRoster(run);
    return this.retryPlanDebateStart(round, sourceRound, false);
  }

  private async findPlanDebateRetryOnDisk(sourceRound: number): Promise<number | undefined> {
    const path = this.remoteWorkspace ? undefined : this.projectPath;
    if (!path) return undefined;
    try {
      const root = planDebateSessionRootDirectory(path, this.sessionId);
      const entries = await readdir(root, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const match = entry.name.match(/^round-(\d+)$/);
        if (!match) continue;
        const round = parseInt(match[1], 10);
        if (!Number.isInteger(round) || round < 1) continue;
        try {
          const directory = planDebateSessionRoundDirectory(path, this.sessionId, round);
          const raw = await readFile(join(directory, `round-${round}.json`), "utf8");
          const parsed = JSON.parse(raw) as unknown;
          if (
            typeof parsed === "object" &&
            parsed !== null &&
            !Array.isArray(parsed) &&
            (parsed as Record<string, unknown>).sessionId === this.sessionId &&
            (parsed as Record<string, unknown>).sourceRoundId === sourceRound
          ) {
            return round;
          }
        } catch {
          continue;
        }
      }
    } catch {
      // ignore
    }
    return undefined;
  }
  async deletePlanDebate(round: number, expectedProjectPath?: string): Promise<{
    ok: boolean;
    round: number;
    stopTimedOut: boolean;
    errorCode?: string;
    message?: string;
  }> {
    const projectPath = this.remoteWorkspace ? undefined : this.projectPath?.trim() || undefined;
    if (
      expectedProjectPath !== undefined &&
      projectPath !== expectedProjectPath.trim()
    ) {
      return {
        ok: false,
        round,
        stopTimedOut: false,
        errorCode: "PLAN_DEBATE_PROJECT_CHANGED",
        message: "The session moved to another project. Reload the round before deleting it.",
      };
    }
    const run = this.planDebateRuns.get(round);
    if (run && run.stage !== "done" && run.stage !== "failed") {
      await this.endPlanDebate(round);
    }
    this.planDebateRuns.delete(round);

    // Match TaskStop's bounded cooperative cancellation. The whole driver /
    // settlement wait gets one window, so an abort-resistant delegate cannot
    // leave the IPC call pending forever before the deletion barrier and rm.
    let stopTimedOut = false;
    let stopTimeout: ReturnType<typeof setTimeout> | undefined;
    const settling = (async () => {
      // A seat whose start was already awaiting registration can appear after
      // End. Let that start settle into the registry, then stop it as well.
      await this.queuePlanDebateAdvance();
      const targets = this.stopPlanDebateDelegations(round);
      await Promise.all(targets.map((record) => record.completion));
      // Settlement enqueues both artifact persistence and one final driver pass.
      await this.queuePlanDebateAdvance();
    })();
    try {
      await Promise.race([
        settling,
        new Promise<void>((resolve) => {
          stopTimeout = setTimeout(() => {
            stopTimedOut = true;
            resolve();
          }, DELEGATION_CANCELLATION_WAIT_MS);
        }),
      ]);
    } finally {
      if (stopTimeout !== undefined) clearTimeout(stopTimeout);
    }
    if (stopTimedOut) this.stopPlanDebateDelegations(round);

    const writer = this.planDebateArtifactWriter();
    this.deletedPlanDebateRounds.add(round);
    writer?.markDeleted(round);
    // Anything queued just before the deletion barrier is drained after it;
    // anything arriving afterwards sees the barrier and performs no I/O.
    if (writer) await writer.drain(round);
    const result = projectPath
      ? await removePlanDebateRound(projectPath, round, this.sessionId)
      : { ok: true, round };
    this.endedPlanDebateRounds.delete(round);
    this.refreshDelegationWait();
    return { ...result, stopTimedOut };
  }

  /** Request the same user-stopped terminal state as TaskStop for this round. */
  private stopPlanDebateDelegations(round: number): DelegationRecord[] {
    const targets = this.delegations.ownedBy(null).filter(
      (record) => record.status === "running" && record.planDebate?.round === round,
    );
    for (const record of targets) {
      record.stopRequested = true;
      record.abort();
    }
    return targets;
  }

  /** The delegation ids this round has started so far, in issue order. */
  private planDebateDelegationIds(round: number): string[] {
    return this.delegations
      .ownedBy(null)
      .filter((record) => record.planDebate?.round === round)
      .map((record) => record.delegationId);
  }

  /** Whether any delegate of this round is still running. */
  private planDebateRoundHasRunningDelegate(round: number): boolean {
    return this.delegations
      .ownedBy(null)
      .some((record) => record.planDebate?.round === round && record.status === "running");
  }

  /** Build one complete Task tool for one owner. */
  private buildSubagentTool(
    ownerDelegationId: string | null = null,
  ): AgentTool {
    const teamMode = this.team?.enabled === true;
    const definitions = this.subagentDefinitionsForOwner(ownerDelegationId);
    const names = definitions.map((definition) => definition.name);
    const catalog = definitions
      .map((definition) => {
        const defaultModel = definition.model
          ? `${subagentModelKey(definition.model)}; omit model or repeat this key to keep this default.`
          : "inherits the session.";
        return `- ${definition.name} (tools: ${subagentToolsLabel(definition)}): ${definition.description} Default model: ${defaultModel}`;
      })
      .join("\n");
    const description = teamMode
      ? teamTaskDescription(
          ownerDelegationId === null ? 0 : 1,
          definitions.map((definition) => ({ definition })),
        )
      : [
          "Start one subagent in the background and return immediately; you keep working while it runs, then converge with TaskWait when you need its report.\n\nPrefer doing the work yourself. Only delegate when it saves significant context or enables genuine parallelism — not for tasks you can finish in a few tool calls.",
          "Use it only when the work is genuinely separable and substantial: parallel exploration of independent directions that each need many tool calls (one Task per direction in the same assistant message), a large multi-file implementation with a complete spec (fixer), an adversarial read-only review of a non-trivial change you already finished (code-reviewer), or a wide search whose raw output would fill this context (explorer, test-runner). A single file lookup or a small edit does not warrant delegation.",
          "Do not delegate what you can finish in a couple of tool calls, and do not delegate anything that needs the user — a subagent cannot ask a question or propose a plan on your behalf.",
          ...(this.availableSubagentModelKeys().length
            ? [
                "Only pass `model` when deliberately overriding the definition default with a listed delegation model; otherwise omit it. Repeating the definition's own Default model key, or the exact parent provider/model, is the same as omitting `model`.",
              ]
            : [
                `No delegation model overrides are configured. ${DELEGATION_DEFAULT_MODEL_GUIDANCE} ${DELEGATION_MODEL_OPT_IN_GUIDANCE}`,
              ]),
          "`task` is the delegate's only instruction. It cannot see this conversation, and you cannot correct it while it runs, so state the goal, the paths and facts it cannot infer, and exactly what to report back.",
          "To run delegates concurrently, emit several Task calls in one assistant message. A message that mixes Task with any other tool runs one call at a time. You may keep working or talk to the user while they run; the runtime delivers their reports when they finish. Call TaskStop only to cancel.",
          "To continue a previous subagent, pass its `resume` id (the `delegationId` returned by Task). Saying \"reuse\" in prose is not enough. Do not pass `model` when resuming; start a new delegation to change models.",
          `Available subagents:\n${catalog}`,
        ].join("\n\n");
    const parameters = {
      agent: Type.String({
        description: `Name of the subagent to run: ${names.join(", ")}.`,
      }),
      task: Type.String({
        description:
          "The complete brief: goal, context the delegate cannot infer, and the exact report you want back.",
      }),
      description: Type.Optional(
        Type.String({
          description:
            "Short label for this delegation (3-6 words), shown to the user.",
        }),
      ),
      ...(!teamMode && ownerDelegationId === null
        ? {
            model: Type.Optional(
              Type.String({
                description:
                  "Override the delegate's model for this run, e.g. 'anthropic/claude-sonnet-4-20250514'. Omit to use the subagent's default. Repeating the definition's own Default model key is the same as omitting this parameter. Only choose a different override from the available delegation model catalog. Forbidden when `resume` is set.",
              }),
            ),
          }
        : {}),
      ...(ownerDelegationId === null
        ? {
            resume: Type.Optional(
              Type.String({
                description:
                  "delegationId of a settled subagent in this conversation to continue. Omit to start a new session.",
              }),
            ),
          }
        : {}),
    };
    return {
      name: SUBAGENT_TOOL_NAME,
      label: "Task",
      description,
      parameters: Type.Object(parameters),
      // Set in `rebuildToolCatalog`, which owns every execution mode; repeated
      // here so the intent survives a tool built outside that path.
      executionMode: "parallel",
      execute: async (toolCallId, params) => {
        const outcome = await this.startDelegation({
          ownerDelegationId,
          toolCallId,
          params,
        });
        return outcome.ok
          ? { content: [{ type: "text" as const, text: outcome.text }], details: outcome.details }
          : this.subagentToolError(toolCallId, outcome.message);
      },
    };
  }

  /**
   * Start one delegation and return the `Task` tool result for its caller.
   *
   * The model-driven tool handler and the Team quality-gate executor both
   * enter here, so registry allocation, tool scoping, worktree handling and
   * concurrency accounting have exactly one implementation.
   */
  private async startDelegation(input: {
    ownerDelegationId: string | null;
    toolCallId: string;
    params: unknown;
    /** Set when a quality gate, not the model, issued this `Task` call. */
    gate?: { kind: TeamGateKind; ofDelegationId: string };
    /** Set when the plan-debate driver issued this `Task` call. */
    planDebate?: {
      phase: PlanDebateStart["phase"];
      round: number;
      role: string;
      seat: number;
    };
  }): Promise<SubagentStartOutcome> {
    const { ownerDelegationId, toolCallId, params, gate, planDebate } = input;
    const teamMode = this.team?.enabled === true;
    const definitions = this.subagentDefinitionsForOwner(ownerDelegationId);
    const names = definitions.map((definition) => definition.name);
    let depth: 1 | 2;
    try {
      depth = this.delegations.assertCanSpawn(
        ownerDelegationId,
        teamMode,
      );
      if (ownerDelegationId !== null) {
        const owner = this.delegations.get(ownerDelegationId);
        if (owner) assertNestedStartAllowed(owner.nestedStarts);
      }
    } catch (error) {
      if (error instanceof TeamPolicyError) {
        return { ok: false, message: error.message };
      }
      throw error;
    }
    const requested = isRecord(params) ? String(params.agent ?? "") : "";
    const resume =
      isRecord(params) && typeof params.resume === "string"
        ? params.resume.trim()
        : "";
    // Model override: Task.model > definition.model pin > session model.
    const modelOverride =
      isRecord(params) && typeof params.model === "string"
        ? params.model.trim()
        : "";
    if (teamMode && modelOverride) {
      return { ok: false, message: "The team member card owns this delegation's model. Omit `model`; no subagent was started." };
    }
    if (ownerDelegationId !== null && resume) {
      return { ok: false, message: "Nested delegations cannot be resumed. Omit `resume`; no subagent was started." };
    }
    const definition = definitions.find(
      (candidate) => candidate.name === normalizeSubagentName(requested),
    );
    if (!definition) {
      return { ok: false, message: `Unknown subagent "${requested}". Available: ${names.join(", ")}.` };
    }
    const task =
      isRecord(params) && typeof params.task === "string"
        ? params.task.trim()
        : "";
    // Resume keeps the chain's model; a new delegation is the way to switch.
    if (resume && modelOverride) {
      return { ok: false, message: `Resuming a subagent cannot change its model. Omit \`model\` to continue ${resume}, or start a new delegation to pick a different model.` };
    }
    if (!task) {
      return { ok: false, message: `Delegating to ${definition.name} needs a non-empty \`task\` brief.` };
    }
    let provider: RuntimeProviderConfig | undefined;
    if (modelOverride) {
      if (this.isDefinitionPinOverride(definition, modelOverride)) {
        provider = this.subagentProvider(definition);
        if (!provider) {
          return { ok: false, message: `The ${definition.name} subagent pins ${definition.model?.providerId}/${definition.model?.modelId}, which is not configured in PI-Harbor Desktop. Do this work yourself or delegate to another subagent.` };
        }
      } else if (this.isSessionModelOverride(modelOverride)) {
        provider = this.provider;
      } else {
        provider = this.subagentModelKeys.has(modelOverride)
          ? this.subagentProviders[modelOverride]
          : this.subagentOverrideProviders[modelOverride];
        if (!provider) {
          try {
            provider = await this.resolveSubagentModel(modelOverride);
          } catch {
            // Resolution failed; fall through to the error below.
          }
        }
      }
      if (!provider) {
        const available = this.availableSubagentModelKeys();
        const hint = available.length
          ? ` Available: ${available.join(", ")}.`
          : ` No delegation model overrides are configured. ${DELEGATION_DEFAULT_MODEL_GUIDANCE} ${DELEGATION_MODEL_OPT_IN_GUIDANCE}`;
        return { ok: false, message: `Model "${modelOverride}" is not available for delegation.${hint}` };
      }
    } else {
      provider = this.subagentProvider(definition);
      if (!provider) {
        return { ok: false, message: `The ${definition.name} subagent pins ${definition.model?.providerId}/${definition.model?.modelId}, which is not configured in PI-Harbor Desktop. Do this work yourself or delegate to another subagent.` };
      }
    }
    const resolvedToolNames = resolveSubagentToolNames(
      definition,
      [...this.toolCatalog.keys()],
    );
    const declaredToolNames = teamMode || depth === 2
      ? resolvedToolNames.filter((name) => !SUBAGENT_TOOL_FAMILY.has(name))
      : resolvedToolNames;
    const tools = declaredToolNames
      .map((name) => this.toolCatalog.get(name))
      .filter((tool): tool is AgentTool => tool !== undefined)
      .filter(
        (tool) => !teamMode || !isNonRegistryAgentSpawner(tool.name),
      );
    if (
      tools.length === 0 &&
      (!teamMode || depth === 2 || definitions.length === 0)
    ) {
      return { ok: false, message: `The ${definition.name} subagent declares no tool available in this session.` };
    }
    const startedAt = Date.now();
    // The delegate runs in the background (ADR 0089): `Task` returns
    // immediately with a delegation id, and TaskWait converges later.
    const resumeLookup = resume
      ? this.resolveResumeChain(resume, definition.name)
      : undefined;
    if (resume && resumeLookup && !resumeLookup.ok) {
      return { ok: false, message: resumeLookup.message };
    }
    const resumedChain = resumeLookup?.ok ? resumeLookup.chain : undefined;
    // A resume keeps the chain's own binding (ADR 0279 §4): changing the
    // parent's session model must not strand a chain, and a delegate must
    // never swap models by accident. When the recorded binding is gone the
    // run continues on the definition's current one and says so in its
    // lifecycle details, because refusing would strand the chain forever.
    const resumeEpoch = this.turnEpoch;
    const resumedProvider = resumedChain
      ? await this.resumedChainProvider(resumedChain, definition)
      : undefined;
    if (this.disposed || this.runCancelled || this.turnHadError || resumeEpoch !== this.turnEpoch) {
      return { ok: false, message: "The parent turn ended before delegation could resume." };
    }
    // Authorization may yield while a parallel Task starts this chain.
    if (resume) {
      const current = this.resolveResumeChain(resume, definition.name);
      if (!current.ok) return { ok: false, message: current.message };
    }
    if (this.delegations.running().length >= MAX_SUBAGENT_CONCURRENCY) {
      return { ok: false, message: `${MAX_SUBAGENT_CONCURRENCY} subagents are already running for this session. Wait for some with TaskWait or stop them with TaskStop before delegating more.` };
    }
    if (resumedProvider) provider = resumedProvider;
    const modelChangedFrom =
      resumedChain?.latestModelId && !resumedProvider
        ? resumedChain.latestModelId
        : undefined;
    const initialMessages = resumedChain
      ? this.seedResumedDelegate(resumedChain, provider)
      : undefined;
    if (resume && !initialMessages) {
      // The chain resolved but has nothing left to replay. Drop it so it
      // stops being advertised as reusable, and report the drop without
      // listing that same id as reusable.
      if (resumedChain) this.delegationChains.drop(resumedChain.delegateSessionId);
      return { ok: false, message: this.noHistoryResumeMessage(resume) };
    }
    const delegationId = randomUUID();
    const ownerRecord =
      ownerDelegationId === null
        ? null
        : this.delegations.get(ownerDelegationId);
    // An L2 may share its owner's worktree without acquiring settlement
    // ownership. Otherwise a writable delegate creates and owns its own.
    const inheritedWorktreeKey = ownerRecord?.worktreeKey;
    let ownsWorktree =
      inheritedWorktreeKey === undefined &&
      this.delegateNeedsWorktree(declaredToolNames);
    let worktreeKey = inheritedWorktreeKey ?? (ownsWorktree
      ? resumedChain?.delegateSessionId ?? delegationId
      : undefined);
    if (worktreeKey && ownsWorktree) {
      const ownWorktreeKey = worktreeKey;
      try {
        await this.host.call("worktree.delegate.create", {
          sessionId: this.sessionId,
          delegationId: ownWorktreeKey,
        });
      } catch (error) {
        // `workspaceRoot` is set for an isolated session and for one bound
        // to a project workspace, which has no isolated worktree to branch
        // from. Only host-core knows which binding a session has, so its
        // refusal is what routes a workspace session's delegates to the
        // non-isolated path: they run in the session's own checkout.
        if ((error as { data?: { errorCode?: string } })?.data?.errorCode
          === "WORKTREE_NOT_ISOLATED") {
          ownsWorktree = false;
          worktreeKey = undefined;
        } else {
          return { ok: false, message: `Could not prepare an isolated worktree for the ${definition.name} subagent: ${
              error instanceof Error ? error.message : String(error)
            }. No work was started.` };
        }
      }
      if (worktreeKey
        && (this.disposed || this.runCancelled || this.turnHadError || resumeEpoch !== this.turnEpoch)) {
        void this.settleDelegateWorktree(ownWorktreeKey, false, delegationId);
        return { ok: false, message: "The parent turn ended before delegation could start." };
      }
    }
    const controller = new AbortController();
    const thinkingLevel: SubagentThinkingLevel =
      definition.thinkingLevel === "omit"
        ? "omit"
        : clampThinkingLevel(
            provider,
            definition.thinkingLevel ?? this.thinkingLevel,
          );
    // Only TaskStop, user Stop, dispose, and a parent fatal error abort a
    // delegate (D328 / D352). The Task tool call returns immediately; tying
    // the background run to that call's signal would kill it when the parent
    // loop idled.
    const abortSignal = ownerRecord
      ? AbortSignal.any([controller.signal, ownerRecord.signal])
      : controller.signal;
    let resolveCompletion: () => void = () => {};
    const completion = new Promise<void>((resolve) => {
      resolveCompletion = resolve;
    });
    const objective =
      isRecord(params) && typeof params.description === "string"
        ? params.description.trim()
        : task;
    const providerKey = this.delegationModelKeyFor(provider);
    const chain = ownerDelegationId === null
      ? this.delegationChains.start({
          delegateSessionId: resumedChain?.delegateSessionId ?? delegationId,
          delegationId,
          toolCallId,
          agentName: definition.name,
          originalTask: resumedChain?.originalTask ?? task,
          objective,
          latestModelId: provider.modelId,
          ...(providerKey ? { latestModelKey: providerKey } : {}),
          resumedFrom: resumedChain,
        })
      : { delegateSessionId: delegationId };
    const record: DelegationRecord = {
      delegationId,
      ownerDelegationId,
      depth,
      nestedStarts: 0,
      ownsWorktree,
      definition,
      resolvedToolNames: [...declaredToolNames],
      parentToolCallId: toolCallId,
      writable: declaredToolNames.some((name) => PATH_MUTATING_TOOLS.has(name)),
      taskTurnId: this.turnId,
      agentName: definition.name,
      modelId: provider.modelId,
      thinkingLevel,
      status: "running",
      startedAt,
      completion,
      resolveCompletion,
      abort: () => controller.abort(),
      signal: abortSignal,
      stopRequested: false,
      turns: 0,
      toolCalls: 0,
      lastActivityAt: startedAt,
      lastPhase: "waiting-model",
      startedEpoch: this.turnEpoch,
      reportDelivered: false,
      ...(gate ? { gate } : {}),
      ...(planDebate ? { planDebate } : {}),
      delegateSessionId: chain.delegateSessionId,
      ...(worktreeKey ? { worktreeKey } : {}),
      ...(teamMode ? { mergeFailedRun: true } : {}),
      ...(resumedChain ? { resumedFrom: resume } : {}),
      ...(modelChangedFrom ? { modelChangedFrom } : {}),
    };
    this.delegations.add(record);
    let subagentRun: SubagentRun;
    try {
      const delegatePrompt = (instructions: ProjectInstructions | undefined) => composeSubagentSystemPrompt({
        definition,
        guidance: this.subagentGuidance(definition, instructions ?? null),
        toolNames: declaredToolNames,
        allowDelegation: teamMode && depth === 1,
        teamMember: teamMode,
      });
      const applyInstructions = (instructions: ProjectInstructions | undefined) => {
        subagentRun.setSystemPrompt(delegatePrompt(instructions));
      };
      const builtinToolNames = new Set(tools.filter((tool) => this.builtinTools.has(tool)).map((tool) => tool.name));
      const scopedTools = this.scopeDelegateTools(tools, definition, delegationId, worktreeKey, applyInstructions);
      const nestedTools = teamMode && depth === 1
        ? this.buildSubagentTools(record.delegationId).map((tool) =>
            withModeExecutionGuard(
              withExplicitRequired({
                ...tool,
                executionMode: toolExecutionMode(tool.name),
              }),
              () => this.isToolAllowedInMode(tool.name)
                ? undefined
                : modeToolDenial(tool.name, this.mode),
            ),
          )
        : [];
      subagentRun = new SubagentRun({
        definition,
        sessionId: this.sessionId,
        turnId: this.turnId,
        parentToolCallId: toolCallId,
        delegationId: record.delegationId,
        scratchDir: this.scratchDir,
        task,
        provider,
        infiniteProviderRetry: this.infiniteProviderRetry,
        thinkingLevel,
        fallbackModels: this.delegateFallbackModels(definition, provider, teamMode),
        recoverFailures: teamMode,
        resumable: ownerDelegationId === null,
        inheritedThinkingLevel: this.thinkingLevel,
        onModelChange: (next, level) => {
          record.modelId = next.modelId;
          record.thinkingLevel = level;
          this.delegationChains.retarget(record.delegateSessionId, {
            modelKey: this.delegationModelKeyFor(next),
            modelId: next.modelId,
          });
          this.publishDelegationSettlement(record);
        },
        systemPrompt: composeSubagentSystemPrompt({
          definition,
          guidance: this.subagentGuidance(definition),
          toolNames: declaredToolNames,
          allowDelegation: teamMode && depth === 1,
          teamMember: teamMode,
        }),
        tools: [...scopedTools, ...nestedTools],
        beforeToolCall: async (context) => {
          if (
            teamMode &&
            depth === 1 &&
            READ_ONLY_CORE_TOOLS.has(context.toolCall.name)
          ) {
            await this.waitForOwnerBatchWritableDelegations(record, context);
          }
          await this.preparePathToolCall(context, applyInstructions, builtinToolNames);
          await this.registerBatchCall(context, builtinToolNames, worktreeKey);
          return undefined;
        },
        onTurnEnd: (message) => this.batchPlanner.settleBatch(message),
        onEvent: (envelope) => {
          this.noteDelegationActivity(record, envelope);
          this.onEvent(envelope);
        },
        // A host failure inside a delegate reaches its tool-error channel
        // through the same bookkeeping the parent uses.
        resolveToolOutcome: (context) => this.resolveOwnToolOutcome(context),
        signal: abortSignal,
        children: teamMode && depth === 1
          ? this.nestedChildrenFor(record)
          : undefined,
        ...(initialMessages ? { initialMessages } : {}),
      });
    } catch {
      // A constructor/scope failure happens after registry allocation. Make
      // it terminal before returning or idle auto-resume will await a
      // completion promise for a worker that never existed.
      record.reportDelivered = true;
      if (worktreeKey && ownsWorktree) void this.settleDelegateWorktree(worktreeKey, false, delegationId);
      this.settleDelegation(record, {
        agentName: definition.name,
        modelId: provider.modelId,
        thinkingLevel,
        status: "failed",
        report: "",
        turns: 0,
        toolCalls: 0,
        error: {
          code: "SUBAGENT_INITIALIZATION_FAILED",
          message: "The subagent runtime could not be initialized.",
        },
      });
      return { ok: false, message: `Could not initialize the ${definition.name} subagent. No work was started.` };
    }

    let runPromise: Promise<SubagentRunResult>;
    try {
      runPromise = subagentRun.run();
    } catch (error) {
      runPromise = Promise.reject(error);
    }
    void runPromise
      .then((result) => this.finishDelegation(record, result))
      .catch((error: unknown) => {
        void this.finishDelegation(record, {
          agentName: definition.name,
          modelId: provider.modelId,
          thinkingLevel,
          status: "failed",
          report: "",
          turns: 0,
          toolCalls: 0,
          error: {
            code: "UNEXPECTED_DELEGATION_REJECTION",
            message:
              error instanceof Error ? error.message : "unknown error",
          },
        });
      });

    // Only a successfully launched run consumes the owner's nested-start slot.
    if (ownerRecord) ownerRecord.nestedStarts += 1;

    const label =
      isRecord(params) && typeof params.description === "string"
        ? params.description.trim()
        : "";
    const text = `Delegation ${delegationId} started: the ${definition.name} subagent is working in the background${label ? ` (${label})` : ""}. Continue your own independent work, then call TaskWait with this delegationId to converge, or TaskStop to stop it.`;
    const details: Record<string, unknown> = {
      delegationId,
      depth: record.depth,
      ownerDelegationId: record.ownerDelegationId,
      agent: definition.name,
      status: "running",
      startedAt,
      modelId: provider.modelId,
      thinkingLevel,
      ...(resumedChain ? { resumedFrom: resume } : {}),
      ...(planDebate
        ? {
            phase: planDebate.phase,
            debateRound: planDebate.round,
            debateRole: planDebate.role,
            debateSeat: planDebate.seat,
          }
        : {}),
    };

    // else publishes this run's `Task` row. Emitting the snapshot here gives
    // the round a real topology node from its first moment; settlement replaces
    // that row in place, exactly as it does for a model-started delegation.
    if (gate || planDebate) {
      this.emit(
        {
          type: "tool_start",
          toolCallId,
          toolName: SUBAGENT_TOOL_NAME,
          args: { agent: definition.name, task, description: objective },
        },
        record.taskTurnId,
      );
      record.taskMessage = taskMessageSnapshot({
        toolCallId,
        toolName: SUBAGENT_TOOL_NAME,
        args: { agent: definition.name, task, description: objective },
        startedAt,
        endedAt: Date.now(),
        result: { content: [{ type: "text", text }], details },
      });
      this.emit(
        { type: "message_end", message: record.taskMessage },
        record.taskTurnId,
      );
    }
    return { ok: true, text, details };
  }

  /** Wrap a delegate's tools with its permission and mutation-recovery scope. */
  private scopeDelegateTools(
    tools: AgentTool[],
    definition: SubagentDefinition,
    mutationOwner: string,
    worktreeKeyOrApply?: string | ((instructions: ProjectInstructions | undefined) => void),
    applyInstructions?: (instructions: ProjectInstructions | undefined) => void,
  ): AgentTool[] {
    const worktreeKey = typeof worktreeKeyOrApply === "string" ? worktreeKeyOrApply : undefined;
    const apply = typeof worktreeKeyOrApply === "function" ? worktreeKeyOrApply : applyInstructions;
    const scope = definition.permission ?? DEFAULT_SUBAGENT_PERMISSION;
    return tools.map((tool) => ({
      ...tool,
      execute: async (toolCallId, args, signal, onUpdate) => {
        this.mutationOwners.set(toolCallId, mutationOwner);
        if (scope !== DEFAULT_SUBAGENT_PERMISSION) {
          this.delegatePermissionScopes.set(toolCallId, scope);
        }
        if (worktreeKey) this.delegateWorktrees.set(toolCallId, worktreeKey);
        try {
          return await this.instructionExecution.run(
            apply ?? (() => undefined),
            () => tool.execute(toolCallId, args, signal, onUpdate),
          );
        } finally {
          this.delegatePermissionScopes.delete(toolCallId);
          this.delegateWorktrees.delete(toolCallId);
          this.mutationOwners.delete(toolCallId);
        }
      },
    }));
  }

  /** Owner-scoped child reports and settlement used by the L1 idle barrier. */
  private nestedChildrenFor(owner: DelegationRecord): SubagentChildrenPort {
    const outstanding = () =>
      this.delegations.ownedBy(owner.delegationId).filter(
        (record) =>
          record.status === "running" ||
          (!record.reportDelivered &&
            record.status !== "stopped" &&
            record.status !== "aborted"),
      );
    return {
      hasOutstanding: () => outstanding().length > 0,
      waitForChange: async (signal) => {
        const running = outstanding().filter((record) => record.status === "running");
        if (running.length === 0 || signal.aborted) return;
        await new Promise<void>((resolve) => {
          const done = () => {
            signal.removeEventListener("abort", done);
            resolve();
          };
          signal.addEventListener("abort", done, { once: true });
          void Promise.race(running.map((record) => record.completion)).then(done);
        });
      },
      takeReports: () => {
        const owned = this.delegations.ownedBy(owner.delegationId);
        const settled = owned.filter(
          (record) =>
            record.status !== "running" &&
            !record.reportDelivered &&
            record.status !== "stopped" &&
            record.status !== "aborted",
        );
        const formatted = formatDelegationResults(
          settled.map((record) => ({
            delegationId: record.delegationId,
            agent: record.agentName,
            status: record.status,
            report: record.result?.report ?? `(${record.status} without a report)`,
          })),
        );
        for (const record of settled) {
          if (formatted.includedDelegationIds.has(record.delegationId)) {
            record.reportDelivered = true;
          }
        }
        const running = owned.filter((record) => record.status === "running");
        return [
          "The following subagents you started have finished. Integrate their reports into your delegated task and finish it. Call TaskStop only if you have decided a still-running delegate should not continue.",
          formatted.text,
          running.length > 0
            ? `Still running:\n${running.map(formatDelegationHeartbeat).join("\n")}`
            : "",
        ]
          .filter((part) => part.trim())
          .join("\n\n");
      },
      stopAll: () => {
        for (const record of this.delegations.ownedBy(owner.delegationId)) {
          if (record.status !== "running") continue;
          record.stopRequested = true;
          record.abort();
        }
      },
    };
  }

  /**
   * Only inside an isolated session, and only for delegates that can edit
   * files (Write/Edit); Bash-only and read-only delegates share the session
   * worktree (ADR 0329, Q11).
   */
  private delegateNeedsWorktree(toolNames: readonly string[]): boolean {
    return (
      this.workspaceRoot !== undefined &&
      toolNames.some((name) => name === "Write" || name === "Edit")
    );
  }

  /**
   * Settle a delegate's worktree before its report is published: a completed
   * run is merged back into the session worktree, and so is a failed Team run
   * (ADR 0352), so its caller continues from the changes it made. Anything
   * else is kept for a resume. The outcome is appended to the report the
   * parent reads.
   */
  private async finishDelegation(
    record: DelegationRecord,
    result: SubagentRunResult,
  ): Promise<void> {
    if (record.worktreeKey && record.ownsWorktree && record.status === "running") {
      // A run that rejects after a Stop still reads as failed; only a run that
      // failed on its own merges its changes (ADR 0352).
      const failedMerge =
        result.status === "failed" &&
        record.mergeFailedRun === true &&
        !record.stopRequested &&
        record.parentErrorInterrupted !== true;
      const note = await this.settleDelegateWorktree(
        record.worktreeKey,
        result.status === "completed" || failedMerge,
        record.delegationId,
        failedMerge,
      );
      if (note) result = { ...result, report: result.report ? `${result.report}\n\n${note}` : note };
    }
    this.settleDelegation(record, result);
  }

  /** Ask host-core to settle a delegate worktree; returns a report note. */
  private async settleDelegateWorktree(
    worktreeKey: string,
    merge: boolean,
    delegationId: string,
    runFailed = false,
  ): Promise<string> {
    const resume = `Task(resume: "${delegationId}")`;
    try {
      const { settlement } = await this.host.call<{ settlement: DelegateWorktreeSettlement }>(
        "worktree.delegate.settle",
        { sessionId: this.sessionId, delegationId: worktreeKey, merge },
      );
      return delegateWorktreeNote(settlement, resume, runFailed);
    } catch (error) {
      return `Isolated worktree: merge-back failed (${
        error instanceof Error ? error.message : String(error)
      }); the subagent's changes are kept. Continue with ${resume} to retry.`;
    }
  }

  /**
   * A delegate's fallback chain: the definition's own pins, then, for a Team
   * delegate, the coordinator's model (ADR 0352).
   */
  private delegateFallbackModels(
    definition: SubagentDefinition,
    primary: RuntimeProviderConfig,
    teamMode: boolean,
  ): SubagentFallbackModel[] {
    const configured = (definition.fallbackModels ?? []).map((pin) => ({
      key: subagentModelKey(pin),
      provider: this.subagentProviders[subagentModelKey(pin)],
    }));
    return teamMode
      ? withCoordinatorFallback(primary, configured, this.provider)
      : configured;
  }

  /** Records a settled run and wakes every TaskWait waiting on it. */
  private settleDelegation(
    record: DelegationRecord,
    result: SubagentRunResult,
  ): void {
    if (record.status !== "running") return;
    if (result.status === "aborted" && record.parentErrorInterrupted && !record.stopRequested) {
      const message = `The parent turn failed and interrupted this delegation. Continue it with Task(resume: "${record.delegationId}").`;
      result = {
        ...result,
        status: "failed",
        report: truncateTextWithMarker(`${message}\n\n${result.report}`, MAX_SUBAGENT_REPORT_CHARS, "\n[report truncated]\n"),
        error: { code: "SUBAGENT_PARENT_FAILED", message, resumeId: record.delegationId },
      };
    }
    const orphans = this.delegations
      .subtree(record.delegationId)
      .filter(
        (candidate) =>
          candidate.delegationId !== record.delegationId &&
          candidate.status === "running",
      );
    if (orphans.length > 0) {
      process.stderr.write(
        `[agent-runtime] delegation settled with running descendants; aborting orphans (session=${this.sessionId} delegation=${record.delegationId} descendants=${orphans.map((candidate) => candidate.delegationId).join(",")})\n`,
      );
      for (const orphan of orphans) orphan.abort();
    }
    // Resolve before event publication or bookkeeping: none of those side
    // effects may strand TaskWait or the parent's idle auto-resume.
    this.delegations.settle(record, result);
    try {
      if (result.usage) {
        this.turnSubagentUsage = addUsage(this.turnSubagentUsage, result.usage);
      }
      this.delegationChains.settle(record.delegateSessionId, record.status);
      // An aborted call never sends `tool_end`, so a settled run drops whatever
      // its calls left behind rather than pinning those arguments for the session.
      for (const toolCallId of record.pendingToolCallIds ?? []) {
        this.delegateToolCalls.delete(toolCallId);
        this.delegateMutationTerminations.delete(toolCallId);
      }
      record.pendingToolCallIds = undefined;
      this.publishDelegationSettlement(record);
    } catch {
      process.stderr.write(
        `[agent-runtime] delegation settlement side effect failed (session=${this.sessionId} delegation=${record.delegationId})\n`,
      );
    } finally {
      this.clearMutationRecovery(record.delegationId);
      this.refreshDelegationWait();
      // The settlement reaches `TaskList` on its next read; nothing here may
      // touch the system prompt, which would invalidate the provider's prompt
      // cache mid-session (ADR 0337).
      this.delegations.pruneFinished();
    }
    // The single terminal hook. Every path that makes a delegation terminal
    // passes through here, so a Team quality gate cannot be bypassed by a
    // second settlement path.
    this.enqueueDelegationGates(record);
    // The debate driver reads every settlement, tagged or not: a round may be
    // waiting for free slots when an unrelated delegate finishes.
    this.enqueuePlanDebateStep(record);
  }

  /**
   * Team quality gates. A delegate that settles terminal, and is not itself a
   * gate run, contributes at most one review run and one QA run to the same
   * parent round, each carrying the settled report as its brief. A gate run is
   * an ordinary L0-rooted delegation, so the round reports `isRunning` until
   * the gate settles: that is what makes the round unable to close early.
   */
  private enqueueDelegationGates(record: DelegationRecord): void {
    const gates = this.team?.gates;
    if (!gates) return;
    // Nothing runs behind a dead round: a failed or cancelled parent already
    // interrupted its delegates, so gating them would start orphans.
    if (this.disposed || this.runCancelled || this.turnHadError) return;
    // Loop guard 1: a gate run never gates itself, and the two gates never
    // enter each other.
    if (record.gate) return;
    // Only a round the model itself opened is gated; an L2 belongs to its
    // owner's round and is covered when that owner settles.
    if (record.depth !== 1 || record.ownerDelegationId !== null) return;
    // A gate protects a round that finished, not one that was stopped.
    if (record.status !== "completed" && record.status !== "failed") return;
    // Loop guard 2: one review and one QA per settled round. A record is one
    // round, so this set is the per-round idempotency key.
    const enqueued = (record.gatesEnqueued ??= new Set<TeamGateKind>());
    for (const kind of TEAM_GATE_KINDS) {
      if (kind === "review" ? !gates.review : !gates.qa) continue;
      if (enqueued.has(kind)) continue;
      const role = this.resolvedGateRole(kind, gates);
      if (!role) continue;
      enqueued.add(kind);
      void this.startDelegationGate(record, kind, role);
    }
  }

  /**
   * The roster name a gate runs, or `undefined` when the roster does not offer
   * it. The role set is resolved at launch, but a resumed or edited roster can
   * still disagree, so the gate degrades instead of blocking the round.
   */
  private resolvedGateRole(
    kind: TeamGateKind,
    gates: RuntimeTeamGates,
  ): string | undefined {
    const wanted = normalizeSubagentName(kind === "review" ? gates.reviewRole : gates.qaRole);
    if (!wanted) return undefined;
    if (
      this.subagentDefinitionsForOwner(null).some(
        (definition) => definition.name === wanted,
      )
    ) {
      return wanted;
    }
    if (!this.missingGateRoles.has(kind)) {
      this.missingGateRoles.add(kind);
      process.stderr.write(
        `[agent-runtime] team gate role missing (session=${this.sessionId} gate=${kind} role=${wanted}); gate disabled for this run\n`,
      );
    }
    return undefined;
  }

  /**
   * Start one gate run. A gate may never strand the round it protects, so
   * every failure here is logged and the round continues: a gate that cannot
   * start is a diagnostic, not a deadlock.
   */
  private async startDelegationGate(
    record: DelegationRecord,
    kind: TeamGateKind,
    role: string,
  ): Promise<void> {
    const toolCallId = randomUUID();
    // Reserve before the first await. `startDelegation` allocates its record
    // after provider and worktree resolution, and the session must not read as
    // idle inside that window.
    this.pendingGateStarts += 1;
    try {
      if (this.delegations.running().length >= MAX_SUBAGENT_CONCURRENCY) {
        process.stderr.write(
          `[agent-runtime] team gate skipped (session=${this.sessionId} gate=${kind} of=${record.delegationId}): ${MAX_SUBAGENT_CONCURRENCY} subagents are already running\n`,
        );
        return;
      }
      const outcome = await this.startDelegation({
        ownerDelegationId: null,
        toolCallId,
        params: {
          agent: role,
          task: gateBrief(kind, record),
          description: gateLabel(kind),
        },
        gate: { kind, ofDelegationId: record.delegationId },
      });
      if (!outcome.ok) {
        process.stderr.write(
          `[agent-runtime] team gate could not start (session=${this.sessionId} gate=${kind} of=${record.delegationId}): ${outcome.message}\n`,
        );
      }
    } catch (error) {
      process.stderr.write(
        `[agent-runtime] team gate failed to start (session=${this.sessionId} gate=${kind} of=${record.delegationId}): ${
          error instanceof Error ? error.message : String(error)
        }\n`,
      );
    } finally {
      this.pendingGateStarts -= 1;
      this.refreshDelegationWait();
    }
  }

  /**
   * The plan-debate driver's only entry point: advance every live round and
   * start whatever the driver now asks for.
   *
   * It runs for all live rounds, not only the one that just settled, because a
   * round can be waiting for free delegate slots while an unrelated delegate
   * settles. Calls are queued rather than skipped, so a settlement that arrives
   * during a start is never dropped.
   */
  private enqueuePlanDebateStep(record?: DelegationRecord): void {
    if (this.disposed || this.runCancelled || this.turnHadError) return;
    const tag = record?.planDebate;
    if (tag) {
      let settled: PlanDebateRun | undefined;
      let requirement = this.endedPlanDebateRounds.get(tag.round)?.requirement ?? "";
      this.updatePlanDebateRun(tag.round, (run) => {
        requirement = run.requirement;
        const next = planDebateRecordSettlement(run, {
          phase: tag.phase,
          role: tag.role,
          seat: tag.seat,
          outcome: planDebateOutcome(record),
          report: record?.result?.report ?? "",
          ...(record?.result?.error
            ? { error: record.result.error.message || record.result.error.code }
            : {}),
        });
        if (next.failure && !run.failure) {
          // A typed failure the model can read and correct. It travels with the
          // delegates' reports, which is the only channel the parent turn reads
          // mid-flight, so no new event or IPC channel is added for it.
          this.planDebateNotices.push(
            `Plan debate round ${next.round} ended without a plan (${next.failure.code}): ${next.failure.message}`,
          );
        }
        settled = next;
        return next;
      });
      // The seat answered, so nothing owes the watchdog its clock any more.
      this.disarmPlanDebateWatchdog(tag.round, {
        phase: tag.phase,
        role: tag.role,
        seat: tag.seat,
      });
      // The report is durable from here on, whatever the transcript window does
      // next. A round that was dropped between the settlement and this line has
      // no artifacts to write; nothing else can stop the write.
      if (record) {
        const settledContribution =
          settled && tag.phase === "draft"
            ? settled.drafts[planDebateSeatHandle({ role: tag.role, seat: tag.seat })]
            : settled && tag.phase === "critique"
              ? settled.critiques[planDebateSeatHandle({ role: tag.role, seat: tag.seat })]
              : settled?.integrate;
        const parsedSynthesis = planDebateParsedSynthesis(settledContribution);
        this.persistPlanDebateSeat({
          round: tag.round,
          requirement,
          phase: tag.phase,
          role: tag.role,
          seat: tag.seat,
          outcome: planDebateOutcome(record),
          delegationId: record.delegationId,
          report: record.result?.report ?? "",
          ...(record.result?.error
            ? { error: record.result.error.message || record.result.error.code }
            : {}),
          ...(record.startedAt ? { startedAt: record.startedAt } : {}),
          ...(record.completedAt ? { completedAt: record.completedAt } : {}),
          ...(parsedSynthesis ? { parsedSynthesis } : {}),
          // The settlement that closed the round stamps its end, with a plan
          // (`done`) as well as without one (`failed`).
          roundEnded: settled?.stage === "done" || settled?.stage === "failed",
          ...(settled?.failure ? { failure: settled.failure } : {}),
        });
      }
    }
    void this.queuePlanDebateAdvance();
  }

  /**
   * Read-modify-write one round against the live map.
   *
   * Every write to `planDebateRuns` goes through here, and the reason is the
   * one bug this pipeline kept: a driver pass awaits a seat's start while other
   * seats settle synchronously from their own runs. A pass that wrote the copy
   * it read before that await back into the map erased the answer that landed
   * inside it, and a lost settlement is a phase that can never close — the round
   * then sat at `critique` / running forever, because no second settlement was
   * ever coming for that seat. Deriving the next value from the current entry
   * keeps every settlement, and a round abandoned while a start is in flight
   * stays abandoned instead of reappearing from a stale local copy.
   */
  private updatePlanDebateRun(
    round: number,
    update: (run: PlanDebateRun) => PlanDebateRun,
  ): PlanDebateRun | undefined {
    const current = this.planDebateRuns.get(round);
    if (!current) return undefined;
    const next = update(current);
    if (next !== current) this.planDebateRuns.set(round, next);
    return next;
  }

  /**
   * The artifact writer for this session, built on first settlement.
   *
   * A remote session's `projectPath` names a directory on another machine:
   * creating it here would write a tree that means nothing on either side, and
   * the panel reads these files from the project the app is running against.
   * Persistence is therefore local-only, and a session with nowhere to write
   * says so once instead of failing per seat.
   */
  private planDebateArtifactWriter(): PlanDebateArtifactWriter | undefined {
    if (this.planDebateArtifacts !== undefined) return this.planDebateArtifacts;
    const path = this.remoteWorkspace ? undefined : this.projectPath;
    if (!path) {
      if (!this.planDebateArtifactsUnavailableLogged) {
        this.planDebateArtifactsUnavailableLogged = true;
        process.stderr.write(
          `[agent-runtime] plan debate artifacts are not persisted (session=${this.sessionId}): this session has no local project path\n`,
        );
      }
      return undefined;
    }
    this.planDebateArtifacts = new PlanDebateArtifactWriter(path, undefined, this.sessionId);
    return this.planDebateArtifacts;
  }

  /**
   * Write one settled seat's report and index entry, fire and forget.
   *
   * The settlement is already on the live round by the time this runs, so the
   * write is downstream of every decision: a slow or broken disk can delay a
   * file, never a phase. A seat with no delegation id never ran and has no
   * artifact to write.
   */
  private persistPlanDebateSeat(input: {
    round: number;
    requirement: string;
    phase: PlanDebatePhase;
    role: string;
    seat: number;
    outcome: PlanDebateOutcome;
    delegationId: string;
    report: string;
    error?: string;
    startedAt?: number;
    completedAt?: number;
    failure?: { code: string; message: string };
    parsedSynthesis?: PlanDebateParsedSynthesis;
    /** Whether this settlement closed the round. */
    roundEnded?: boolean;
  }): void {
    if (
      input.delegationId === "" ||
      this.deletedPlanDebateRounds.has(input.round) ||
      this.cancelledPlanDebateRounds.has(input.round)
    ) return;
    const writer = this.planDebateArtifactWriter();
    if (!writer) return;
    void writer.record(input);
  }

  /**
   * Write the round's roster before its first seat runs, fire and forget.
   *
   * The roster is what makes a recovered round readable rather than merely
   * listed: the seats in the index say who settled, and this says what each of
   * them was asked to argue.
   */
  private persistPlanDebateRoster(run: PlanDebateRun): Promise<void> | undefined {
    const writer = this.planDebateArtifactWriter();
    if (!writer) return undefined;
    return writer.recordRoster({
      round: run.round,
      requirement: run.requirement,
      objection: run.objection,
      roles: run.roles.map((role) => ({
        name: role.name,
        brief: role.brief,
        seat: role.seat,
        ...(role.mission ? { mission: role.mission } : {}),
        ...(role.context_digest ? { context_digest: role.context_digest } : {}),
        ...(role.constraints && role.constraints.length > 0 ? { constraints: role.constraints } : {}),
        ...(role.evidence_pack && role.evidence_pack.length > 0 ? { evidence_pack: role.evidence_pack } : {}),
        ...(role.done_criteria && role.done_criteria.length > 0 ? { done_criteria: role.done_criteria } : {}),
        ...(role.return_schema ? { return_schema: role.return_schema } : {}),
      })),
      integratorRole: run.integratorRole,
      integratorSeat: run.integratorSeat,
      sourceRoundId: run.sourceRoundId,
    });
  }

  /**
   * Serialize one driver pass behind the last. Every start and every settlement
   * appends to the same chain, so a phase is issued from exactly one place at
   * exactly one time.
   */
  private queuePlanDebateAdvance(): Promise<void> {
    const next = this.planDebateAdvance.then(
      () => this.advancePlanDebateRuns(),
      () => this.advancePlanDebateRuns(),
    );
    this.planDebateAdvance = next;
    return next;
  }

  /**
   * Start whatever the driver asks for, as far as free slots allow.
   *
   * The round is re-read after every await, never written from the copy that
   * was current before it: a phase is one loop over *all* the seats it has to
   * start, so a critique phase issues one delegate per role instead of only the
   * first one, and a settlement arriving mid-start cannot be undone.
   */
  private async advancePlanDebateRuns(): Promise<void> {
    if (this.disposed || this.runCancelled || this.turnHadError) return;
    for (const round of [...this.planDebateRuns.keys()]) {
      let run = this.updatePlanDebateRun(round, advancePlanDebate);
      if (!run || run.stage === "done" || run.stage === "failed") continue;
      for (const start of planDebatePendingStarts(run)) {
        if (this.delegations.running().length >= MAX_SUBAGENT_CONCURRENCY) break;
        // Reserve the seat on the live round before the await: a settlement
        // arriving inside the start window must not issue the seat twice, and
        // the reservation itself must not overwrite that settlement.
        const reserved = this.updatePlanDebateRun(round, (live) =>
          planDebateMarkStarted(live, start),
        );
        if (!reserved) break;
        this.armPlanDebateWatchdog(round, start);
        await this.startPlanDebateSeat(round, start);
        run = this.planDebateRuns.get(round);
        // Abandoned while this seat was starting: the round is closed.
        if (!run) break;
        if (run.stage === "failed" || run.stage === "done") break;
        // The phase moved on during the await; the pass its settlement queued
        // starts the seats of the new phase.
        if (run.stage !== start.phase) break;
      }
    }
  }

  /**
   * Start one debate seat. A refused start is recorded as that seat's failed
   * contribution rather than retried forever: the round must resolve, and the
   * critics and integrator are told which seat is missing.
   */
  private async startPlanDebateSeat(round: number, start: PlanDebateStart): Promise<void> {
    const toolCallId = randomUUID();
    this.pendingPlanDebateStarts += 1;
    try {
      // Read the round again: the brief is built from the drafts that have
      // landed by now, not from the ones that had landed before the await.
      const run = this.planDebateRuns.get(round);
      if (!run) return;
      const outcome = await this.startDelegation({
        ownerDelegationId: null,
        toolCallId,
        params: {
          agent: start.role,
          task: planDebateBrief(run, start),
          description: planDebateLabel(start),
        },
        planDebate: {
          phase: start.phase,
          round: run.round,
          role: start.role,
          seat: start.seat ?? 1,
        },
      });
      if (outcome.ok) {
        // The round can close while this start is in flight. A seat that lands
        // after that belongs to no round: it is stopped here instead of being
        // left producing tokens nothing will ever read or advance again.
        if (!this.planDebateRuns.has(round)) {
          for (const record of this.delegations.ownedBy(null)) {
            if (record.parentToolCallId !== toolCallId) continue;
            if (record.status !== "running") continue;
            record.stopRequested = true;
            record.abort();
          }
        }
        return;
      }
      process.stderr.write(
        `[agent-runtime] plan debate seat could not start (session=${this.sessionId} round=${round} phase=${start.phase} role=${start.role}): ${outcome.message}\n`,
      );
      this.failPlanDebateSeat(round, start, outcome.message);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(
        `[agent-runtime] plan debate seat failed to start (session=${this.sessionId} round=${round} phase=${start.phase} role=${start.role}): ${message}\n`,
      );
      this.failPlanDebateSeat(round, start, message);
    } finally {
      this.pendingPlanDebateStarts -= 1;
      this.refreshDelegationWait();
    }
  }

  /**
   * Record one seat as failed on the live round, so its phase can still close.
   *
   * A seat that never started has no delegate and leaves no artifact; one the
   * watchdog retired did settle in the round, so its failure is written beside
   * the other seats of that phase.
   */
  private failPlanDebateSeat(round: number, start: PlanDebateStart, message: string): void {
    this.disarmPlanDebateWatchdog(round, start);
    const seat = start.seat ?? 1;
    const delegation = this.delegations
      .ownedBy(null)
      .find((record) => {
        const tag = record.planDebate;
        return (
          tag !== undefined &&
          tag.round === round &&
          tag.phase === start.phase &&
          tag.role === start.role &&
          tag.seat === seat
        );
      });
    let requirement = "";
    const settled = this.updatePlanDebateRun(round, (run) => {
      requirement = run.requirement;
      return planDebateRecordSettlement(run, {
        phase: start.phase,
        role: start.role,
        seat,
        outcome: "failed",
        report: "",
        error: message,
      });
    });
    if (!settled || !delegation) return;
    const settledContribution =
      settled && start.phase === "draft"
        ? settled.drafts[planDebateSeatHandle({ role: start.role, seat })]
        : settled && start.phase === "critique"
          ? settled.critiques[planDebateSeatHandle({ role: start.role, seat })]
          : settled?.integrate;
    const parsedSynthesis = planDebateParsedSynthesis(settledContribution);
    this.persistPlanDebateSeat({
      round,
      requirement,
      phase: start.phase,
      role: start.role,
      seat,
      outcome: "failed",
      delegationId: delegation.delegationId,
      report: "",
      error: message,
      ...(delegation.startedAt ? { startedAt: delegation.startedAt } : {}),
      ...(delegation.completedAt ? { completedAt: delegation.completedAt } : {}),
      ...(parsedSynthesis ? { parsedSynthesis } : {}),
      roundEnded: settled.stage === "failed" || settled.stage === "done",
      ...(settled.failure ? { failure: settled.failure } : {}),
    });
  }

  /** One watchdog key: a seat is one phase of one round, peers included. */
  private planDebateSeatKey(round: number, start: PlanDebateStart): string {
    return `${round}:${start.phase}:${start.role}:${start.seat ?? 1}`;
  }

  /** Start a seat's clock, and the sweep that acts on it. */
  private armPlanDebateWatchdog(round: number, start: PlanDebateStart): void {
    this.planDebateSeatDeadlines.set(this.planDebateSeatKey(round, start), {
      round,
      start,
      deadline: Date.now() + PLAN_DEBATE_SEAT_WATCHDOG_MS,
    });
    this.startPlanDebateWatchdog();
  }

  /** The seat answered or could not start: it owes the watchdog nothing. */
  private disarmPlanDebateWatchdog(round: number, start: PlanDebateStart): void {
    if (this.planDebateSeatDeadlines.delete(this.planDebateSeatKey(round, start))) {
      if (this.planDebateSeatDeadlines.size === 0) this.stopPlanDebateWatchdog();
    }
  }

  private startPlanDebateWatchdog(): void {
    if (this.planDebateWatchdog !== undefined || this.disposed) return;
    const timer = setInterval(() => this.sweepPlanDebateWatchdog(), PLAN_DEBATE_WATCHDOG_POLL_MS);
    // A watchdog must never be the reason the process stays alive.
    (timer as { unref?: () => void }).unref?.();
    this.planDebateWatchdog = timer;
  }

  private stopPlanDebateWatchdog(): void {
    if (this.planDebateWatchdog === undefined) return;
    clearInterval(this.planDebateWatchdog);
    this.planDebateWatchdog = undefined;
  }

  /**
   * Retire every seat whose delegate never settled.
   *
   * The alternative is what the user saw: one wedged seat holds its phase open,
   * `评审中` never leaves `进行中`, and the round is still waiting when the
   * session ends. A seat past its bound is marked failed — once, with one log
   * line — its delegate is aborted so it cannot keep spending behind a round
   * that already went on without it, and the round continues with what did come
   * back, exactly as a refused start does.
   */
  private sweepPlanDebateWatchdog(now = Date.now()): void {
    if (this.disposed || this.runCancelled || this.turnHadError) return;
    let wedged = 0;
    for (const [key, entry] of [...this.planDebateSeatDeadlines]) {
      if (entry.deadline > now) continue;
      // Drop the clock first, so one wedged seat is logged and retired once.
      this.planDebateSeatDeadlines.delete(key);
      if (!this.planDebateRuns.has(entry.round)) continue;
      wedged += 1;
      const minutes = Math.round(PLAN_DEBATE_SEAT_WATCHDOG_MS / 60_000);
      process.stderr.write(
        `[agent-runtime] plan debate seat never settled, retiring it (session=${this.sessionId} round=${entry.round} phase=${entry.start.phase} role=${entry.start.role} seat=${entry.start.seat ?? 1} waited=${minutes}m)\n`,
      );
      this.failPlanDebateSeat(
        entry.round,
        entry.start,
        `The ${entry.start.phase} seat did not settle within ${minutes} minutes and was retired. Round ${entry.round} continued without it.`,
      );
      this.abortPlanDebateSeatDelegation(entry.round, entry.start);
    }
    if (this.planDebateSeatDeadlines.size === 0) this.stopPlanDebateWatchdog();
    if (wedged > 0) void this.queuePlanDebateAdvance();
  }

  /** Abort the delegate behind one seat, so a retired seat stops spending. */
  private abortPlanDebateSeatDelegation(round: number, start: PlanDebateStart): void {
    const seat = start.seat ?? 1;
    for (const record of this.delegations.ownedBy(null)) {
      const tag = record.planDebate;
      if (record.status !== "running" || !tag) continue;
      if (tag.round !== round || tag.phase !== start.phase) continue;
      if (tag.role !== start.role || tag.seat !== seat) continue;
      record.abort();
    }
  }

  /**
   * A stopped, abandoned or errored turn ends any debate in flight.
   *
   * The driver is dropped rather than resumed: a half-started round is waiting
   * on delegates that were aborted, so continuing it would start a phase whose
   * input never arrived. The transcript rows of every phase stay as history,
   * and a later PlanDebate opens a fresh round.
   *
   * Closing the round means all of it: its seats stop spending, its clocks stop
   * ticking, and nothing writes it back. That last part is what makes the next
   * debate possible — a round a start in flight re-inserced after this method
   * cleared it stayed "live" forever and every later round was refused as
   * `alreadyRunning` (the `重新辩论` refusal after an abort).
   */
  private abandonPlanDebates(): void {
    this.stopPlanDebateWatchdog();
    this.planDebateSeatDeadlines.clear();
    if (this.planDebateRuns.size === 0 && this.planDebateNotices.length === 0) return;
    const rounds = [...this.planDebateRuns.keys()];
    process.stderr.write(
      `[agent-runtime] plan debate dropped (session=${this.sessionId} rounds=${rounds.join(",")})\n`,
    );
    // The round will never advance again, so its seats must stop spending.
    for (const round of rounds) {
      for (const record of this.delegations.ownedBy(null)) {
        if (record.status === "running" && record.planDebate?.round === round) record.abort();
      }
    }
    this.planDebateRuns.clear();
    this.planDebateNotices.length = 0;
  }
  private publishDelegationSettlement(record: DelegationRecord): void {
    if (!record.taskMessage) return;
    const original = record.taskMessage.toolResult;
    const details = isRecord(original) && isRecord(original.details) ? original.details : undefined;
    if (record.status === "running" && details?.modelId === record.modelId && details?.thinkingLevel === record.thinkingLevel) return;
    this.emit(
      {
        type: "message_end",
        message: settledDelegationMessage(record.taskMessage, delegationSummary(record)),
      },
      record.taskTurnId,
    );
  }

  /**
   * Parent fatal error: abort leftover delegates so the session can go idle
   * and Continue is not rejected as `AGENT_BUSY` (D352).
   */
  private terminateParentTurn(): void {
    this.turnHadError = true;
    this.acceptingSteering = false;
    this.steeringWaitAbort?.abort();
    this.retainPendingSteering();
    this.delegations.abortRunning(!this.runCancelled && !this.disposed);
    this.abandonPlanDebates();
    this.delegationWaitTargets = undefined;
    this.clearAgentActivity();
  }

  /** D328 keeps the turn open on parent idle, not on a fatal parent error. */
  private keepTurnOpenForDelegates(): boolean {
    return (
      (this.delegations.ownedBy(null).some((record) => record.status === "running") ||
        this.delegations.pendingCurrentTurn(this.turnEpoch).length > 0 ||
        // A reserved gate or debate start has no record yet; the round still
        // owns it.
        this.pendingGateStarts > 0 ||
        this.pendingPlanDebateStarts > 0) &&
      !this.runCancelled &&
      !this.turnHadError
    );
  }

  private noteDelegationActivity(
    record: DelegationRecord,
    envelope: AgentEventEnvelope,
  ): void {
    record.lastActivityAt = Date.now();
    const event = envelope.event;
    if (event.type === "turn_start") {
      record.turns += 1;
      this.touchDelegationPhase(record, "waiting-model");
      return;
    }
    if (event.type === "tool_start") {
      record.toolCalls += 1;
      this.touchDelegationPhase(record, "tool", event.toolName);
      // The row a later `resume` replays needs the call's arguments, and
      // `tool_end` carries only the result (ADR 0279 §3).
      this.delegateToolCalls.set(event.toolCallId, {
        name: event.toolName,
        args: (envelope.event as ToolStartEvent).args,
      });
      (record.pendingToolCallIds ??= new Set()).add(event.toolCallId);
      return;
    }
    if (event.type === "tool_end") {
      this.touchDelegationPhase(record, "waiting-model");
      this.appendDelegationRow(record, envelope, this.toolRowFromEnvelope(envelope));
      if (this.delegateToolCalls.get(event.toolCallId)?.name === SUBAGENT_TOOL_NAME && isRecord(event.result)) {
        const details = event.result.details;
        if (isRecord(details) && typeof details.delegationId === "string") {
          const nested = this.delegations.get(details.delegationId);
          if (
            nested?.ownerDelegationId === record.delegationId &&
            nested.parentToolCallId === event.toolCallId
          ) {
            // The nested Task row keeps the owning L1 call's lineage even
            // though its details describe the newly started L2 record. Its id
            // must match Main's tool_end row so settlement replaces, not duplicates.
            nested.taskMessage = {
              ...this.toolRowFromEnvelope(envelope),
              id: event.toolCallId,
            };
            this.publishDelegationSettlement(nested);
          }
        }
      }
      // The call is finished; its arguments are no longer needed.
      this.delegateToolCalls.delete(event.toolCallId);
      record.pendingToolCallIds?.delete(event.toolCallId);
      return;
    }
    if (
      event.type === "message_end" &&
      (event.message.role === "assistant" || event.message.role === "user")
    ) {
      this.appendDelegationRow(record, envelope, event.message);
    }
    if (
      (event.type === "message_start" || event.type === "message_update") &&
      event.message.role === "assistant"
    ) {
      const thinking = Boolean(
        event.message.thinking?.trim() ||
          (event.type === "message_update" && event.deltaThinking),
      );
      const text = Boolean(
        event.message.content?.trim() ||
          (event.type === "message_update" && event.deltaText),
      );
      if (thinking && !text) this.touchDelegationPhase(record, "thinking");
    }
  }

  /**
   * Keep `transcriptHistory` current with what a delegate produced, so a later
   * `Task.resume` in the same session replays the chain without waiting on
   * persistence (ADR 0276). A retried stream reuses the row id and appends once.
   */
  private appendDelegationRow(
    record: DelegationRecord,
    envelope: AgentEventEnvelope,
    row: UiMessage,
  ): void {
    const tagged: UiMessage = {
      ...row,
      parentToolCallId: envelope.parentToolCallId ?? row.parentToolCallId,
      nestedParentToolCallId: envelope.nestedParentToolCallId ?? row.nestedParentToolCallId,
      agentName: envelope.agentName ?? row.agentName,
    };
    const key =
      tagged.role === "tool"
        ? `tool:${tagged.toolCallId ?? ""}`
        : `message:${tagged.id ?? ""}`;
    if (key.endsWith(":")) return;
    if (this.appendedDelegationRowIds.has(key)) return;
    this.appendedDelegationRowIds.add(key);
    this.transcriptHistory.push(tagged);
    if (tagged.role === "tool" && isReadOnlyToolName(tagged.toolName ?? "")) {
      const { files, lineCount } = extractReadFiles([tagged]);
      this.delegationChains.noteReads(record.delegateSessionId, files, lineCount);
    }
  }

  private toolRowFromEnvelope(envelope: AgentEventEnvelope): UiMessage {
    const event = envelope.event as ToolEndEvent;
    const call = this.delegateToolCalls.get(event.toolCallId);
    const ts = new Date(envelope.ts ?? Date.now()).toISOString();
    return {
      id: `delegate-tool-${event.toolCallId}`,
      role: "tool",
      content: "",
      createdAt: ts,
      toolCompletedAt: ts,
      toolCallId: event.toolCallId,
      toolName: call?.name ?? "",
      toolArgs: call?.args,
      toolResult: event.result,
      toolStatus: event.isError ? "error" : "success",
      isError: Boolean(event.isError),
      parentToolCallId: envelope.parentToolCallId,
      nestedParentToolCallId: envelope.nestedParentToolCallId,
      agentName: envelope.agentName,
    };
  }

  private touchDelegationPhase(
    record: DelegationRecord,
    phase: AgentActivityAgentPhase,
    toolName?: string,
  ): void {
    const nextTool = toolName ?? record.lastToolName;
    if (record.lastPhase === phase && record.lastToolName === nextTool) return;
    record.lastPhase = phase;
    if (toolName) record.lastToolName = toolName;
    this.refreshDelegationWait();
  }

  private beginDelegationWait(targets: DelegationRecord[]): void {
    const running = targets.filter((record) => record.status === "running");
    if (running.length === 0) return;
    this.delegationWaitTargets = targets;
    const since =
      this.agentActivity?.phase === "waiting-subagents"
        ? this.agentActivity.since
        : Date.now();
    this.setAgentActivity(waitingSubagentsActivity(targets, since));
  }

  private refreshDelegationWait(): void {
    if (
      !this.delegationWaitTargets ||
      this.agentActivity?.phase !== "waiting-subagents"
    ) {
      return;
    }
    const running = this.delegationWaitTargets.filter(
      (record) => record.status === "running",
    );
    if (running.length === 0) return;
    this.setAgentActivity(
      waitingSubagentsActivity(
        this.delegationWaitTargets,
        this.agentActivity.since,
      ),
    );
  }

  private endDelegationWait(): void {
    this.delegationWaitTargets = undefined;
    if (this.agentActivity?.phase === "waiting-subagents") {
      this.clearAgentActivity();
    }
  }

  /**
   * Keep the parent turn open until running delegates finish, then feed their
   * reports back so the main agent can continue (D328). User Stop / dispose
   * set `runCancelled` and abort the delegates instead. A parent fatal error
   * aborts leftover delegates and returns without a resume prompt (D352).
   */
  private async resumeAfterDelegations(): Promise<void> {
    if (this.disposed || this.runCancelled || this.turnHadError) {
      if (this.turnHadError) this.terminateParentTurn();
      return;
    }
    const epoch = this.turnEpoch;
    while (
      !this.disposed &&
      !this.runCancelled &&
      !this.turnHadError &&
      epoch === this.turnEpoch &&
      this.delegations.pendingCurrentTurn(this.turnEpoch).length > 0
    ) {
      const targets = this.delegations.pendingCurrentTurn(this.turnEpoch);
      this.beginDelegationWait(targets);
      const waitAbort = new AbortController();
      this.steeringWaitAbort = waitAbort;
      try {
        if (!this.pendingSteering.size) {
          await this.waitForDelegations(targets, targets.length, null, waitAbort.signal);
        }
      } finally {
        if (this.steeringWaitAbort === waitAbort) this.steeringWaitAbort = undefined;
        this.endDelegationWait();
      }
      if (this.pendingSteering.size && !this.runCancelled && !this.turnHadError) {
        await this.waitForIdleAndSteering();
        if (!(await this.runPendingRecoveries())) return;
        continue;
      }
      if (
        this.disposed ||
        this.runCancelled ||
        this.turnHadError ||
        epoch !== this.turnEpoch
      ) {
        if (this.turnHadError) this.terminateParentTurn();
        return;
      }
      const settled = targets.filter(
        (record) => record.status !== "running" && !record.reportDelivered,
      );
      if (settled.length === 0) return;
      const results = settled.map((record) => ({
        delegationId: record.delegationId,
        agent: record.agentName,
        status: record.status,
        report:
          record.result?.report ?? `(${record.status} without a report)`,
      }));
      const still = this.delegations.currentTurn(this.turnEpoch);
      const heartbeat =
        still.length > 0
          ? `Still running:\n${still.map(formatDelegationHeartbeat).join("\n")}`
          : "";
      const formatted = formatDelegationResults(results);
      for (const record of settled) {
        if (formatted.includedDelegationIds.has(record.delegationId)) {
          record.reportDelivered = true;
        }
      }
      // A debate that ended without a plan is a typed failure with nothing to
      // merge, so it travels with the reports the parent turn already reads.
      const debateNotices = this.planDebateNotices.splice(0);
      const text = [
        DELEGATION_RESUME_PROMPT,
        ...debateNotices,
        formatted.text,
        heartbeat,
      ]
        .filter((part) => part.trim())
        .join("\n\n");
      this.requestStartedAt = Date.now();
      await this.agent.prompt(text);
      await this.waitForIdleAndSteering();
      if (!(await this.runPendingRecoveries())) return;
      if (this.turnHadError || epoch !== this.turnEpoch) {
        if (this.turnHadError) this.terminateParentTurn();
        return;
      }
    }
  }

  /** `TaskWait`: converge on running delegations (ADR 0089). */
  private buildSubagentWaitTool(
    ownerDelegationId: string | null = null,
  ): AgentTool {
    return {
      name: SUBAGENT_WAIT_TOOL_NAME,
      label: "Task Wait",
      description:
        "Wait for one or more subagents started by Task and return their reports. `delegationIds` defaults to every running subagent; use mode \"any\" with `minCompleted` to converge as soon as the first (or first N) finish. Settled delegations return immediately, so re-reading a report by id is cheap. New user input interrupts the wait without canceling delegates; handle it before waiting again. A wait timeout is not a failure: unfinished delegates keep working and the runtime delivers their reports when they finish.",
      parameters: Type.Object({
        delegationIds: Type.Optional(
          Type.Array(
            Type.String({ description: "Delegation ids returned by Task." }),
            { description: "Defaults to all running subagents." },
          ),
        ),
        mode: Type.Optional(
          Type.Union([Type.Literal("all"), Type.Literal("any")], {
            description: "Wait for every target (all) or the first to finish (any).",
          }),
        ),
        minCompleted: Type.Optional(
          Type.Number({
            minimum: 1,
            description: "With mode \"any\": wait until at least this many finished.",
          }),
        ),
        timeoutSeconds: Type.Optional(
          Type.Number({
            minimum: 1,
            maximum: TASKWAIT_MAX_TIMEOUT_SECONDS,
            description: `Max seconds to wait; defaults to ${TASKWAIT_DEFAULT_TIMEOUT_SECONDS}.`,
          }),
        ),
      }),
      executionMode: "sequential",
      execute: async (_toolCallId, params, signal) => {
        const ids =
          isRecord(params) && Array.isArray(params.delegationIds)
            ? params.delegationIds.map(String)
            : [];
        const mode = isRecord(params) && params.mode === "any" ? "any" : "all";
        const minCompleted =
          isRecord(params) && typeof params.minCompleted === "number"
            ? Math.max(1, Math.floor(params.minCompleted))
            : 1;
        const timeoutSeconds =
          isRecord(params) && typeof params.timeoutSeconds === "number"
            ? Math.min(
                Math.max(1, Math.floor(params.timeoutSeconds)),
                TASKWAIT_MAX_TIMEOUT_SECONDS,
              )
            : TASKWAIT_DEFAULT_TIMEOUT_SECONDS;

        const targets = ids.length
          ? ids
              .map((id) => this.delegations.get(id))
              .filter(
                (record): record is DelegationRecord =>
                  record !== undefined &&
                  record.ownerDelegationId === ownerDelegationId,
              )
          : this.delegations
              .ownedBy(ownerDelegationId)
              .filter((record) => record.status === "running");
        if (targets.length === 0) {
          const text = ids.length
            ? "None of the requested delegation ids exist in this session. Call TaskList to see them."
            : "No subagents are currently running.";
          return {
            content: [{ type: "text", text }],
            details: { delegations: [] },
          };
        }
        const unknownIds = ids.filter(
          (id) => this.delegations.get(id)?.ownerDelegationId !== ownerDelegationId,
        );
        const targetCompleted =
          mode === "all"
            ? targets.length
            : Math.min(Math.max(minCompleted, 1), targets.length);
        const deadline = Date.now() + timeoutSeconds * 1000;
        this.beginDelegationWait(targets);
        const waitAbort = new AbortController();
        this.steeringWaitAbort = waitAbort;
        let timedOut = false;
        try {
          if (!this.pendingSteering.size) {
            timedOut = await this.waitForDelegations(
              targets,
              targetCompleted,
              deadline,
              signal ? AbortSignal.any([signal, waitAbort.signal]) : waitAbort.signal,
            );
          }
        } finally {
          if (this.steeringWaitAbort === waitAbort) this.steeringWaitAbort = undefined;
          this.endDelegationWait();
        }
        const interrupted = this.pendingSteering.size > 0 && !signal?.aborted &&
          !this.runCancelled && !this.disposed && !this.turnHadError;
        // A settled report included in this bounded result reached the parent;
        // the idle resume must not deliver it a second time. Omitted reports
        // stay pending so the idle resume can deliver them later. Running
        // delegates keep their shot: a timeout or early `any` convergence has
        // not consumed it.
        const results = targets.map((record) => ({
          delegationId: record.delegationId,
          depth: record.depth,
          ownerDelegationId: record.ownerDelegationId,
          agent: record.agentName,
          status: record.status,
          modelId: record.modelId,
          thinkingLevel: record.thinkingLevel,
          startedAt: record.startedAt,
          ...(record.completedAt ? { completedAt: record.completedAt } : {}),
          ...(record.result?.error ? { error: record.result.error } : {}),
          ...(record.result?.scratchReportPath
            ? { scratchReportPath: record.result.scratchReportPath }
            : {}),
          report:
            record.status === "running"
              ? formatDelegationHeartbeat(record)
              : (record.result?.report ?? `(${record.status} without a report)`),
        }));
        const note = interrupted
          ? "Interrupted by new user input. Unfinished subagents keep working; handle the user's message before waiting again."
          : timedOut
            ? `Still running after ${timeoutSeconds}s: ${results.filter((r) => r.status !== "running").length}/${targets.length} finished. This is not a failure — unfinished delegates keep working and the runtime will deliver their reports when they finish. Call TaskStop only to cancel.\n${targets
                .filter((record) => record.status === "running")
                .map(formatDelegationHeartbeat)
                .join("\n")}`
            : mode === "any"
              ? `Converged after ${results.filter((r) => r.status !== "running").length} of ${targets.length} finished.`
              : undefined;
        const unknownNote =
          unknownIds.length > 0
            ? `Unknown delegation ids (not found in this session): ${unknownIds.join(", ")}.`
            : undefined;
        const formatted = formatDelegationResults(
          results,
          [note, unknownNote].filter(Boolean).join("\n") || undefined,
        );
        for (const record of targets) {
          if (
            record.status !== "running" &&
            formatted.includedDelegationIds.has(record.delegationId)
          ) {
            record.reportDelivered = true;
          }
        }
        return {
          content: [
            {
              type: "text",
              text: formatted.text,
            },
          ],
          details: {
            status: interrupted ? "interrupted" : timedOut ? "timeout" : "completed",
            ...(unknownIds.length ? { unknownIds } : {}),
            delegations: results,
          },
        };
      },
    };
  }

  /**
   * Resolve once `targetCompleted` of the targets are settled, or the deadline
   * passes, or the calling run aborts. Returns true on timeout/abort.
   * `deadline` null waits until they settle (D328 auto-resume).
   */
  private waitForDelegations(
    targets: DelegationRecord[],
    targetCompleted: number,
    deadline: number | null,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const settledCount = () =>
      targets.filter((record) => record.status !== "running").length;
    if (settledCount() >= targetCompleted) return Promise.resolve(false);
    if (signal?.aborted) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let done = false;
      const finish = (timedOut: boolean) => {
        if (done) return;
        done = true;
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(timedOut);
      };
      const check = () => {
        if (settledCount() >= targetCompleted) finish(false);
      };
      for (const record of targets) {
        if (record.status === "running") {
          record.completion.then(check);
        }
      }
      const onAbort = () => finish(true);
      signal?.addEventListener("abort", onAbort, { once: true });
      const timer =
        deadline === null
          ? undefined
          : setTimeout(() => finish(true), Math.max(0, deadline - Date.now()));
    });
  }

  /** `TaskList`: report on the session's delegations (ADR 0089). */
  private buildSubagentListTool(
    ownerDelegationId: string | null = null,
  ): AgentTool {
    return {
      name: SUBAGENT_LIST_TOOL_NAME,
      label: "Task List",
      description:
        ownerDelegationId === null
          ? "List the subagents started by Task in this session with their status, plus the subagent sessions that `Task(resume: ...)` can continue. Use it to check progress without waiting, to find a resumable delegation id, or before TaskStop to choose what to stop."
          : "List the immediate child subagents started by this delegate with their status. Use it to check progress without waiting or before TaskStop to choose what to stop.",
      parameters: Type.Object({}),
      executionMode: "sequential",
      execute: async () => {
        const delegations = this.delegations.ownedBy(ownerDelegationId).sort(
          (left, right) => left.startedAt - right.startedAt,
        );
        // Resumability is reported here rather than in the system prompt
        // (ADR 0337): the list changes on every settlement, and rewriting the
        // instructions mid-session invalidates the provider's cached request
        // prefix. A result the model reads on demand costs nothing otherwise.
        const runningDelegationIds = this.runningDelegationIds(ownerDelegationId);
        const resumable = ownerDelegationId === null
          ? this.delegationChains.resumableList({ runningDelegationIds })
          : [];
        const text = [
          delegations.length === 0
            ? "No subagents have been started in this session."
            : delegations
                .map((record) => `- ${formatDelegationHeartbeat(record)}`)
                .join("\n"),
          ownerDelegationId === null
            ? this.delegationChains.resumableBlock({ runningDelegationIds })
            : "",
        ]
          .filter((part) => part.trim())
          .join("\n\n");
        return {
          content: [{ type: "text", text }],
          details: {
            delegations: delegations.map(delegationSummary),
            resumable: resumable.map((chain) => ({
              agent: chain.agentName,
              delegationId: chain.latestDelegationId,
              objective: chain.latestObjective,
              ...listedReadFiles(chain.readFiles),
            })),
          },
        };
      },
    };
  }

  /** User-facing cancellation stays unscoped and accepts any depth id. */
  async stopSubagents(ids: string[] = []) {
    return this.stopDelegationsInScope(ids);
  }

  /** Stop selected records and their descendants without crossing the id scope. */
  private async stopDelegationsInScope(
    ids: string[],
    ownerDelegationId?: string | null,
  ) {
    const candidates = ownerDelegationId === undefined
      ? this.delegations.all()
      : this.delegations.ownedBy(ownerDelegationId);
    const selected = ids.length
      ? [...new Set(ids)]
          .map((id) =>
            candidates.find((record) => record.delegationId === id),
          )
          .filter(
            (record): record is DelegationRecord => record !== undefined,
          )
      : candidates.filter((record) => record.status === "running");
    const targetById = new Map<string, DelegationRecord>();
    for (const record of selected) {
      for (const target of this.delegations.subtree(record.delegationId)) {
        if (target.status === "running" && !targetById.has(target.delegationId)) {
          targetById.set(target.delegationId, target);
        }
      }
    }
    const targets = [...targetById.values()];
    for (const record of targets) {
      record.stopRequested = true;
      record.abort();
    }
    // Cancellation is cooperative: bound the wait so a worker that ignores
    // abort cannot wedge the caller. Still-running workers are
    // explicitly returned as pending, never mislabeled as stopped.
    let stopTimeout: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all(targets.map((record) => record.completion)),
      new Promise<void>((resolve) => {
        stopTimeout = setTimeout(resolve, DELEGATION_CANCELLATION_WAIT_MS);
      }),
    ]);
    if (stopTimeout !== undefined) clearTimeout(stopTimeout);
    const pending = targets.filter((record) => record.status === "running");
    const stopped = targets.filter((record) => record.status === "stopped");
    const settled = targets.filter(
      (record) => record.status !== "running" && record.status !== "stopped",
    );
    const text =
      targets.length === 0
        ? "No matching running subagents to stop."
        : pending.length > 0
          ? `Cancellation requested for ${targets.length} subagent${targets.length === 1 ? "" : "s"}; ${pending.length} have not confirmed termination and remain running.`
          : settled.length > 0
            ? `Cancellation settled for ${targets.length} subagent${targets.length === 1 ? "" : "s"}: ${stopped.length} stopped and ${settled.length} had already finished.`
            : `Stopped ${stopped.length} subagent${stopped.length === 1 ? "" : "s"}.`;
    return {
      content: [{ type: "text" as const, text }],
      details: {
        stopped: stopped.map(delegationSummary),
        ...(pending.length > 0
          ? { stopPending: pending.map(delegationSummary) }
          : {}),
        ...(settled.length > 0
          ? { settled: settled.map(delegationSummary) }
          : {}),
      },
    };
  }

  /** `TaskStop`: stop running delegations (ADR 0089). */
  private buildSubagentStopTool(
    ownerDelegationId: string | null = null,
  ): AgentTool {
    return {
      name: SUBAGENT_STOP_TOOL_NAME,
      label: "Task Stop",
      description:
        "Request cancellation for one or more running subagents. `delegationIds` defaults to every running subagent. A subagent is reported as stopped only after it confirms termination; an unresponsive subagent remains running.",
      parameters: Type.Object({
        delegationIds: Type.Optional(
          Type.Array(
            Type.String({ description: "Delegation ids returned by Task." }),
            { description: "Defaults to all running subagents." },
          ),
        ),
      }),
      executionMode: "sequential",
      execute: async (_toolCallId, params) => {
        const ids =
          isRecord(params) && Array.isArray(params.delegationIds)
            ? params.delegationIds.map(String)
            : [];
        return this.stopDelegationsInScope(ids, ownerDelegationId);
      },
    };
  }

  private selectedMcpTools(input: string | RuntimePrompt): string[] {
    return resolveMcpToolSelection(
      typeof input === "string" ? undefined : input.mcpServerIds,
      this.pluginTools,
      name => this.toolCatalog.has(name) && this.isToolAllowedInMode(name),
      typeof input === "string" ? undefined : input.mcpToolNames,
    );
  }

  private activateDeferredTools(names: readonly string[]): string[] {
    const activated = names.filter(name => this.deferredToolNames.has(name)
      && !this.activeDeferredToolNames.has(name));
    for (const name of activated) this.activeDeferredToolNames.add(name);
    return activated;
  }

  private findDeferredTools(query: string): string[] {
    const candidates = [...this.deferredToolNames].map((name) => ({
      name,
      description: this.toolCatalog.get(name)?.description ?? "",
    }));
    return rankToolSearch(query, candidates).slice(0, 4);
  }

  private resetDeferredToolsForPrompt(): void {
    // Sticky activation (#1225): on-demand tools stay active for the whole
    // session instead of being reset at every prompt. A context-only restore
    // drops the activation whenever the announcing rows fall out of the window
    // (compaction, long turns), and the next direct call then fails with
    // "Tool <name> not found" at name resolution — the intermittent 0 ms
    // rejection on Windows. `rebuildToolCatalog` still prunes names that left
    // the catalog (mode switches, extension reloads), so the set cannot
    // outlive the tools it names.
    this.restoreDeferredToolsFromContext();
    this.setAgentTools(this.activeTools());
  }

  /**
   * Re-activates the on-demand tools whose successful activation the model
   * can still see. The context keeps every ToolSearch result that announced
   * "Activated on-demand tools: X" and every result X itself produced, so
   * starting a turn with an empty set while those rows remain leaves the
   * model calling tools that are missing from the schema (#225). Only
   * successful results count, and only for names still in the deferred
   * catalog, which `rebuildToolCatalog` already limits to the current mode.
   */
  private restoreDeferredToolsFromContext(): void {
    if (this.deferredToolNames.size === 0) return;
    if (this.trackToolActivation && this.activationHydrated) return;
    const { messages } = this.liveSessionContext();
    const restored = this.declarationPolicy && restoredToolActivation(messages, this.declarationPolicy.key);
    if (restored !== undefined) {
      this.trackToolActivation = true;
      for (const name of restored.active) {
        if (this.deferredToolNames.has(name)) this.activeDeferredToolNames.add(name);
      }
    }
    this.activationHydrated = true;
    const lastSystem = restored ? restored.replayFrom - 1 : messages.map((message) => message.role).lastIndexOf("system");
    if (!restored && lastSystem >= 0) {
      for (const tool of getCurrentTools(messages)) {
        if (this.deferredToolNames.has(tool.name)) this.activeDeferredToolNames.add(tool.name);
      }
    }
    // Legacy histories lack declarations. For current histories, only results
    // after the last declaration can represent an activation not yet declared.
    for (const message of messages.slice(lastSystem + 1)) {
      if (restored && (message.role !== "toolResult" || message.toolName !== TOOL_SEARCH_NAME)) continue;
      if (message.role !== "toolResult" || message.isError) continue;
      if (isMissingToolResultPlaceholder(message.content)) continue;
      const names =
        message.toolName === TOOL_SEARCH_NAME
          ? toolSearchActivatedNames(
              message.details,
              (message as unknown as { addedToolNames?: unknown }).addedToolNames,
            )
          : [message.toolName];
      for (const name of names) {
        if (this.deferredToolNames.has(name)) {
          this.activeDeferredToolNames.add(name);
        }
      }
    }
  }

  private buildSubmitTool(kind: ProposalKind): AgentTool {
    const name = SUBMIT_TOOL_NAMES[kind];
    return {
      name,
      label: kind === "plan" ? "Submit plan" : "Submit goal",
      description:
        kind === "plan"
          ? "Submit one new complete Markdown implementation plan for user approval. Prior submissions are immutable historical checkpoints; after a rejected, expired, or interrupted approval, revise the plan and submit a new full snapshot in this turn. Do not use this until the plan is concrete."
          : "Submit one new complete Markdown goal contract for user approval: the outcome to reach, the acceptance criteria that prove it, and the boundaries you must not cross. Prior submissions are immutable historical checkpoints; after a rejected, expired, or interrupted approval, revise the contract and submit a new full snapshot in this turn. Do not use this until the goal is unambiguous and every criterion is checkable.",
      parameters: Type.Object({
        title: Type.String({
          description:
            kind === "plan"
              ? "A concise title for the implementation plan."
              : "A concise title naming the goal.",
        }),
        markdown: Type.String({
          description:
            kind === "plan"
              ? "The exact Markdown implementation plan, including files, behavior, and validation."
              : "The exact Markdown goal contract, with a Goal section, an Acceptance criteria section of objectively checkable items, and a Boundaries section. Describe outcomes, not implementation steps.",
        }),
        question: Type.String({
          description:
            kind === "plan"
              ? "The question or decision the user should answer when approving this plan."
              : "The question or decision the user should answer when approving this goal contract.",
        }),
      }),
      executionMode: "sequential",
      execute: async (toolCallId, params) => {
        const title =
          isRecord(params) && typeof params.title === "string"
            ? params.title.trim()
            : "";
        const markdown =
          isRecord(params) && typeof params.markdown === "string"
            ? params.markdown
            : "";
        const question =
          isRecord(params) && typeof params.question === "string"
            ? params.question.trim()
            : "";
        if (!title || !markdown.trim() || !question) {
          return {
            content: [
              {
                type: "text",
                text: `${name} requires non-empty title, markdown, and question.`,
              },
            ],
            details: { errorCode: "PLAN_INVALID_ARGUMENT" },
            isError: true,
          };
        }
        let result: { status?: string; proposal?: PlanProposal };
        try {
          result = await this.host.call("plans.submit", {
            sessionId: this.sessionId,
            // This is the durable host turn ID passed into the runtime for the
            // current prompt, not a newly generated provider-side identifier.
            turnId: this.turnId,
            toolCallId,
            kind,
            title,
            markdown,
            question,
          });
        } catch (error) {
          const recovery = planWorkspaceRequiredResult(error);
          if (recovery) return recovery;
          const errorCode =
            (error as { data?: { errorCode?: string } })?.data?.errorCode ??
            "PLAN_SUBMIT_FAILED";
          return {
            content: [
              {
                type: "text",
                text: `${modeLabel(kind)} submission failed: ${errorCode}`,
              },
            ],
            details: { errorCode },
            isError: true,
            terminate: true,
          };
        }

        const proposal = result.proposal;
        if (
          result.status !== "pending" ||
          !proposal ||
          typeof proposal.id !== "string" ||
          !proposal.artifact ||
          typeof proposal.artifact.relativePath !== "string" ||
          typeof proposal.artifact.sha256 !== "string" ||
          typeof proposal.artifact.sizeBytes !== "number"
        ) {
          return {
            content: [
              {
                type: "text",
                text: `${modeLabel(kind)} submission returned an invalid proposal.`,
              },
            ],
            details: { errorCode: "PLAN_SUBMIT_FAILED" },
            isError: true,
            terminate: true,
          };
        }

        this.setPlanningState("awaiting_approval", {
          kind,
          proposalId: proposal.id,
          title: proposal.title || title,
          markdown: proposal.markdown || markdown,
          question: proposal.question || question,
          artifact: proposal.artifact,
          version: proposal.version,
          plan: proposal.markdown || markdown,
          executionId: proposal.executionId,
          executionState: proposal.executionState,
          proposal,
        });
        return {
          content: [
            {
              type: "text",
              text:
                kind === "plan"
                  ? "Plan submitted for approval. Execution will begin only after approval."
                  : "Goal contract submitted for approval. Autonomous execution will begin only after approval.",
            },
          ],
          details: { proposal },
          terminate: true,
        };
      },
    };
  }

  private normalizeAskQuestions(params: unknown): AskToolQuestion[] | undefined {
    if (!isRecord(params) || !Array.isArray(params.questions)) return undefined;
    const questions: AskToolQuestion[] = [];
    for (const raw of params.questions) {
      if (!isRecord(raw)) return undefined;
      const question = typeof raw.question === "string" ? raw.question.trim() : "";
      if (!question || !isAskToolQuestionWithinLimit(question)) return undefined;
      const options: AskToolQuestion["options"] = [];
      const seenLabels = new Set<string>();
      if (Array.isArray(raw.options)) {
        for (const rawOption of raw.options) {
          const option = normalizeAskToolOption(rawOption);
          if (!option) continue;
          const label = askToolOptionLabel(option);
          if (seenLabels.has(label)) continue;
          seenLabels.add(label);
          options.push(option);
        }
      }
      if (options.length === 0) return undefined;
      questions.push({
        question,
        options,
        ...(raw.multiSelect === true ? { multiSelect: true } : {}),
      });
    }
    return questions.length > 0 && questions.length <= 20 ? questions : undefined;
  }

  private waitForAskTool(
    request: AskToolRequest,
    signal?: AbortSignal,
  ): Promise<Array<string[] | null>> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (answers: Array<string[] | null>) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", abort);
        this.pendingAskTools.delete(request.requestId);
        resolve(answers);
      };
      const abort = () => finish(request.questions.map(() => null));
      this.pendingAskTools.set(request.requestId, { request, resolve: finish });
      this.emit({ type: "asktool_request", request });
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    });
  }

  resolveAskTool(resolution: AskToolResolution): { ok: boolean } {
    if (resolution.sessionId !== this.sessionId) {
      throw Object.assign(new Error("asktool session mismatch"), {
        errorCode: "ASKTOOL_NOT_FOUND",
      });
    }
    const pending = this.pendingAskTools.get(resolution.requestId);
    if (!pending) {
      throw Object.assign(new Error("asktool request is no longer pending"), {
        errorCode: "ASKTOOL_NOT_FOUND",
      });
    }
    if (!Array.isArray(resolution.answers) || resolution.answers.length !== pending.request.questions.length) {
      throw Object.assign(new Error("asktool answer count does not match questions"), {
        errorCode: "ASKTOOL_INVALID_ARGUMENT",
      });
    }
    const answers = resolution.answers.map((answer, index) => {
      if (answer === null) return null;
      if (!Array.isArray(answer)) {
        throw Object.assign(new Error(`asktool answer ${index + 1} must be an array or null`), {
          errorCode: "ASKTOOL_INVALID_ARGUMENT",
        });
      }
      const values = answer
        .filter((value): value is string => typeof value === "string")
        .map((value) => value.trim())
        .filter(Boolean);
      if (!pending.request.questions[index].multiSelect && values.length > 1) {
        throw Object.assign(new Error(`asktool question ${index + 1} accepts one answer`), {
          errorCode: "ASKTOOL_INVALID_ARGUMENT",
        });
      }
      return [...new Set(values)];
    });
    pending.resolve(answers);
    return { ok: true };
  }

  private resolvePendingAskTools(): void {
    const pending = [...this.pendingAskTools.values()];
    this.pendingAskTools.clear();
    for (const entry of pending) {
      entry.resolve(entry.request.questions.map(() => null));
    }
  }

  private pathLockKey(toolCallId: string, params: unknown): string {
    const rawPath = isRecord(params) ? String(params.path ?? "") : "";
    if (!rawPath) return "";
    const worktreeKey = this.delegateWorktrees.get(toolCallId);
    return worktreeKey ? `${worktreeKey}\0${rawPath}` : rawPath;
  }

  /**
   * When a parent assistant message mixes `Task` with `Read`/`Glob`/`Grep`, any
   * read ordered after a writable `Task` in that same message waits for the
   * preceding writable delegation(s) from that message to settle before reading
   * the workspace, while `Task` itself still returns its ADR 0089 started state.
   */
  private async waitForBatchWritableDelegations(
    toolCallId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!toolCallId || this.mutationOwners.has(toolCallId)) return;
    const messages = this.agent?.state.messages ?? [];
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
      const toolCalls = message.content.filter(
        (block): block is Extract<AssistantMessage["content"][number], { type: "toolCall" }> =>
          block.type === "toolCall",
      );
      const currentIndex = toolCalls.findIndex((call) => call.id === toolCallId);
      if (currentIndex < 0) continue;
      if (currentIndex === 0) return;
      const precedingTaskIds = new Set(
        toolCalls
          .slice(0, currentIndex)
          .filter((call) => call.name === SUBAGENT_TOOL_NAME)
          .map((call) => call.id),
      );
      if (precedingTaskIds.size === 0) return;
      const running = this.delegations.all().filter(
        (record) =>
          record.status === "running" &&
          record.writable === true &&
          record.parentToolCallId !== undefined &&
          precedingTaskIds.has(record.parentToolCallId),
      );
      if (running.length === 0) return;
      const completions = Promise.all(running.map((record) => record.completion));
      if (!signal) {
        await completions;
        return;
      }
      if (signal.aborted) return;
      await new Promise<void>((resolve) => {
        const onAbort = () => resolve();
        signal.addEventListener("abort", onAbort, { once: true });
        void completions.finally(() => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        });
      });
      return;
    }
  }

  /** Wait only on writable children requested earlier in this L1 message. */
  private async waitForOwnerBatchWritableDelegations(
    owner: DelegationRecord,
    context: BeforeToolCallContext,
  ): Promise<void> {
    const messages = [
      context.assistantMessage,
      ...[...(context.context?.messages ?? [])].reverse(),
    ];
    for (const message of messages) {
      if (message.role !== "assistant" || !Array.isArray(message.content)) {
        continue;
      }
      const toolCalls = message.content.filter(
        (block): block is Extract<AssistantMessage["content"][number], { type: "toolCall" }> =>
          block.type === "toolCall",
      );
      const currentIndex = toolCalls.findIndex(
        (call) => call.id === context.toolCall.id,
      );
      if (currentIndex < 0) continue;
      if (currentIndex === 0) return;
      const precedingTaskIds = new Set(
        toolCalls
          .slice(0, currentIndex)
          .filter((call) => call.name === SUBAGENT_TOOL_NAME)
          .map((call) => call.id),
      );
      if (precedingTaskIds.size === 0) return;
      const running = this.delegations.ownedBy(owner.delegationId).filter(
        (record) =>
          record.status === "running" &&
          record.writable === true &&
          record.parentToolCallId !== undefined &&
          precedingTaskIds.has(record.parentToolCallId),
      );
      if (running.length === 0) return;
      const completions = Promise.all(running.map((record) => record.completion));
      if (owner.signal.aborted) return;
      await new Promise<void>((resolve) => {
        const onAbort = () => resolve();
        owner.signal.addEventListener("abort", onAbort, { once: true });
        void completions.finally(() => {
          owner.signal.removeEventListener("abort", onAbort);
          resolve();
        });
      });
      return;
    }
  }

  /**
   * Records what a prepared builtin call will touch so the batch can order it
   * (`withBatchTurn`). Runs after every check that can block the call. Tools
   * without claims are sequential, or Task, whose mixed batches pi already
   * runs sequentially.
   */
  private async registerBatchCall(
    context: BeforeToolCallContext,
    builtinToolNames?: ReadonlySet<string>,
    delegationId?: string,
  ): Promise<void> {
    const name = context.toolCall.name;
    if (!this.batchPlanner.supported || !TOOL_EXECUTION_SPECS[name]?.file) return;
    // pi prepares/executes sequential batches one call at a time. They must
    // not seal a partial registration and later try to append to it.
    const calls = context.assistantMessage.content.filter((block) => block.type === "toolCall");
    if (resolveBatchExecutionMode(context.assistantMessage) === "sequential"
      || calls.some((call) => context.context?.tools?.find((tool) => tool.name === call.name)?.executionMode !== "parallel")) return;
    const selected = context.context?.tools?.find((tool) => tool.name === name);
    const builtin = builtinToolNames ? builtinToolNames.has(name) : selected && this.builtinTools.has(selected);
    const batch: unknown = context.assistantMessage;
    if (!builtin || !isRecord(context.args) || !isRecord(batch)) return;
    await this.batchPlanner.register(
      batch,
      context.args,
      { toolName: name, toolCallId: context.toolCall.id,
        ordinal: context.assistantMessage.content.findIndex((block) => block.type === "toolCall" && block.id === context.toolCall.id),
        args: normalizeToolParams(name, context.args), delegationId },
    );
  }

  private async preparePathToolCall(
    context: BeforeToolCallContext,
    apply?: (instructions: ProjectInstructions | undefined) => void,
    builtinToolNames?: ReadonlySet<string>,
  ): Promise<void> {
    const name = context.toolCall.name;
    const selected = context.context?.tools?.find((tool) => tool.name === name);
    const builtin = builtinToolNames ? builtinToolNames.has(name) : selected && this.builtinTools.has(selected);
    if (!builtin) return;
    if (!builtinToolNames && READ_ONLY_CORE_TOOLS.has(name)) {
      await this.waitForBatchWritableDelegations(context.toolCall.id);
    }
    if (!PATH_SCOPED_INSTRUCTION_TOOLS.has(name)) return;
    const params = normalizeToolParams(name, context.args);
    requireAliasedParams(name, params);
    await this.loadPathInstructions(name, params, apply);
    if (typeof context.args === "object" && context.args !== null) {
      this.preparedPathToolArgs.set(context.args, params);
    }
  }

  private async loadPathInstructions(
    toolName: string,
    params: unknown,
    apply?: (instructions: ProjectInstructions | undefined) => void,
  ): Promise<void> {
    if (this.remoteWorkspace || !PATH_SCOPED_INSTRUCTION_TOOLS.has(toolName)) {
      return undefined;
    }
    const path = isRecord(params) && typeof params.path === "string"
      ? params.path.trim()
      : "";
    if (!path) return undefined;

    const key = `${this.projectPath ?? ""}\u0000${pathInstructionScope(path)}`;
    let resolution = this.pathInstructionClaims.get(key);
    if (!resolution) {
      resolution = this.host
        .call<ProjectInstructions | undefined>(
          "project.instructions.resolve",
          {
            sessionId: this.sessionId,
            path,
            ...(this.projectPath ? { projectPath: this.projectPath } : {}),
          },
          PATH_INSTRUCTION_RESOLUTION_TIMEOUT_MS,
        )
        .then((instructions) => ({ instructions, fallback: false }))
        .catch(() => ({
          // Path-scoped rules are best-effort. Do not carry a sibling path's
          // rules into this tool call when the resolver or host is unavailable.
          instructions: undefined,
          fallback: true,
        }));
      this.pathInstructionClaims.set(key, resolution);
    }
    const resolved = await resolution;
    // Rules are scoped to the file currently being accessed. Rebuild the
    // complete chain so sibling-directory rules never leak into one another
    // and edits to an existing instruction file take effect immediately.
    (apply ?? ((instructions) => this.applyProjectInstructions(instructions)))(
      resolved.fallback ? this.baseProjectInstructions : resolved.instructions,
    );
  }

  private applyProjectInstructions(resolved: ProjectInstructions | undefined): void {
    this.projectInstructions = resolved;
    this.setAgentSystemPrompt(this.composeSystemPrompt());
  }

  /**
   * The model side of compaction, copied from Codex: a parameterless request
   * for a new context window. It only records the request — compaction happens
   * at the next turn boundary, where the host already owns it, so a model that
   * calls this mid-batch does not lose the results it is still holding.
   */
  private buildContextCompactionTool(): AgentTool {
    return {
      name: CONTEXT_COMPACTION_TOOL_NAME,
      label: "New Context",
      description: CONTEXT_COMPACTION_TOOL_DESCRIPTION,
      parameters: Type.Object({}),
      execute: async () => {
        this.pendingModelCompaction = true;
        return {
          content: [
            {
              type: "text",
              text: CONTEXT_COMPACTION_TOOL_REPLY[this.compactionStrategy],
            },
          ],
          details: { queued: true },
        };
      },
    };
  }

  private emit(event: AgentEventEnvelope["event"], turnId?: string, ts = Date.now()) {
    this.onEvent({
      sessionId: this.sessionId,
      turnId: turnId ?? this.turnId,
      ts,
      event,
    });
  }

  private emitToolDrafts(events: readonly ToolDraftAgentEvent[]): void {
    for (const event of events) this.emit(event);
  }

  private setAgentActivity(activity: AgentActivity): void {
    if (agentActivityEqual(this.agentActivity, activity)) return;
    this.agentActivity = activity;
    this.emit({ type: "status", status: this.getStatus() });
  }

  private retryActivityError(
    error: ReturnType<typeof classifyAgentError>,
  ): AgentActivityError {
    const detailStatus = isRecord(error.details)
      ? error.details.providerStatus
      : undefined;
    const detailNetworkCode = isRecord(error.details)
      ? error.details.networkCode
      : undefined;
    const providerStatus =
      typeof detailStatus === "number"
        ? detailStatus
        : this.providerResponseStatus;
    return {
      code: error.code,
      message: error.message,
      ...(typeof providerStatus === "number" ? { providerStatus } : {}),
      // While the turn is still retrying, the transport errno is the only thing
      // that tells a DNS failure from a TLS failure from a dropped socket; the
      // localized summary cannot (issue #234).
      ...(typeof detailNetworkCode === "string"
        ? { networkCode: detailNetworkCode }
        : {}),
    };
  }

  private clearAgentActivity(): void {
    if (!this.agentActivity) return;
    this.agentActivity = undefined;
    this.emit({ type: "status", status: this.getStatus() });
  }

  /**
   * Claim a retry without exposing an intermediate error to the user. Rate
   * limits use one shared ten-retry budget across request setup and stream
   * recovery. Other transient failures — upstream gateway 5xx, dropped sockets,
   * timeouts, truncated streams — share their own bounded budget across both
   * phases, so a flapping gateway is retried instead of surfacing an error
   * after a single attempt.
   */
  private claimProviderRetry(
    error: ReturnType<typeof classifyAgentError>,
    phase: "request" | "stream",
  ): number | undefined {
    if (!error.retriable || error.details?.origin === "local") return undefined;
    const infinite = this.infiniteProviderRetry;
    if (error.code === "PROVIDER_RATE_LIMITED") {
      if (
        !infinite &&
        this.providerRateLimitRetryAttempt >=
        PROVIDER_RATE_LIMIT_MAX_RETRIES
      ) {
        return undefined;
      }
      const attempt = ++this.providerRateLimitRetryAttempt;
      this.activeProviderRetryAttempt = attempt;
      return attempt;
    }

    // Request setup and stream delivery share this counter. An upstream
    // gateway that fails before headers on one attempt and mid-stream on the
    // next must not multiply the budget or reset it by changing phase.
    void phase;
    if (!isTransientProviderRetryCode(error.code)) return undefined;
    if (
      !infinite &&
      this.providerTransientRetryAttempt >= PROVIDER_TRANSIENT_MAX_RETRIES
    ) {
      return undefined;
    }
    const attempt = ++this.providerTransientRetryAttempt;
    this.activeProviderRetryAttempt = attempt;
    return attempt;
  }

  private providerErrorWithDiagnostics(
    error: ReturnType<typeof classifyAgentError>,
    phase: "request" | "stream",
    providerWaitMs?: number,
    streamMs?: number,
  ): ReturnType<typeof classifyAgentError> {
    // Local preparation never reached the provider: keep its phase and cause
    // instead of attaching stale HTTP status or a synthetic stream phase.
    if (error.details?.origin === "local") return error;
    const explained = withProviderFetchFailure(error, this.providerFetchFailure);
    const existingDetails = explained.details ?? {};
    const retryAttempt = error.code === "PROVIDER_RATE_LIMITED"
      ? this.providerRateLimitRetryAttempt
      : isTransientProviderRetryCode(error.code) ? this.providerTransientRetryAttempt : 0;
    // A capture exists only for an attempt that rejected before any response, so
    // it is also the honest phase: whatever the message lifecycle that surfaced
    // the failure looks like, this request never reached the provider, and
    // pi-agent-core's synthetic `message_start` must not read as a started
    // stream (issue #234).
    const captured =
      this.providerFetchFailure !== undefined &&
      explainsProviderFetchFailure(error.code)
        ? this.providerFetchFailure
        : undefined;
    return {
      ...explained,
      details: {
        ...existingDetails,
        phase: captured ? "request" : phase,
        // Correlation for a failure that produced no response to inspect: how
        // much context and how many bytes the attempt carried, and which
        // compaction generation the session was on (issue #234). Counts, flags
        // and sizes only — never message content.
        ...(this.providerRequestMessages !== undefined
          ? { requestMessages: this.providerRequestMessages }
          : {}),
        ...(this.providerRequestBytes !== undefined
          ? { requestBytes: this.providerRequestBytes }
          : {}),
        ...(this.activeCompaction
          ? {
              compactionGeneration: checkpointGeneration(
                this.activeCompaction.details,
              ),
            }
          : {}),
        ...(providerWaitMs !== undefined ? { providerWaitMs } : {}),
        ...(streamMs !== undefined ? { streamMs } : {}),
        ...(this.providerResponseStatus !== undefined &&
        existingDetails.providerStatus === undefined
          ? { providerStatus: this.providerResponseStatus }
          : {}),
        ...(retryAttempt > 0 ? { retryAttempt } : {}),
      },
    };
  }

  /**
   * Rebuild the shared provider transport once the same origin has failed
   * repeatedly without ever answering (issue #234).
   *
   * A rejection that produced no response is the only transport event that says
   * the connection itself never worked, so `createProviderTransportHealth`
   * counts them per origin and asks for a rebuild after the second one. The
   * rebuild swaps a dispatcher every session shares, which is safe precisely
   * because the swap is not a teardown: undici resolves the global dispatcher per
   * dispatch, in-flight requests keep finishing on the pool they started on, and
   * the replaced pool is closed gracefully by its owner in `node-proxy.ts`. A
   * process-wide throttle there bounds how often any session can spend that cost,
   * and the capture is reported either way, so a rebuild that does not help
   * still leaves an accurate record.
   */
  private recoverProviderTransport(failure: ProviderFetchFailure): void {
    if (!this.providerTransportHealth.observeFailure(failure)) return;
    const result = rebuildNodeNetworkTransport();
    process.stderr.write(
      `[agent-runtime] provider transport ${
        result.rebuilt ? "rebuilt after" : "rebuild skipped within throttling for"
      } a ${failure.category} failure (session=${this.sessionId} route=${result.route})\n`,
    );
  }

  private clearMutationRecovery(owner: string): void {
    const prefix = `${owner}\0`;
    for (const key of this.mutationFailureCounts.keys()) {
      if (key.startsWith(prefix)) this.mutationFailureCounts.delete(key);
    }
    for (const key of this.mutationRecoveryGraces) {
      if (key.startsWith(prefix)) this.mutationRecoveryGraces.delete(key);
    }
  }

  /**
   * Clear the per-run recovery state that every entry point driving the agent
   * loop must start from. Each recovery arms itself mid-run by setting a
   * `pending*` flag and suppressing that run's end events; a flag left behind
   * suppresses the *next* run's `turn_end` and `agent_end` instead, so the
   * following turn ends invisibly even though nothing went wrong in it.
   */
  private resetRunRecoveryState(): void {
    this.pendingOverflow = false;
    this.overflowRecoveryAttempted = false;
    this.overflowRecoveryInProgress = false;
    this.suppressOverflowRunEnd = false;
    this.pendingProviderRetry = undefined;
    this.providerTransientRetryAttempt = 0;
    this.providerRateLimitRetryAttempt = 0;
    this.providerRetryHeaders = undefined;
    this.providerFetchFailure = undefined;
    this.providerTransportHealth.reset();
    this.activeProviderRetryAttempt = 0;
    this.providerRetryInProgress = false;
    this.suppressProviderRetryRunEnd = false;
    this.pendingSilentTurnRerun = false;
    this.silentTurnRerunAttempted = false;
    this.allowSilentCompletion = false;
    this.silentTurnRerunInProgress = false;
    this.suppressSilentTurnRunEnd = false;
    this.pendingProgressTurnRerun = false;
    this.progressTurnNudges = 0;
    this.progressTurnRerunInProgress = false;
    this.suppressProgressTurnRunEnd = false;
    this.providerRetryAbort?.abort();
    this.providerRetryAbort = undefined;
    this.clearMutationRecovery("parent");
    this.pendingMutationTermination = undefined;
    this.turnHadError = false;
  }

  private async retryPendingProviderFailure(): Promise<void> {
    if (!this.pendingProviderRetry) return;
    const retryError = this.pendingProviderRetry;
    // Fall back to the budget the error actually draws from. Hardcoding 1 here
    // under-reported `retryAttempt` once non-429 failures gained a multi-attempt
    // budget, so a third 502 was diagnosed as if it were the first.
    const retryAttempt =
      this.activeProviderRetryAttempt ||
      (retryError.code === "PROVIDER_RATE_LIMITED"
        ? this.providerRateLimitRetryAttempt
        : this.providerTransientRetryAttempt || 1);
    this.activeProviderRetryAttempt = retryAttempt;
    this.pendingProviderRetry = undefined;

    // A failed stream can be represented by more than one trailing assistant
    // message after a tool round. Compaction may already have replaced the
    // failed assistant with a summary or retained user message, so an
    // assistant tail is optional. Remove any failed suffix before continuing;
    // pi-agent-core rejects an assistant-terminated transcript.
    const messages = removeTrailingAssistantMessages(this.agent.state.messages);
    this.setAgentMessages(messages);

    this.providerRetryInProgress = true;
    this.requestStartedAt = Date.now();
    this.providerRetryAbort = new AbortController();
    try {
      const delayMs =
        retryError.code === "PROVIDER_RATE_LIMITED"
          ? providerRateLimitDelayMs(
              retryAttempt || this.providerRateLimitRetryAttempt,
              this.providerRetryHeaders,
            )
          : // The same 1s/2s/4s/8s schedule as a setup retry, so a fault that
            // moves between phases keeps one predictable rhythm. A
            // server-stated delay still wins outright.
            providerSetupRetryDelayMs(
              retryAttempt,
              undefined,
              this.providerRetryHeaders,
            );
      this.setAgentActivity({
        phase: "retrying",
        since: Date.now(),
        attempt: retryAttempt,
        ...(this.infiniteProviderRetry ? { infinite: true } : {}),
        retryDelayMs: delayMs,
        error: this.retryActivityError(retryError),
      });
      await delayWithAbort(delayMs, this.providerRetryAbort.signal);
      if (this.disposed) throw new Error("runtime disposed");
      // The failed attempt has already finished. Only its lifecycle events
      // are suppressed; the retry must close the visible run normally.
      this.suppressProviderRetryRunEnd = false;
      await this.agent.continue();
      await this.waitForIdleAndSteering();
    } finally {
      this.providerRetryAbort = undefined;
      this.activeProviderRetryAttempt = 0;
      this.providerRetryInProgress = false;
      this.suppressProviderRetryRunEnd = false;
    }
  }

  /**
   * Re-run the request that came back silent, once, with SILENT_TURN_NUDGE
   * appended. The nudge goes on `agent.state.systemPrompt` rather than through
   * `prepareNextTurn`, because that hook only shapes turns inside a live run
   * and this run has already ended; `continue()` rebuilds its context from
   * state. It is restored afterwards unless a path-scoped instruction reload
   * rewrote the prompt in the meantime — that rebuild is newer, so it wins.
   */
  private async rerunSilentTurn(): Promise<void> {
    if (!this.pendingSilentTurnRerun) return;
    this.pendingSilentTurnRerun = false;
    this.suppressSilentTurnRunEnd = false;

    // agentLoopContinue refuses a transcript ending in an assistant message,
    // and this one carries nothing worth resending anyway.
    const messages = removeTrailingAssistantMessages(this.agent.state.messages);
    this.setAgentMessages(messages);

    const promptBefore = this.agentSystemPromptContent();
    const promptWithNudge = `${promptBefore}\n\n${SILENT_TURN_NUDGE}`;
    this.setAgentSystemPrompt(promptWithNudge);
    this.silentTurnRerunInProgress = true;
    this.requestStartedAt = Date.now();
    this.setAgentActivity({ phase: "recovering", since: Date.now() });
    try {
      if (this.disposed) throw new Error("runtime disposed");
      await this.agent.continue();
      await this.waitForIdleAndSteering();
    } finally {
      if (this.agentSystemPromptContent() === promptWithNudge) {
        this.setAgentSystemPrompt(promptBefore);
      }
      this.silentTurnRerunInProgress = false;
      this.suppressSilentTurnRunEnd = false;
    }
  }

  /**
   * Run whatever recovery the finished loop armed for itself. Overflow, a
   * retriable provider stream failure, a silent turn, and an autonomous
   * progress-only turn all suppress their run's `turn_end` / `agent_end`
   * inside `message_end` and leave a `pending*` flag for the caller to act on
   * once the loop is idle. An entry point that skips this leaves the run with
   * no end events, no error, and no recovery — the turn simply stops, which is
   * exactly how an approved plan execution used to die on a silent turn.
   *
   * Returns false when overflow recovery could not create a checkpoint and the
   * caller must stop; the error event is already emitted.
   */
  private async runPendingRecoveries(): Promise<boolean> {
    while (
      this.pendingProviderRetry ||
      this.pendingOverflow ||
      this.pendingSilentTurnRerun ||
      this.pendingProgressTurnRerun
    ) {
      if (this.pendingProviderRetry) {
        await this.retryPendingProviderFailure();
        continue;
      }
      if (this.pendingOverflow) {
        this.pendingOverflow = false;
        this.suppressOverflowRunEnd = false;
        this.overflowRecoveryAttempted = true;
        this.overflowRecoveryInProgress = true;
        try {
          const messages = removeTrailingAssistantMessages(this.agent.state.messages);
          this.setAgentMessages(messages);
          const compacted = await this.runCompaction(
            "overflow",
            true,
            "active_turn",
          );
          if (!compacted) {
            this.terminateParentTurn();
            if (this.compactionAborted) {
              // The user stopped the turn while the checkpoint was being written.
              // That is an aborted turn, not a compaction failure: close it the
              // way a stopped stream closes, with no error row.
              this.finalizeCurrentAssistant("aborted");
              this.emit({ type: "turn_end" });
              this.emit({ type: "agent_end", messageIds: [] });
              return false;
            }
            const error = {
              code: "CONTEXT_COMPACTION_FAILED",
              message: "Context overflow recovery could not create a checkpoint",
              retriable: false,
            } satisfies ReturnType<typeof classifyAgentError>;
            this.finalizeCurrentAssistant("error", error);
            this.emit({ type: "error", error });
            return false;
          }
          this.turnHadError = false;
          this.requestStartedAt = Date.now();
          await this.agent.continue();
          await this.waitForIdleAndSteering();
        } finally {
          this.overflowRecoveryInProgress = false;
        }
        continue;
      }
      if (this.pendingSilentTurnRerun) {
        await this.rerunSilentTurn();
        continue;
      }
      await this.rerunProgressOnlyTurn();
    }
    return true;
  }

  /**
   * Continue after a progress-only assistant message (text, no toolCall) in
   * any turn. Mirrors `rerunSilentTurn` but keeps the visible text and only
   * appends PROGRESS_TURN_NUDGE (#43, ADR 0356).
   */
  private async rerunProgressOnlyTurn(): Promise<void> {
    if (!this.pendingProgressTurnRerun) return;
    this.pendingProgressTurnRerun = false;
    this.suppressProgressTurnRunEnd = false;

    // pi-agent-core refuses `continue()` when the transcript ends in an
    // assistant message. The progress text is already visible in the reused
    // bubble, so it must not be sent back as model context.
    const messages = removeTrailingAssistantMessages(this.agent.state.messages);
    this.setAgentMessages(messages);

    const promptBefore = this.agentSystemPromptContent();
    const promptWithNudge = `${promptBefore}\n\n${PROGRESS_TURN_NUDGE}`;
    this.setAgentSystemPrompt(promptWithNudge);
    this.progressTurnRerunInProgress = true;
    this.requestStartedAt = Date.now();
    this.setAgentActivity({ phase: "recovering", since: Date.now() });
    try {
      if (this.disposed) throw new Error("runtime disposed");
      this.suppressProgressTurnRunEnd = false;
      await this.agent.continue();
      await this.waitForIdleAndSteering();
    } finally {
      if (this.agentSystemPromptContent() === promptWithNudge) {
        this.setAgentSystemPrompt(promptBefore);
      }
      this.progressTurnRerunInProgress = false;
      this.suppressProgressTurnRunEnd = false;
    }
  }

  private cleanupActiveToolProgress(): void {
    for (const cleanup of [...this.activeToolProgressCleanups]) cleanup(false);
    this.activeToolProgressCleanups.clear();
  }

  setCompactionSettings(settings?: ContextCompactionSettings): void {
    this.compactionEnabled = compactionEnabled(settings);
    this.pendingModelCompaction = false;
    this.rebuildToolCatalog();
    this.setAgentTools(this.activeTools());
  }

  private contextBudget(messages: AgentMessage[]): ContextBudget {
    const budget = contextBudgetFor(this.model, messages);
    // Calibration learns from message usage; the output-cap estimator adds the
    // active system prompt and tool schemas that the provider also receives.
    // Taking the larger full-request estimate avoids double-counting overhead
    // once unanchored calibration has learned it, while keeping that overhead as
    // a hard floor before the first usable sample.
    const calibratedMessageTokens = this.contextCalibration.correct(
      estimateContextTokens(messages, this.model),
    );
    const requestTokens = estimateOutputCapInputTokens(
      {
        messages: messages.filter(
          (message): message is Extract<AgentMessage, { content: unknown }> =>
            message.role !== "system" && "content" in message,
        ),
        ...(typeof this.agent.state.systemPrompt === "string"
          ? { systemPrompt: this.agent.state.systemPrompt }
          : {}),
        tools: this.declaredTools(),
      },
      this.model,
    );
    return {
      ...budget,
      tokens: Math.max(calibratedMessageTokens, requestTokens),
    };
  }

  /**
   * Fold one provider report into the estimate calibration.
   *
   * Only a completed, non-aborted response is a measurement: a failed stream
   * never carried the request, and counting one would teach the estimator from
   * a request the provider rejected. The pair is recorded against the estimate
   * parked by `streamFn`, which describes the same context.
   *
   * The measured value is the request side only (`input + cacheRead +
   * cacheWrite`): the response's own output is not in the projection the parked
   * estimate described, and it becomes part of the *next* request's anchor.
   */
  private recordContextCalibration(
    usage: MessageUsage | undefined,
    unusable: boolean,
  ): void {
    const estimate = this.inFlightContextEstimate;
    this.inFlightContextEstimate = undefined;
    if (!estimate || unusable || !usage) return;
    const realRequestTokens =
      usage.inputTokens +
      (usage.cacheReadTokens ?? 0) +
      (usage.cacheWriteTokens ?? 0);
    if (realRequestTokens <= 0) return;
    const anchored =
      estimate.lastUsageIndex !== null && estimate.usageTokens > 0;
    if (anchored) {
      this.contextCalibration.recordAnchored(
        estimate.usageTokens,
        estimate.trailingTokens,
        realRequestTokens,
      );
    } else {
      this.contextCalibration.recordUnanchored(
        Math.max(0, Math.round(estimate.tokens)),
        realRequestTokens,
      );
    }
  }

  private automaticCompactionNeeded(
    additionalMessages: AgentMessage[] = [],
  ): boolean {
    const context = this.liveSessionContext();
    const messages = [...context.messages, ...additionalMessages];
    const budget = this.contextBudget(messages);
    return (
      this.compactionEnabled &&
      budget.tokens >= automaticCompactionThresholdFor(budget)
    );
  }

  private automaticCompactionWouldExceedHardLimit(
    additionalMessages: AgentMessage[] = [],
  ): boolean {
    const context = this.liveSessionContext();
    const messages = [...context.messages, ...additionalMessages];
    const budget = this.contextBudget(messages);
    return budget.tokens >= budget.hardLimit;
  }

  private retainedUserMessageBudget(budget: ContextBudget): number {
    return retainedUserMessageBudget(budget);
  }

  /**
   * Prepare a checkpoint in Codex's shape: the summary covers every message
   * since the previous boundary, and the only messages carried past the
   * boundary are the latest user message only when the provider is still
   * continuing the same turn. A completed turn carries no naked historical
   * user messages into the next task.
   *
   * pi's cut point is still what marks the boundary, but the split it produces
   * is folded back together (see `codexShapedPreparation`), so
   * `budget.keepRecentTokens` no longer decides what survives. File operations
   * are collected from that whole folded range, including the retained tail.
   */
  private prepareCompactionInput(
    entries: Entry[],
    budget: ContextBudget,
    retainedUserTokens = this.retainedUserMessageBudget(budget),
    retentionMode: CompactionRetentionMode = "completed_turn",
  ) {
    const prepared = prepareCompaction(withPiFileOpToolNames(entries), {
      enabled: this.compactionEnabled,
      reserveTokens: budget.requestHeadroom,
      keepRecentTokens: budget.keepRecentTokens,
    } satisfies CompactionSettings);
    if (!prepared.ok || !prepared.value) return prepared;
    // pi picks `previousSummary` straight from the previous compaction entry.
    // A retained-tail fallback stores its carried-forward summary ahead of a
    // recovery notice; feeding the notice to the next run makes the model
    // *update* a summary that never existed and cements the failure. Strip the
    // notice while keeping the carried-forward summary, so the next
    // summarization request still sees the history it was carrying (#224).
    const previousSummary = stripCompactionFallbackNotice(
      prepared.value.previousSummary,
    );
    return {
      ok: true as const,
      value: this.codexShapedPreparation(
        {
          ...prepared.value,
          ...(previousSummary === prepared.value.previousSummary
            ? {}
            : { previousSummary }),
        },
        retainedUserTokens,
        retentionMode,
      ),
    };
  }

  /**
   * Reshape a pi preparation the way Codex compacts:
   *
   * - Everything pi would have split across `messagesToSummarize`,
   *   `turnPrefixMessages` and `retainedTail` is summarized as one range. The
   *   three are contiguous and ordered, so concatenating them loses nothing —
   *   and it is what makes dropping the tail safe: no message leaves the model
   *   context without the summary covering it.
   * - The retained tail is rebuilt from the latest user message only when the
   *   turn is still active. Completed turns retain no user messages: their
   *   summary is authoritative, and the next prompt becomes the sole new
   *   instruction after the checkpoint. Dropping assistant messages also drops
   *   their `toolCall` blocks, and their results go with them in the same pass,
   *   so no orphaned tool call can reach a provider.
   * - `firstKeptEntryId` points at the anchor the checkpoint is filed against.
   *   It is ours, not pi's (see `ShapedPreparation`): pi 0.84 takes its own
   *   boundary from the compaction entry, so this only feeds the persisted
   *   record and the `compaction_end` event.
   */
  private codexShapedPreparation(
    preparation: CompactionPreparation,
    retainedUserTokens: number,
    retentionMode: CompactionRetentionMode,
  ): ShapedPreparation {
    // pi 0.84 replays a previous checkpoint's `retainedTail` as virtual entries
    // at the head of the compactable range, so those messages already arrive in
    // `preparation` — prepending them again (which is what this had to do while
    // pi walked back to `firstKeptEntryId` instead) would duplicate every one.
    const messagesToSummarize = [
      ...preparation.messagesToSummarize,
      ...preparation.turnPrefixMessages,
      ...preparation.retainedTail,
    ];
    // pi records file operations for `messagesToSummarize` and, on a split
    // turn, `turnPrefixMessages`. The tail is summarized too — including the
    // suffix a split left uncollected — so copy the sets and record it there.
    // The sets pi returned stay unchanged.
    const fileOps: CompactionPreparation["fileOps"] = {
      read: new Set(preparation.fileOps.read),
      written: new Set(preparation.fileOps.written),
      edited: new Set(preparation.fileOps.edited),
    };
    for (const message of preparation.retainedTail) {
      collectMessageFileOperations(message, fileOps);
    }
    const latestUser = messagesToSummarize
      .filter((message): message is UserMessage => message.role === "user")
      .at(-1);
    const candidates =
      retentionMode === "active_turn" && latestUser ? [latestUser] : [];
    return {
      ...preparation,
      firstKeptEntryId: this.fullEntries.at(-1)?.id,
      messagesToSummarize,
      turnPrefixMessages: [],
      isSplitTurn: false,
      retainedTail: selectRetainedUserMessages(candidates, retainedUserTokens),
      fileOps,
    };
  }

  private rebuiltAgentContext(): AgentContext {
    const messages = this.liveSessionContext().messages;
    const tools = this.declaredTools();
    this.setAgentMessages(messages);
    this.setAgentTools(tools);
    return {
      // The loop owns its context array. pi appends every streamed assistant
      // message and every tool result to the context it was handed, and its own
      // `message_end` listener appends the same message object to
      // `state.messages`; handing over the live array makes both land in one
      // array, so every message of a run's later iterations is stored twice.
      // The next turn is then built from that array, and the duplicate of an
      // assistant message that carries text plus a tool call survives the
      // request guard as a text-only clone sitting between the call and the
      // result answering it. pi-ai then closes the still-pending call with a
      // synthesized "No result provided" output next to the real one — two
      // outputs for one call id, which the provider rejects (D620).
      // `createContextSnapshot()` copies for the same reason.
      messages: [...this.agent.state.messages],
      tools,
      systemPrompt: this.agent.state.systemPrompt,
    } as AgentContext;
  }

  /**
   * Shape the next in-run assistant turn. pi 0.84.4+ calls this only after
   * `shouldStopAfterTurn` and queued-message checks decide the loop will start
   * another assistant turn, including between a tool batch and the follow-up
   * model request. A new user prompt compacts separately in `prompt()` via
   * `automaticCompactionNeeded`, because that first turn does not go through
   * this hook.
   */
  private async prepareNextTurn(
    turn: PrepareNextTurnContext,
    _signal?: AbortSignal,
  ): Promise<AgentLoopTurnUpdate> {
    // A batch that wrote the checklist does not count toward a reminder (ADR 0355).
    this.todoReminder = observeTodoBatch(this.todoReminder, turn.toolResults?.length ?? 0);
    let context = this.rebuiltAgentContext();
    const budget = this.contextBudget(context.messages);
    const hardLimitReached = budget.tokens >= budget.hardLimit;
    if (!this.compactionEnabled) {
      this.pendingModelCompaction = false;
      if (hardLimitReached) {
        throw new Error(
          "CONTEXT_TOO_LARGE: context exceeds the safe model budget while automatic compaction is disabled",
        );
      }
      return { context };
    }

    const automaticThresholdReached =
      budget.tokens >= automaticCompactionThresholdFor(budget);
    // Compact deterministically before the request approaches the hard limit.
    // `new_context` remains an optional earlier model request.
    const modelRequested = this.pendingModelCompaction;
    this.pendingModelCompaction = false;
    if (!automaticThresholdReached && !modelRequested) {
      return { context: this.withContextBudgetReminder(context, budget) };
    }

    const retentionMode: CompactionRetentionMode =
      (turn.toolResults?.length ?? 0) > 0 ||
      turn.message?.stopReason === "toolUse"
        ? "active_turn"
        : "completed_turn";
    const compacted = await this.runCompaction(
      "threshold",
      false,
      retentionMode,
    );
    if (!compacted) {
      if (!hardLimitReached) return { context };
      // A user Stop that lands during the checkpoint aborts the compaction;
      // pi's loop is already aborting, so surface it as the abort it is.
      if (this.compactionAborted) {
        throw new Error("Turn aborted while compacting context");
      }
      // Continuing would immediately issue the provider request that this
      // guard exists to prevent. The Agent wrapper converts this failure to
      // the normal error/agent_end event sequence.
      throw new Error(
        "CONTEXT_COMPACTION_FAILED: unable to create a checkpoint before the next model request",
      );
    }
    context = this.rebuiltAgentContext();
    const postCompactionBudget = this.contextBudget(context.messages);
    if (postCompactionBudget.tokens >= postCompactionBudget.hardLimit) {
      throw new Error(
        "CONTEXT_COMPACTION_FAILED: checkpoint remained above the safe model context budget",
      );
    }
    return { context };
  }

  /** A replaceable reminder section expires when compaction opens a new window. */
  private withContextBudgetReminder(
    context: AgentContext,
    budget: ContextBudget,
  ): AgentContext {
    const remaining = Math.max(0, budget.hardLimit - budget.tokens);
    const reminder = this.claimContextBudgetReminder(remaining, budget);
    if (!reminder) return context;
    const legacyContext = context as AgentContext & { systemPrompt?: string };
    const systemPrompt =
      typeof legacyContext.systemPrompt === "string"
        ? `${legacyContext.systemPrompt}\n\n${reminder}`
        : undefined;
    return {
      ...context,
      ...(systemPrompt ? { systemPrompt } : {}),
      messages: [
        ...context.messages,
        { role: "system", content: "", sections: { [CONTEXT_BUDGET_SECTION]: reminder }, timestamp: Date.now() },
      ],
    } as AgentContext;
  }

  private claimContextBudgetReminder(
    remaining: number,
    budget: ContextBudget,
  ): string | undefined {
    if (
      remaining <= CONTEXT_FALLBACK_REMINDER_TOKENS &&
      !this.contextFallbackReminderClaimed
    ) {
      this.contextFallbackReminderClaimed = true;
      // The first tier is pointless once the second has fired.
      this.contextReminderClaimed = true;
      return contextFallbackReminder();
    }
    const threshold = Math.min(
      CONTEXT_REMINDER_MAX_TOKENS,
      Math.max(
        CONTEXT_REMINDER_MIN_TOKENS,
        Math.floor(budget.hardLimit * CONTEXT_REMINDER_RATIO),
      ),
    );
    if (remaining > threshold || this.contextReminderClaimed) return undefined;
    this.contextReminderClaimed = true;
    return contextBudgetReminder(remaining);
  }

  private async runCompaction(
    reason: ContextCompactionReason,
    willRetry: boolean,
    retentionMode: CompactionRetentionMode = "completed_turn",
  ): Promise<boolean> {
    if (this.compactionInProgress) return false;
    this.compactionInProgress = true;
    this.compactionAborted = false;
    const previous = this.agentActivity;
    this.setAgentActivity({
      phase: "compacting",
      since: Date.now(),
      reason,
    });
    try {
      const runner = this.extensionRunner;
      if (runner?.hasHandlers("session_before_compact")) {
        const decision = await runner.emit<{ cancel?: boolean }>(
          "session_before_compact",
          { type: "session_before_compact", reason, retentionMode },
          (acc, next) => (acc?.cancel ? acc : next),
        );
        if (decision?.cancel) return false;
      }
      const compacted = await this.performCompaction(reason, willRetry, retentionMode);
      if (runner) {
        void runner.emit(compacted ? "session_compact" : "session_compact_failed", {
          type: compacted ? "session_compact" : "session_compact_failed",
          reason,
          aborted: this.compactionAbort?.signal.aborted === true,
        });
      }
      return compacted;
    } finally {
      this.compactionAbort = undefined;
      this.compactionInProgress = false;
      if (this.agentActivity?.phase === "compacting") {
        if (previous && previous.phase !== "compacting") {
          this.setAgentActivity(previous);
        } else {
          this.clearAgentActivity();
        }
      }
    }
  }

  private emitCompactionFailure(
    reason: ContextCompactionReason,
    tokensBefore: number | undefined,
    message: string,
  ): void {
    // A checkpoint cut short by the user's Stop is not a failed compaction;
    // it reports under the abort code so the turn reads as stopped.
    const aborted = this.compactionAborted;
    this.emit({
      type: "compaction_end",
      reason,
      ok: false,
      ...(tokensBefore !== undefined ? { tokensBefore } : {}),
      willRetry: false,
      error: aborted
        ? { code: "TURN_ABORTED", message: "Context compaction was stopped" }
        : { code: "CONTEXT_COMPACTION_FAILED", message },
    });
  }

  private emitCompactionDiagnostic(
    kind: AgentRuntimeDiagnostic["kind"],
    requestId: string,
    data: Record<string, unknown>,
  ): void {
    this.onDiagnostic({
      kind,
      sessionId: this.sessionId,
      ...(this.turnId ? { turnId: this.turnId } : {}),
      requestId,
      data,
    });
  }

  private emitCompactionFailureDiagnostic(
    requestId: string,
    reason: CompactionFailureReason,
    tokensBefore: number | undefined,
    error: unknown,
    extra: Record<string, unknown> = {},
  ): void {
    if (!this.compactionShapeLogged) {
      this.emitCompactionDiagnostic("compaction_shape", requestId, {
        requestShape: extra.requestShape ?? "unobserved",
        ...(this.compactionRequestShape ?? {}),
      });
      this.compactionShapeLogged = true;
    }
    const candidate = error as {
      code?: unknown;
      details?: { providerStatus?: unknown; requestId?: unknown };
    };
    this.emitCompactionDiagnostic("compaction_failure", requestId, {
      provider: this.provider.id,
      model: this.provider.modelId,
      reason,
      ...(typeof candidate.code === "string" ? { errorCode: candidate.code } : {}),
      ...(typeof candidate.details?.providerStatus === "number"
        ? { httpStatus: candidate.details.providerStatus }
        : {}),
      ...(typeof candidate.details?.requestId === "string"
        ? { upstreamRequestId: candidate.details.requestId }
        : {}),
      ...(tokensBefore !== undefined ? { tokensBefore } : {}),
      ...(this.compactionDiagnosticBudget ?? {}),
      ...extra,
    });
  }


  private reasoningReplayIdentity(): ReasoningReplayIdentity {
    const requiresCompletionsReasoningReplay =
      this.model.api === "openai-completions" &&
      (
        this.model.compat as
          | { requiresReasoningContentOnAssistantMessages?: boolean }
          | undefined
      )?.requiresReasoningContentOnAssistantMessages === true;
    return {
      api: this.model.api,
      provider: this.model.provider,
      model: this.model.id,
      requiresCompletionsReasoningReplay,
    };
  }

  private liveSessionContext(
    checkpoint: ContextCompactionRecord | undefined = this.activeCompaction,
  ): { messages: AgentMessage[] } {
    return buildSessionContext(
      this.entriesWithCompaction(checkpoint),
      this.reasoningReplayIdentity(),
    );
  }

  /**
   * When the bound model requires DeepSeek-style reasoning replay, keep the
   * last few thinking turns inside opaque checkpoint details so post-compaction
   * context can echo real reasoning without restoring tool-call pairs (#296).
   */
  private retainedReasoningForCheckpoint(preparation: ShapedPreparation): {
    retainedReasoning?: ReturnType<typeof harvestRetainedReasoning>;
  } {
    const compat = this.model.compat as
      | { requiresReasoningContentOnAssistantMessages?: boolean }
      | undefined;
    if (!compat?.requiresReasoningContentOnAssistantMessages) return {};
    const retainedReasoning = harvestRetainedReasoning(
      preparation.messagesToSummarize,
    );
    return retainedReasoning.length > 0 ? { retainedReasoning } : {};
  }

  private checkpointDetails(preparation: ShapedPreparation) {
    return {
      readFiles: [...preparation.fileOps.read].sort(),
      modifiedFiles: [
        ...new Set([
          ...preparation.fileOps.written,
          ...preparation.fileOps.edited,
        ]),
      ].sort(),
    };
  }

  private createCheckpoint(
    preparation: ShapedPreparation,
    throughMessageId: string,
    summary: string,
    usage?: Usage,
    details?: unknown,
  ): ContextCompactionRecord {
    return {
      id: randomUUID(),
      summary,
      firstKeptMessageId: preparation.firstKeptEntryId,
      throughMessageId,
      tokensBefore: preparation.tokensBefore,
      ...(usage ? { usage } : {}),
      retainedTail: preparation.retainedTail,
      details: this.checkpointDetailsWithGeneration(details),
      providerId: this.provider.id,
      modelId: this.provider.modelId,
      createdAt: nowIso(),
    };
  }

  /**
   * Stamp the checkpoint with its generation so the context inspector can show
   * how many times a session has been compacted. A non-object `details` value
   * is nested rather than dropped: it belongs to whoever produced it.
   */
  private checkpointDetailsWithGeneration(details: unknown): unknown {
    const base =
      details && typeof details === "object" && !Array.isArray(details)
        ? (details as Record<string, unknown>)
        : details === undefined
          ? {}
          : { value: details };
    return {
      ...base,
      generation: this.activeCompaction
        ? checkpointGeneration(this.activeCompaction.details) + 1
        : 1,
    };
  }

  /**
   * Build the checkpoint a failed compaction installs: the summary it was
   * carrying forward, a recovery notice, and the real recent window of the range
   * it could not summarize (ADR 0049, issue #827).
   *
   * The window, not the notice, is what makes this checkpoint usable: with no
   * fresh summary it is the only thing carrying the range forward, so the
   * continuation text names it as the tail of the turn instead of presenting one
   * leftover user line as the whole job.
   */
  private createFallbackCheckpoint(
    preparation: ShapedPreparation,
    throughMessageId: string,
    maxSummaryChars: number,
    retentionMode: CompactionRetentionMode,
    budget: ContextBudget,
    failureReason: CompactionFailureReason,
  ): ContextCompactionRecord {
    const previousSummary = preparation.previousSummary
      ? boundedText(
          preparation.previousSummary,
          Math.min(COMPACTION_FALLBACK_MAX_SUMMARY_CHARS, maxSummaryChars),
        )
      : COMPACTION_FALLBACK_NO_SUMMARY;
    const continuation =
      retentionMode === "active_turn"
        ? "The provider is continuing the active turn: the recent messages carried below are the tail of that turn and the carried summary is the older history. Continue the work they describe."
        : "The previous turn is complete. Treat this summary and the recent messages below as historical context; the next user message is the only new task to execute.";
    const summary = [
      previousSummary,
      COMPACTION_FALLBACK_MARKER,
      "The automatic summary request did not complete. Older messages before this checkpoint are omitted from the next model request.",
      `The complete transcript remains available in the session. ${continuation}`,
    ].join("\n\n");
    const retainedTail = this.fallbackRetainedTail(
      preparation,
      budget,
      maxSummaryChars,
      retentionMode,
    );
    return this.createCheckpoint(
      {
        ...preparation,
        retainedTail,
      },
      throughMessageId,
      summary,
      undefined,
      {
        ...this.checkpointDetails(preparation),
        fallback: "retained_tail" satisfies ContextCompactionFallback,
        failureCode: "CONTEXT_COMPACTION_FAILED",
        failureReason,
        retainedTailMode: retentionMode,
        // The shape tells a rebuild to replay the whole window. Without it a
        // restored checkpoint narrows the tail back to one user message, which
        // is the defect this window exists to fix (#827).
        retainedTailShape: COMPACTION_RETAINED_TAIL_SHAPE,
        retainedTailCount: retainedTail.length,
        ...this.retainedReasoningForCheckpoint(preparation),
      },
    );
  }

  /**
   * The recent window a fallback retains. Bounded by the keep-recent target so a
   * failure never carries more history than a successful checkpoint would, and
   * by what the safe budget leaves once the carried-forward summary and the
   * recovery notice are paid for — `persistCheckpoint` re-estimates the installed
   * context, and an oversized fallback would fail the run outright.
   */
  private fallbackRetainedTail(
    preparation: ShapedPreparation,
    budget: ContextBudget,
    maxSummaryChars: number,
    retentionMode: CompactionRetentionMode,
  ): AgentMessage[] {
    const summaryTokens = Math.ceil(maxSummaryChars / 4);
    const available = Math.max(
      1,
      budget.hardLimit - summaryTokens - COMPACTION_FALLBACK_NOTICE_TOKENS,
    );
    const target = Math.max(
      1,
      Math.min(
        budget.keepRecentTokens,
        Math.floor(budget.hardLimit * COMPACTION_FALLBACK_KEEP_RECENT_RATIO),
      ),
    );
    return selectRecentTail(
      preparation.messagesToSummarize,
      Math.min(target, available),
      { latestUserGoal: retentionMode === "active_turn" },
    );
  }

  /**
   * The recovery path retains less than a normal checkpoint: its summary is a
   * carried-forward one rather than a fresh one, so the retained messages are
   * the only thing that has to fit.
   */
  private prepareFallbackCompactionInput(
    entries: Entry[],
    budget: ContextBudget,
    retentionMode: CompactionRetentionMode = "completed_turn",
  ) {
    return this.prepareCompactionInput(
      entries,
      budget,
      Math.max(
        1,
        Math.min(
          this.retainedUserMessageBudget(budget),
          Math.floor(budget.hardLimit * COMPACTION_FALLBACK_KEEP_RECENT_RATIO),
        ),
      ),
      retentionMode,
    );
  }

  /**
   * Tokens one summary prompt may carry for this model window. The preflight
   * guard and the chunk planner have to agree on it, so it is computed once here
   * from the shared formula.
   */
  private summaryInputLimit(budget: {
    hardLimit: number;
    requestHeadroom: number;
  }): number {
    return compactionSummaryInputLimit({
      hardLimit: budget.hardLimit,
      requestHeadroom: budget.requestHeadroom,
      modelMaxTokens: this.model.maxTokens,
    });
  }

  private compactionSummaryWouldExceedBudget(
    preparation: ShapedPreparation,
    budget: { hardLimit: number; requestHeadroom: number },
  ): boolean {
    // The summary covers the whole boundary range, so its input is the context
    // that tripped the hard limit. This sizes the prompt the way pi serializes
    // it — tool results already capped — rather than the raw messages, which
    // overstated tool-heavy sessions by several times and skipped summaries that
    // would have fit (#543). A prompt this large is now summarized in chunks
    // rather than skipped (#827); only the planner can still send the turn to
    // retained-tail recovery.
    return (
      estimateSummaryPromptTokens(preparation) >= this.summaryInputLimit(budget)
    );
  }

  /**
   * Fit the summary input under the provider budget. The full input is tried
   * first; when it is too large, one reduced pass (tool results cut to a short
   * prefix, thinking dropped) is tried before giving up. The reduced input still
   * covers every message the checkpoint files behind its boundary, so nothing is
   * silently dropped from the summary's scope (ADR 0282).
   */
  private fitSummaryInputToBudget(
    preparation: ShapedPreparation,
    budget: { hardLimit: number; requestHeadroom: number },
  ): ShapedPreparation | undefined {
    if (!this.compactionSummaryWouldExceedBudget(preparation, budget)) {
      return preparation;
    }
    const reduced = reduceSummaryInput(preparation);
    if (!reduced || this.compactionSummaryWouldExceedBudget(reduced, budget)) {
      return undefined;
    }
    return reduced;
  }

  /**
   * Plan the summary requests for a range no single prompt can carry: the
   * reduced input when one exists, split into contiguous chunks that each fit.
   * Returns undefined when the range cannot be planned, which is the only budget
   * failure that still routes a turn to retained-tail recovery (#827).
   */
  private planSummaryRequests(
    preparation: ShapedPreparation,
    budget: { hardLimit: number; requestHeadroom: number },
  ): AgentMessage[][] | undefined {
    const reduced = reduceSummaryInput(preparation) ?? preparation;
    const reserveTokens = compactionSummaryReserveTokens({
      previousSummary: preparation.previousSummary,
      outputBudget: compactionSummaryOutputBudget({
        requestHeadroom: budget.requestHeadroom,
        modelMaxTokens: this.model.maxTokens,
      }),
    });
    return planSummaryChunks(reduced, {
      summaryInputLimit: this.summaryInputLimit(budget),
      reserveTokens,
    });
  }

  private async persistCheckpoint(
    checkpoint: ContextCompactionRecord,
    reason: ContextCompactionReason,
    willRetry: boolean,
    mustFitSafeBudget: boolean,
    fallback?: ContextCompactionFallback,
  ): Promise<CheckpointPersistResult> {
    const systemMessage = systemTranscriptCheckpoint(this.agent.state.messages);
    checkpoint = {
      ...checkpoint,
      details: { ...(isRecord(checkpoint.details) ? checkpoint.details : {}), ...(systemMessage ? { systemMessageJson: JSON.stringify(systemMessage) } : {}) },
    };
    const compactedBudget = this.contextBudget(
      this.liveSessionContext(checkpoint).messages,
    );
    if (
      mustFitSafeBudget &&
      compactedBudget.tokens >= compactedBudget.hardLimit
    ) {
      return "oversized";
    }
    // The composer would otherwise keep showing the last pre-compaction
    // request's usage until another request reports one (#2015). The estimate
    // rides in the opaque details so it survives a reload like the generation.
    checkpoint = {
      ...checkpoint,
      details: {
        ...(isRecord(checkpoint.details) ? checkpoint.details : {}),
        contextTokens: compactedBudget.tokens,
      },
    };
    try {
      await this.host.call("session.appendCompaction", {
        sessionId: this.sessionId,
        compaction: checkpoint,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.emitCompactionFailure(reason, checkpoint.tokensBefore, message);
      return "failed";
    }

    this.activeCompaction = checkpoint;
    // A new window means both reminders are available again, matching Codex
    // resetting its `claim_*` flags when the context window turns over.
    this.contextReminderClaimed = false;
    this.contextFallbackReminderClaimed = false;
    this.agent.state.messages = this.liveSessionContext().messages;
    for (const message of this.agent.state.messages) {
      if (message.role === "system") this.systemJournal.remember(message, checkpoint.id);
    }
    const mark = contextCompactionMark(checkpoint);
    this.emit({
      type: "compaction_end",
      reason,
      ok: true,
      tokensBefore: checkpoint.tokensBefore,
      firstKeptMessageId: checkpoint.firstKeptMessageId,
      willRetry,
      ...(fallback ? { fallback } : {}),
      mark,
      // Only a real model summary: a retained-tail notice is not one.
      ...(mark.summarized && !mark.fallback && !fallback && checkpoint.summary
        ? { summary: checkpoint.summary }
        : {}),
    });
    return "persisted";
  }

  private fallbackPreparation(
    entries: Entry[],
    budget: ContextBudget,
    preparation?: ShapedPreparation,
    retentionMode: CompactionRetentionMode = "completed_turn",
  ): ShapedPreparation | undefined {
    const fallbackInput = this.prepareFallbackCompactionInput(
      entries,
      budget,
      retentionMode,
    );
    if (fallbackInput.ok && fallbackInput.value) return fallbackInput.value;

    // A persisted checkpoint can be the last entry when a new prompt pushes
    // its retained tail over the hard limit. pi correctly reports that there
    // is no new history to summarize; rebuild a smaller tail from the full
    // transcript while carrying the existing summary forward.
    const terminal = entries.at(-1);
    if (terminal?.type !== "compaction") return preparation;
    const sourceInput = this.prepareFallbackCompactionInput(
      entries.slice(0, -1),
      budget,
      retentionMode,
    );
    if (!sourceInput.ok || !sourceInput.value) return preparation;
    return {
      ...sourceInput.value,
      // Same rule as `prepareCompactionInput`: strip a fallback notice but keep
      // the summary it carries forward, so a chained fallback cannot bake in
      // the notice or discard the real history along with it (#224).
      previousSummary:
        stripCompactionFallbackNotice(terminal.summary) ??
        sourceInput.value.previousSummary,
    };
  }

  private async recoverCompactionFailure(
    entries: Entry[],
    budget: ContextBudget,
    reason: ContextCompactionReason,
    willRetry: boolean,
    preparation: ShapedPreparation | undefined,
    failureMessage: string,
    retentionMode: CompactionRetentionMode,
    failureReason: CompactionFailureReason = "summary_provider",
  ): Promise<boolean> {
    if (reason === "manual") {
      this.emitCompactionFailure(
        reason,
        preparation?.tokensBefore,
        failureMessage,
      );
      return false;
    }

    const fallbackPreparation = this.fallbackPreparation(
      entries,
      budget,
      preparation,
      retentionMode,
    );
    if (!fallbackPreparation) {
      this.emitCompactionFailure(reason, undefined, failureMessage);
      return false;
    }
    const throughMessageId = this.fullEntries.at(-1)?.id;
    if (!throughMessageId) {
      this.emitCompactionFailure(
        reason,
        fallbackPreparation.tokensBefore,
        "Compaction has no durable transcript boundary",
      );
      return false;
    }

    const checkpoint = this.createFallbackCheckpoint(
      fallbackPreparation,
      throughMessageId,
      Math.max(
        256,
        Math.min(
          COMPACTION_FALLBACK_MAX_SUMMARY_CHARS,
          Math.floor(budget.hardLimit * 0.75),
        ),
      ),
      retentionMode,
      budget,
      failureReason,
    );
    const persisted = await this.persistCheckpoint(
      checkpoint,
      reason,
      willRetry,
      true,
      "retained_tail",
    );
    if (persisted === "persisted") return true;
    if (persisted === "oversized") {
      this.emitCompactionFailure(
        reason,
        checkpoint.tokensBefore,
        "Automatic context recovery could not reduce the retained context below the safe model budget",
      );
    }
    return false;
  }

  private async generateCompaction(
    preparation: ShapedPreparation,
    signal: AbortSignal,
  ): Promise<Awaited<ReturnType<typeof compact>>> {
    const usageTurnId = this.turnId;
    const requestId = randomUUID();
    this.compactionRequestShape = undefined;
    this.compactionShapeLogged = false;
    const models = withCompactionRequestHeaders(
      this.models,
      this.provider,
      this.sessionId,
      (usage) => this.emit({ type: "usage", usage }, usageTurnId),
      (shape) => {
        this.compactionRequestShape = shape;
        this.compactionShapeLogged = true;
        this.emitCompactionDiagnostic("compaction_shape", requestId, {
          requestShape: "observed",
          ...shape,
        });
      },
    );
    try {
      const result = await compact(
        preparation,
        // The summary is a provider request like any other turn. The desktop
        // compaction adapter calls `completeSimple` directly instead of
        // `streamFn`, so headers have to ride on the collection.
        models,
        this.model,
        undefined,
        agentThinkingLevel(this.thinkingLevel),
        // Without a policy pi-ai returns the first failed response as-is, which
        // made a single dropped stream or 503 discard the whole summary (#543).
        // pi's classifier decides what is transient; the waits honour `signal`.
        COMPACTION_SUMMARY_RETRY_POLICY,
        undefined,
        signal,
      );
      if (!result.ok) {
        this.emitCompactionFailureDiagnostic(
          requestId,
          "summary_provider",
          preparation.tokensBefore,
          result.error,
        );
      }
      return result;
    } catch (error) {
      this.emitCompactionFailureDiagnostic(requestId, "summary_provider", preparation.tokensBefore, error);
      throw error;
    }
  }

  /**
   * Summarize a range whose prompt does not fit the provider window, however far
   * it was reduced. Each chunk is one pi summary request — same prompt, retry
   * policy, and headers as the single-pass path — and each carries the summary of
   * the chunk before it, so the chain converges on one summary covering every
   * message the checkpoint files behind its boundary. Only the last chunk is given
   * the range's file operations, so the file list is appended to the summary
   * exactly once.
   */
  private async generateChunkedCompaction(
    preparation: ShapedPreparation,
    chunks: AgentMessage[][],
    signal: AbortSignal,
  ): Promise<Awaited<ReturnType<typeof compact>>> {
    let summary = preparation.previousSummary;
    let usage: Usage | undefined;
    let details: unknown;
    for (const [index, messages] of chunks.entries()) {
      const last = index === chunks.length - 1;
      const step = await this.generateCompaction(
        {
          ...preparation,
          messagesToSummarize: messages,
          turnPrefixMessages: [],
          isSplitTurn: false,
          previousSummary: summary,
          fileOps: last ? preparation.fileOps : emptyFileOps(),
        },
        signal,
      );
      if (!step.ok) return step;
      summary = step.value.summary;
      usage = addSummaryUsage(usage, step.value.usage);
      if (last) details = step.value.details;
    }
    return {
      ok: true,
      value: {
        summary: summary ?? "",
        tokensBefore: preparation.tokensBefore,
        usage,
        retainedTail: preparation.retainedTail,
        details: toJsonValue(details),
      },
    };
  }

  /**
   * Produce a checkpoint without touching the session: no persistence, no
   * `activeCompaction` mutation, no events. Keeping generation separate from
   * installation is what lets a failed build fall through to the retained-tail
   * recovery path without having already changed the session.
   */
  private async buildCheckpoint(
    signal: AbortSignal,
    retentionMode: CompactionRetentionMode,
  ): Promise<CheckpointBuild> {
    this.compactionDiagnosticBudget = undefined;
    const entries = this.entriesWithCompaction();
    const context = buildSessionContext(entries, this.reasoningReplayIdentity());
    const budget = this.contextBudget(context.messages);
    const preparation = this.prepareCompactionInput(
      entries,
      budget,
      this.retainedUserMessageBudget(budget),
      retentionMode,
    );
    if (!preparation.ok || !preparation.value) {
      this.emitCompactionFailureDiagnostic(
        randomUUID(),
        preparation.ok ? "no_new_history" : "summary_budget",
        undefined,
        preparation.ok ? "No new context is available to compact" : preparation.error,
        {
          requestShape: "not_sent",
          hardLimit: budget.hardLimit,
          outputBudget: compactionSummaryOutputBudget({
            requestHeadroom: budget.requestHeadroom,
            modelMaxTokens: this.model.maxTokens,
          }),
          plannedChunks: 0,
        },
      );
      return {
        ok: false,
        entries,
        budget,
        message: preparation.ok
          ? "No new context is available to compact"
          : preparation.error.message,
        failureReason: "no_new_history",
        recoverable: true,
      };
    }

    if (this.compactionStrategy === "fresh_window") {
      return this.buildRolloverCheckpoint(entries, budget, preparation.value);
    }

    const summaryInput = this.fitSummaryInputToBudget(preparation.value, budget);
    // No single prompt fits. The range is summarized in chunks instead of giving
    // up on the model: only a range that cannot be planned at all — empty, or
    // needing more requests than the planner allows — still falls back (#827).
    const chunks = summaryInput
      ? undefined
      : this.planSummaryRequests(preparation.value, budget);
    this.compactionDiagnosticBudget = {
      hardLimit: budget.hardLimit,
      outputBudget: compactionSummaryOutputBudget({
        requestHeadroom: budget.requestHeadroom,
        modelMaxTokens: this.model.maxTokens,
      }),
      plannedChunks: chunks?.length ?? 1,
    };
    if (!summaryInput && !chunks) {
      this.emitCompactionFailureDiagnostic(
        randomUUID(),
        "summary_budget",
        preparation.value.tokensBefore,
        "Compaction summary input exceeds the safe model budget",
        {
          requestShape: "not_sent",
          hardLimit: budget.hardLimit,
          outputBudget: compactionSummaryOutputBudget({
            requestHeadroom: budget.requestHeadroom,
            modelMaxTokens: this.model.maxTokens,
          }),
          plannedChunks: 0,
        },
      );
      return {
        ok: false,
        entries,
        budget,
        preparation: preparation.value,
        tokensBefore: preparation.value.tokensBefore,
        message: "Compaction summary input exceeds the safe model budget",
        failureReason: "summary_budget",
        recoverable: true,
      };
    }

    let result: Awaited<ReturnType<typeof compact>>;
    try {
      result = summaryInput
        ? await this.generateCompaction(summaryInput, signal)
        : await this.generateChunkedCompaction(
            preparation.value,
            chunks!,
            signal,
          );
    } catch (error) {
      return {
        ok: false,
        entries,
        budget,
        preparation: preparation.value,
        tokensBefore: preparation.value.tokensBefore,
        message: error instanceof Error ? error.message : String(error),
        failureReason: "summary_provider",
        recoverable: !signal.aborted,
      };
    }
    if (!result.ok) {
      return {
        ok: false,
        entries,
        budget,
        preparation: preparation.value,
        tokensBefore: preparation.value.tokensBefore,
        message: result.error.message,
        failureReason: "summary_provider",
        recoverable: result.error.code !== "aborted",
      };
    }

    const throughMessageId = this.fullEntries.at(-1)?.id;
    if (!throughMessageId) {
      return {
        ok: false,
        entries,
        budget,
        preparation: preparation.value,
        tokensBefore: result.value.tokensBefore,
        message: "Compaction has no durable transcript boundary",
        recoverable: false,
      };
    }
    return {
      ok: true,
      entries,
      budget,
      preparation: preparation.value,
      checkpoint: this.createCheckpoint(
        preparation.value,
        throughMessageId,
        result.value.summary,
        result.value.usage,
        {
          ...(isRecord(result.value.details) ? result.value.details : {}),
          strategy: "summary" satisfies CompactionStrategy,
          retainedTailMode: retentionMode,
          ...this.retainedReasoningForCheckpoint(preparation.value),
        },
      ),
    };
  }

  /**
   * Roll the context over without summarizing it, the way Codex's token-budget
   * compaction does. No model request, so nothing here can fail on the provider
   * and the ADR 0049 summary fallback has nothing to catch. The rest of the
   * lifecycle is shared with the summary family: this still produces a durable
   * checkpoint, a `compaction_end`, and everything the user sees.
   */
  private buildRolloverCheckpoint(
    entries: Entry[],
    budget: ContextBudget,
    preparation: ShapedPreparation,
  ): CheckpointBuild {
    const throughMessageId = this.fullEntries.at(-1)?.id;
    if (!throughMessageId) {
      return {
        ok: false,
        entries,
        budget,
        preparation,
        tokensBefore: preparation.tokensBefore,
        message: "Compaction has no durable transcript boundary",
        recoverable: false,
      };
    }
    // Codex clears history outright. Retaining nothing is the point of this
    // family: it buys the whole window back instead of a summary's worth.
    const rollover: ShapedPreparation = { ...preparation, retainedTail: [] };
    return {
      ok: true,
      entries,
      budget,
      preparation: rollover,
      checkpoint: this.createCheckpoint(
        rollover,
        throughMessageId,
        CONTEXT_ROLLOVER_SUMMARY,
        undefined,
        {
          ...this.checkpointDetails(rollover),
          strategy: "fresh_window" satisfies CompactionStrategy,
          retainedTailMode: "completed_turn" satisfies CompactionRetentionMode,
        },
      ),
    };
  }

  /**
   * Install an already-generated checkpoint on the blocking path. The budget
   * recheck inside `persistCheckpoint` runs against the current transcript, so
   * a checkpoint built earlier is still validated against what it would
   * actually produce now.
   */
  private async installCheckpoint(
    build: CheckpointBuildSuccess,
    reason: ContextCompactionReason,
    willRetry: boolean,
    retentionMode: CompactionRetentionMode,
  ): Promise<boolean> {
    const mustFitSafeBudget =
      reason === "overflow" || build.budget.tokens >= build.budget.hardLimit;
    const persisted = await this.persistCheckpoint(
      build.checkpoint,
      reason,
      willRetry,
      mustFitSafeBudget,
    );
    if (persisted === "persisted" || persisted === "failed") {
      return persisted === "persisted";
    }
    return await this.recoverCompactionFailure(
      build.entries,
      build.budget,
      reason,
      willRetry,
      build.preparation,
      "The checkpoint did not reduce context below the safe request budget",
      retentionMode,
      "checkpoint_oversized",
    );
  }

  private async performCompaction(
    reason: ContextCompactionReason,
    willRetry: boolean,
    retentionMode: CompactionRetentionMode,
  ): Promise<boolean> {
    this.emit({ type: "compaction_start", reason });
    this.compactionAbort = new AbortController();
    let build: CheckpointBuild;
    try {
      build = await this.buildCheckpoint(this.compactionAbort.signal, retentionMode);
    } finally {
      this.compactionAbort = undefined;
    }
    if (!build.ok) {
      if (!build.recoverable) {
        this.emitCompactionFailure(reason, build.tokensBefore, build.message);
        return false;
      }
      return await this.recoverCompactionFailure(
        build.entries,
        build.budget,
        reason,
        willRetry,
        build.preparation,
        build.message,
        retentionMode,
        build.failureReason ?? "summary_provider",
      );
    }
    return await this.installCheckpoint(build, reason, willRetry, retentionMode);
  }

  async compactManually(): Promise<void> {
    if (this.disposed) throw new Error("runtime disposed");
    if (this.agent.state.isStreaming || this.compactionInProgress) {
      throw Object.assign(new Error("session already has an active turn"), {
        errorCode: "AGENT_BUSY",
      });
    }
    try {
      const ok = await this.runCompaction("manual", false);
      if (!ok) {
        throw Object.assign(new Error("context compaction failed"), {
          errorCode: "CONTEXT_COMPACTION_FAILED",
        });
      }
    } finally {
      if (this.agentActivity?.phase === "compacting") this.clearAgentActivity();
    }
  }

  /**
   * Fold pi-ai hostedSearch content blocks and message citations into the
   * current assistant bubble as `UiMessage.hostedSearch`, emitting a
   * full-frame message_update when the normalized state actually changed.
   * Search state transitions are low frequency, so a full frame costs less
   * than teaching every delta path about the field.
   */
  private applyHostedSearch(message: AssistantMessage): void {
    if (!this.currentAssistant) return;
    const next = hostedSearchFromMessage({
      content: message.content,
      citations: message.hostedSearchCitations,
    });
    if (!next) return;
    const previous = this.currentAssistant.hostedSearch;
    if (previous && JSON.stringify(previous) === JSON.stringify(next)) return;
    this.currentAssistant = {
      ...this.currentAssistant,
      hostedSearch: next,
    };
    this.emit({ type: "message_update", message: this.currentAssistant });
  }

  private async handleAgentEvent(event: AgentEvent) {
    this.forwardAgentEventToExtensions(event);
    switch (event.type) {
      case "agent_start":
        if (this.steeringContinuation) break;
        if (
          this.providerRetryInProgress ||
          this.overflowRecoveryInProgress ||
          this.silentTurnRerunInProgress ||
          this.progressTurnRerunInProgress
        ) {
          break;
        }
        this.emit({ type: "agent_start" });
        break;
      case "turn_start":
        if (
          this.providerRetryInProgress ||
          this.overflowRecoveryInProgress ||
          this.silentTurnRerunInProgress ||
          this.progressTurnRerunInProgress
        ) {
          break;
        }
        this.emit({ type: "turn_start" });
        break;
      case "message_start": {
        if (event.message.role === "assistant") {
          this.emitToolDrafts(this.toolDrafts.begin());
          this.clearAgentActivity();
          this.streamStartedAt = Date.now();
          const content = assistantContent((event.message as any).content);
          const retryingAssistant =
            this.providerRetryInProgress ||
            this.overflowRecoveryInProgress ||
            this.silentTurnRerunInProgress ||
            this.progressTurnRerunInProgress
              ? this.currentAssistant
              : undefined;
          const requestWaitMs =
            this.requestStartedAt !== undefined
              ? Math.max(0, Date.now() - this.requestStartedAt)
              : undefined;
          const cumulativeProviderWaitMs =
            requestWaitMs !== undefined ||
            retryingAssistant?.providerWaitMs !== undefined
              ? (retryingAssistant?.providerWaitMs ?? 0) + (requestWaitMs ?? 0)
              : undefined;
          const initialText =
            content.hasText && content.text.length > 0
              ? content.text
              : this.progressTurnRerunInProgress || this.overflowRecoveryInProgress
                ? retryingAssistant?.content ?? ""
                : content.text;
          this.currentAssistant = {
            id: retryingAssistant?.id ?? randomUUID(),
            role: "assistant",
            content: initialText,
            ...(content.hasThinking && content.thinking
              ? { thinking: content.thinking }
              : {}),
            createdAt: nowIso(),
            status: "streaming",
            modelId: this.provider.modelId,
            providerId: this.provider.id,
            ...(retryingAssistant?.modelStreamDurationMs !== undefined
              ? { modelStreamDurationMs: retryingAssistant.modelStreamDurationMs }
              : {}),
            ...(cumulativeProviderWaitMs !== undefined
              ? { providerWaitMs: cumulativeProviderWaitMs }
              : {}),
          };
          if (retryingAssistant) {
            // Keep one visible assistant bubble across the bounded retry. The
            // failed partial response is replaced instead of leaving a
            // duplicate error row when the second request succeeds. The same
            // applies to a silent-turn re-run: one bubble, no empty row.
            this.providerRetryInProgress = false;
            this.overflowRecoveryInProgress = false;
            this.silentTurnRerunInProgress = false;
            this.progressTurnRerunInProgress = false;
            this.emit({ type: "message_update", message: this.currentAssistant });
          } else {
            this.emit({ type: "message_start", message: this.currentAssistant });
          }
          this.applyHostedSearch(event.message);
        }
        // User messages are echoed and persisted by the desktop main process
        // (agentPrompt handler); re-emitting them here would duplicate the
        // bubble in the transcript since each emit mints a fresh id.
        break;
      }
      case "message_update": {
        if (this.currentAssistant && event.message.role === "assistant") {
          this.applyHostedSearch(event.message);
          const content = assistantContent((event.message as any).content);
          const previousText = this.currentAssistant.content;
          const previousThinking = this.currentAssistant.thinking ?? "";
          const nextText = content.hasText ? content.text : previousText;
          const nextThinking = content.hasThinking
            ? content.thinking
            : previousThinking;
          const textDelta = content.hasText
            ? cumulativeDelta(previousText, content.text)
            : { delta: "", reset: false };
          const thinkingDelta = content.hasThinking
            ? cumulativeDelta(previousThinking, content.thinking)
            : { delta: "", reset: false };
          this.currentAssistant = {
            ...this.currentAssistant,
            content: nextText,
            ...(nextThinking
              ? { thinking: nextThinking }
              : content.hasThinking
                ? { thinking: undefined }
                : {}),
            status: "streaming",
          };
          if (
            textDelta.delta ||
            thinkingDelta.delta ||
            textDelta.reset ||
            thinkingDelta.reset
          ) {
            this.emit({
              type: "message_update",
              message: this.currentAssistant,
              ...(textDelta.delta ? { deltaText: textDelta.delta } : {}),
              ...(thinkingDelta.delta ? { deltaThinking: thinkingDelta.delta } : {}),
              ...(textDelta.reset ? { resetText: true } : {}),
              ...(thinkingDelta.reset ? { resetThinking: true } : {}),
            });
          }
          this.emitToolDrafts(this.toolDrafts.observe(
            this.currentAssistant.id,
            event.message.content,
            event.assistantMessageEvent,
          ));
        }
        break;
      }
      case "message_end": {
        if (event.message.role === "user") {
          const steering = this.pendingSteering.get(event.message);
          const id = steering?.id ?? this.pendingUserMessageId ?? randomUUID();
          if (steering) {
            if (steering.toolNames.length) {
              this.activateDeferredTools(steering.toolNames);
              this.setAgentTools(this.activeTools());
            }
            this.pendingSteering.delete(event.message);
            // User input is now part of the model context: whatever the model
            // says next answers the user, not a completion notice, so the
            // ordinary response contract applies again.
            this.allowSilentCompletion = false;
          } else {
            this.pendingUserMessageId = undefined;
          }
          this.appendLiveEntry(id, event.message);
          break;
        }
        if (event.message.role === "toolResult") {
          this.appendLiveEntry(event.message.toolCallId || randomUUID(), event.message);
          break;
        }
        if (event.message.role === "assistant") {
          // Settle the response's drafts before anything else it emits: a call
          // that will execute waits for `tool_start`, every other one is gone.
          this.emitToolDrafts(this.toolDrafts.settle(
            event.message.content,
            toolCallsWillExecute(event.message.stopReason),
          ));
        }
        if (this.currentAssistant && event.message.role === "assistant") {
          const assistantId = this.currentAssistant.id;
          const content = assistantContent((event.message as any).content);
          // pi-agent-core encodes stream failures in the final message
          // (stopReason "error"/"aborted" + errorMessage) and resolves the
          // prompt normally, so this is where provider/model errors surface.
          const stopReason = event.message.stopReason;
          const localError = readLocalRequestErrorDetails(event.message);
          const overflow = !localError && isContextOverflow(
            event.message,
            effectiveModelContextWindow(this.model) || DEFAULT_CONTEXT_WINDOW,
          );
          const aborted = stopReason === "aborted" || localError?.causeName === "AbortError";
          const failed = !aborted && (stopReason === "error" || overflow);
          // The checklist reminder counts only once the request that carried
          // it succeeds; a retry after a failed response carries it again
          // (ADR 0355).
          if (!failed && !aborted) this.todoReminder = confirmTodoReminder(this.todoReminder);
          const errorMessage =
            failed &&
            typeof (event.message as any).errorMessage === "string" &&
            (event.message as any).errorMessage
              ? ((event.message as any).errorMessage as string)
              : failed
                ? "provider stream failed"
                : undefined;
          let classifiedError = overflow
            ? errorMessage
              ? classifyAgentError(errorMessage)
              : {
                  code: "CONTEXT_TOO_LARGE",
                  message:
                    "The provider rejected or truncated an oversized model context",
                  retriable: false,
                }
            : errorMessage
              ? classifyProviderError(event.message, this.providerResponseStatus)
              : undefined;
          const nextText = content.hasText
            ? content.text
            : this.currentAssistant.content;
          const nextThinking = content.hasThinking
            ? content.thinking
            : this.currentAssistant.thinking ?? "";
          // `nextText` may include text retained in a reused assistant bubble
          // from an earlier recovery attempt. Recovery classification must
          // inspect only the response that just ended, or a silent retry after
          // progress text would look non-silent forever.
          const responseText = content.hasText ? content.text : "";
          if (looksLikePseudoToolCall(nextText)) {
            // The visible text is a lost tool batch, not an answer. Logging it
            // separates "the model went quiet" from "the model tried to act and
            // the call never reached the host" when a session is reviewed.
            process.stderr.write(
              `[agent-runtime] assistant emitted a tool call as text (session=${this.sessionId} turn=${this.turnId})\n`,
            );
          }
          const usage = usageFromPi((event.message as any).usage as Usage | undefined);
          // Measure the estimator against this request: the parked estimate
          // describes the same context, and only a settled, non-aborted
          // response actually carried the request. Consumed either way, so a
          // failed attempt cannot pair with a later usage report.
          this.recordContextCalibration(usage, failed || aborted);
          const hostedSearch = hostedSearchFromMessage({
            content: event.message.content,
            citations: event.message.hostedSearchCitations,
          });
          if (hostedSearch) {
            const terminal = failed || aborted ? "failed" : "completed";
            for (const round of hostedSearch.rounds) {
              if (round.status === "searching") round.status = terminal;
            }
            hostedSearch.status = hostedSearch.rounds.some(
              (round) => round.status === "failed",
            )
              ? "failed"
              : "completed";
          }
          const endedAt = Date.now();
          const providerWaitMs =
            this.requestStartedAt !== undefined &&
            this.streamStartedAt !== undefined
              ? this.streamStartedAt - this.requestStartedAt
              : undefined;
          const streamMs =
            this.streamStartedAt !== undefined
              ? Math.max(0, endedAt - this.streamStartedAt)
              : undefined;
          const modelStreamDurationMs =
            (this.currentAssistant.modelStreamDurationMs ?? 0) +
            (streamMs ?? 0);
          if (classifiedError) {
            classifiedError = this.providerErrorWithDiagnostics(
              classifiedError,
              "stream",
              providerWaitMs,
              streamMs,
            );
          }
          // Only a completed response replenishes both budgets. Headers and
          // partial output must not let a repeatedly broken stream retry forever.
          if (!failed && !aborted) {
            this.providerTransientRetryAttempt = 0;
            this.providerRateLimitRetryAttempt = 0;
          }
          // Re-run an invisible answer once before surfacing a finished turn.
          const silence =
            !failed &&
            !aborted &&
            responseText.trim().length === 0 &&
            !messageRequestsTools(event.message);
          // A completion notice needs no acknowledgement, so its own reply may
          // stay silent (D446). The exception covers exactly that reply: the
          // first settled response spends it, whether silent, textual, or a
          // tool batch, so later replies in the same run answer tool results
          // or user input under the ordinary contract. A provider failure
          // keeps it for the retried attempt.
          const exemptSilence = silence && this.allowSilentCompletion;
          if (!failed && !aborted) this.allowSilentCompletion = false;
          const silentTurn = silence && !exemptSilence;
          if (silentTurn && !this.silentTurnRerunAttempted) {
            this.silentTurnRerunAttempted = true;
            this.pendingSilentTurnRerun = true;
            this.suppressSilentTurnRunEnd = true;
            // Hold the bubble open. The re-run streams into this same one, so
            // a recovered turn leaves no empty message behind in the
            // transcript and the user never learns it happened.
            this.currentAssistant = {
              ...this.currentAssistant,
              content: nextText,
              ...(nextThinking
                ? { thinking: nextThinking }
                : content.hasThinking
                  ? { thinking: undefined }
                  : {}),
              status: "streaming",
              modelId: this.provider.modelId,
              providerId: this.provider.id,
              ...(streamMs !== undefined ? { modelStreamDurationMs } : {}),
              ...(usage ? { usage } : {}),
            };
            this.emit({ type: "message_update", message: this.currentAssistant });
            this.streamStartedAt = undefined;
            break;
          }
          if (silentTurn) {
            // The re-run came back silent too. Stop guessing and say so: an
            // error row with a retriable code gives the UI its "continue"
            // affordance instead of leaving the user to invent one.
            classifiedError = this.providerErrorWithDiagnostics(
              {
                code: "EMPTY_MODEL_RESPONSE",
                message:
                  "The model ended its turn without producing any output",
                retriable: true,
              },
              "stream",
              providerWaitMs,
              streamMs,
            );
          }
          // Real tool work re-arms the nudges, so stalls separated by work are
          // independent episodes while pure narration stays bounded (ADR 0356).
          if (!failed && !aborted && messageRequestsTools(event.message)) {
            this.progressTurnNudges = 0;
          }
          // Agent turns: clearly forward-looking text without a tool call is
          // progress, not a final answer, so it never ends the run while the
          // nudge budget lasts (#43, ADR 0356). Plan and Goal negotiation turns
          // answer with the contract itself and stay terminal.
          const progressOnlyTurn =
            !failed &&
            !aborted &&
            !silentTurn &&
            this.mode === "agent" &&
            !this.silentTurnRerunAttempted &&
            this.progressTurnNudges < PROGRESS_TURN_NUDGE_LIMIT &&
            isProgressOnlyAssistantTurn(event.message);
          if (progressOnlyTurn) {
            this.progressTurnNudges += 1;
            this.pendingProgressTurnRerun = true;
            this.suppressProgressTurnRunEnd = true;
            this.currentAssistant = {
              ...this.currentAssistant,
              content: nextText,
              ...(nextThinking
                ? { thinking: nextThinking }
                : content.hasThinking
                  ? { thinking: undefined }
                  : {}),
              status: "streaming",
              modelId: this.provider.modelId,
              providerId: this.provider.id,
              ...(streamMs !== undefined ? { modelStreamDurationMs } : {}),
              ...(usage ? { usage } : {}),
            };
            this.emit({ type: "message_update", message: this.currentAssistant });
            this.streamStartedAt = undefined;
            break;
          }
          const canRecoverOverflow =
            this.compactionEnabled &&
            overflow &&
            !this.overflowRecoveryAttempted;
          if (canRecoverOverflow) {
            // Keep the failed response inside the same visible assistant bubble
            // while compaction prepares the retry. A provider overflow is an
            // internal recovery transition, not a terminal user-facing error.
            this.currentAssistant = {
              ...this.currentAssistant,
              content: nextText,
              ...(nextThinking
                ? { thinking: nextThinking }
                : content.hasThinking
                  ? { thinking: undefined }
                  : {}),
              status: "streaming",
              modelId: this.provider.modelId,
              providerId: this.provider.id,
              ...(streamMs !== undefined ? { modelStreamDurationMs } : {}),
              ...(usage ? { usage } : {}),
            };
            this.emit({ type: "message_update", message: this.currentAssistant });
            this.streamStartedAt = undefined;
            this.pendingOverflow = true;
            this.suppressOverflowRunEnd = true;
            break;
          }
          const emptyResponse = silentTurn;
          const diagnosticError = classifiedError;
          const retryProviderAttempt =
            !overflow &&
            diagnosticError !== undefined &&
            diagnosticError.details?.origin !== "local"
              ? this.claimProviderRetry(diagnosticError, "stream")
              : undefined;
          if (
            retryProviderAttempt !== undefined &&
            diagnosticError !== undefined
          ) {
            this.pendingProviderRetry = diagnosticError;
            this.suppressProviderRetryRunEnd = true;
            this.currentAssistant = {
              ...this.currentAssistant,
              content: nextText,
              ...(nextThinking
                ? { thinking: nextThinking }
                : content.hasThinking
                  ? { thinking: undefined }
                  : {}),
              status: "streaming",
              modelId: this.provider.modelId,
              providerId: this.provider.id,
              ...(streamMs !== undefined ? { modelStreamDurationMs } : {}),
              ...(usage ? { usage } : {}),
            };
            this.emit({ type: "message_update", message: this.currentAssistant });
            this.streamStartedAt = undefined;
            break;
          }
          // Pi 1.1.0 measures from request start with a monotonic clock. Keep the
          // sidecar stopwatch for stopped and older streams that have no final message.
          const piDurationMs = event.message.durationMs;
          const responseDurationMs =
            typeof piDurationMs === "number" &&
            Number.isFinite(piDurationMs) &&
            piDurationMs > 0
              ? piDurationMs
              : this.streamStartedAt !== undefined
                ? Math.max(0, endedAt - this.streamStartedAt)
                : undefined;
          const responseOutputTokens =
            aborted && (!usage || usage.outputTokens <= 0)
              ? estimateVisibleResponseOutputTokens({
                  content: nextText,
                  thinking: nextThinking,
                })
              : undefined;
          this.currentAssistant = {
            ...this.currentAssistant,
            content: nextText,
            ...(nextThinking
              ? { thinking: nextThinking }
              : content.hasThinking
                ? { thinking: undefined }
                : {}),
            status: failed || emptyResponse
              ? "error"
              : aborted
                ? "aborted"
                : "complete",
            modelId: this.provider.modelId,
            providerId: this.provider.id,
            ...(usage ? { usage } : {}),
            ...(responseDurationMs !== undefined ? { responseDurationMs } : {}),
            ...(streamMs !== undefined ? { modelStreamDurationMs } : {}),
            ...(responseOutputTokens !== undefined
              ? { responseOutputTokens }
              : {}),
            ...(classifiedError
              ? { error: classifiedError, isError: true }
              : {}),
            ...(hostedSearch ? { hostedSearch } : {}),
            // Signatures only describe this response's own blocks. A bubble
            // that kept text from an earlier recovery attempt no longer lines
            // up with them, so it keeps only the function-call signatures,
            // which are linked by call id rather than by text position.
            providerReplay: failed
              ? undefined
              : providerReplayForBubble(
                  captureAssistantProviderReplay((event.message as any).content),
                  nextText === content.text && nextThinking === content.thinking,
                ),
          };
          if (!this.currentAssistant.providerReplay) delete this.currentAssistant.providerReplay;
          this.emit({ type: "message_end", message: this.currentAssistant });
          this.activeProviderRetryAttempt = 0;
          this.streamStartedAt = undefined;
          this.currentAssistant = undefined;
          if (exemptSilence) {
            // Accepted silence is still nothing worth resending: keep it out
            // of the runtime entries, exactly as a restored transcript would,
            // and out of pi's transcript state so the next request carries no
            // empty assistant message. pi appends the message before it
            // notifies listeners; the identity check keeps this from touching
            // anything else should that order ever change.
            const messages = this.agent.state.messages;
            if (messages.at(-1) === event.message) {
              this.setAgentMessages(messages.slice(0, -1));
            }
          } else if (!failed && !aborted && !emptyResponse) {
            this.appendLiveEntry(assistantId, event.message);
          } else {
            this.turnHadError = true;
          }
          if (diagnosticError) {
            this.terminateParentTurn();
            this.emit({ type: "error", error: diagnosticError });
          }
        }
        break;
      }
      case "tool_execution_start": {
        const startedAt = Date.now();
        this.clearAgentActivity();
        this.activeToolCalls.set(event.toolCallId, {
          toolName: event.toolName,
          args: event.args,
          startedAt,
        });
        this.emit({
          type: "tool_start",
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          args: event.args,
        }, undefined, startedAt);
        break;
      }
      case "tool_execution_update":
        this.emit({
          type: "tool_update",
          toolCallId: event.toolCallId,
          partialResult: event.partialResult,
        });
        break;
      case "tool_execution_end":
        // The agent issues the follow-up provider request as soon as the tool
        // results are in, so this is the anchor for the next providerWaitMs.
        {
          const endedAt = Date.now();
          const activeTool = this.activeToolCalls.get(event.toolCallId);
          this.activeToolCalls.delete(event.toolCallId);
          if (
            this.activeToolCalls.size === 0 &&
            !this.disposed &&
            !this.runCancelled &&
            this.agentActivity?.phase !== "waiting-subagents"
          ) {
            this.setAgentActivity({ phase: "preparing", since: Date.now() });
          }
          const toolUsage = activeTool
            ? estimateToolTokenUsage(
                this.model,
                event.toolCallId,
                activeTool.toolName,
                activeTool.args,
                event.result,
                event.isError,
                endedAt,
              )
            : undefined;
          this.requestStartedAt = endedAt;
          this.emit({
            type: "tool_end",
            toolCallId: event.toolCallId,
            result: event.result,
            isError: event.isError,
            ...(toolUsage ? { toolUsage } : {}),
          }, undefined, endedAt);
          if (activeTool?.toolName === SUBAGENT_TOOL_NAME && isRecord(event.result)) {
            const details = event.result.details;
            const record = isRecord(details) && typeof details.delegationId === "string"
              ? this.delegations.get(details.delegationId)
              : undefined;
            if (record) {
              record.taskMessage = taskMessageSnapshot({
                ...activeTool,
                toolCallId: event.toolCallId,
                result: event.result,
                endedAt,
                ...(toolUsage ? { toolUsage } : {}),
              });
              // A fast delegate may settle before its Task tool_end arrives.
              this.publishDelegationSettlement(record);
            }
          }
        }
        break;
      case "turn_end":
        this.batchPlanner.settleBatch(event.message);
        if (
          this.suppressOverflowRunEnd ||
          this.suppressProviderRetryRunEnd ||
          this.suppressSilentTurnRunEnd ||
          this.suppressProgressTurnRunEnd ||
          this.keepTurnOpenForDelegates()
        )
          break;
        const subagentUsage = this.turnSubagentUsage;
        this.turnSubagentUsage = undefined;
        this.emit({
          type: "turn_end",
          ...(subagentUsage ? { subagentUsage } : {}),
        });
        break;
      case "agent_end":
        // Input admitted after pi's last queue poll still belongs to this turn.
        // Continue after the current run settles; never wake the follow-up FIFO.
        if (this.pendingSteering.size && this.acceptingSteering && !this.runCancelled && !this.turnHadError) break;
        if (
          this.suppressOverflowRunEnd ||
          this.suppressProviderRetryRunEnd ||
          this.suppressSilentTurnRunEnd ||
          this.suppressProgressTurnRunEnd ||
          this.keepTurnOpenForDelegates()
        )
          break;
        this.acceptingSteering = false;
        this.retainPendingSteering();
        this.autonomousExecution = false;
        this.clearAgentActivity();
        this.reportMutationTermination();
        this.emit({
          type: "agent_end",
          messageIds: [],
        });
        break;
      default:
        break;
    }
  }

  /**
   * The recovery guard stops the agent loop by terminating the tool batch, so
   * the turn would otherwise end on a failed tool card with nothing said. Give
   * it the same visible, retriable error row an empty response gets: the user
   * learns the agent stopped on purpose, and the UI keeps its continue
   * affordance (spec 18-line-anchored-edit-contract §9.3).
   */
  private reportMutationTermination(): void {
    const termination = this.pendingMutationTermination;
    if (!termination) return;
    this.pendingMutationTermination = undefined;
    const recovery = mutationTerminationAdvice(
      termination.kind,
      termination.lastErrorCode,
    );
    const message = mutationTerminationMessage(
      termination.kind,
      termination.target,
      termination.lastErrorCode,
    );
    const error = {
      code: "MUTATION_RETRY_BUDGET_EXHAUSTED",
      message,
      retriable: true,
      details: {
        kind: termination.kind,
        ...(termination.lastErrorCode
          ? { lastErrorCode: termination.lastErrorCode }
          : {}),
        recovery,
      },
    };
    this.terminateParentTurn();
    this.finalizeCurrentAssistant("error", error);
    this.emit({ type: "error", error });
  }

  /** Resolve a bubble left in "streaming" when the run dies without a
   * message_end (rejected prompt), so the transcript never sticks mid-stream. */
  private finalizeCurrentAssistant(
    status: "error" | "aborted",
    error?: ReturnType<typeof classifyAgentError>,
  ) {
    if (!this.currentAssistant) {
      if (status !== "error" || !error) return;
      this.currentAssistant = {
        id: randomUUID(),
        role: "assistant",
        content: "",
        createdAt: nowIso(),
        status,
        modelId: this.provider.modelId,
        providerId: this.provider.id,
        error,
        isError: true,
      };
      this.emit({ type: "message_start", message: this.currentAssistant });
    } else {
      const responseDurationMs =
        this.streamStartedAt !== undefined
          ? Math.max(0, Date.now() - this.streamStartedAt)
          : undefined;
      const modelStreamDurationMs =
        (this.currentAssistant.modelStreamDurationMs ?? 0) +
        (responseDurationMs ?? 0);
      const responseOutputTokens =
        status === "aborted"
          ? estimateVisibleResponseOutputTokens(this.currentAssistant)
          : undefined;
      this.currentAssistant = {
        ...this.currentAssistant,
        status,
        ...(responseDurationMs !== undefined ? { responseDurationMs } : {}),
        ...(responseDurationMs !== undefined
          ? { modelStreamDurationMs }
          : {}),
        ...(responseOutputTokens !== undefined
          ? { responseOutputTokens }
          : {}),
        ...(error ? { error, isError: true } : {}),
      };
    }
    this.emit({ type: "message_end", message: this.currentAssistant });
    // The failure path is where a slow turn matters most: a provider that
    // burns its retries before giving up shows here as a large providerWaitMs.
    this.streamStartedAt = undefined;
    this.currentAssistant = undefined;
  }

  /** Keep a pre-flight user message in context so a reused runtime and the
   * next turn both see it, even though no provider request was made. */
  private keepPreflightUserMessage(incomingUserMessage: AgentMessage): void {
    const userMessageId = this.pendingUserMessageId || randomUUID();
    this.pendingUserMessageId = undefined;
    this.appendLiveEntry(userMessageId, incomingUserMessage);
    this.setAgentMessages(this.liveSessionContext().messages);
  }
  private failCurrentPreflight(
    error: ReturnType<typeof classifyAgentError>,
  ): void {
    this.terminateParentTurn();
    this.finalizeCurrentAssistant("error", error);
    this.emit({ type: "error", error });
  }

  private failBeforeProviderRequest(
    incomingUserMessage: AgentMessage,
    error: ReturnType<typeof classifyAgentError>,
  ): void {
    this.keepPreflightUserMessage(incomingUserMessage);
    this.failCurrentPreflight(error);
  }

  /**
   * Start execution for a host-approved plan without creating a visible user
   * turn. pi-agent-core needs a user message before `continue()`, so the
   * instruction is appended only to this runtime's in-memory context. Main
   * never receives a user event for it and therefore cannot persist or render
   * it as a transcript row.
   */
  async executeApprovedPlan(
    execution: PlanExecution,
    durableTurnId: string,
  ): Promise<{ turnId: string }> {
    if (this.disposed) throw new Error("runtime disposed");
    this.assertNotRunning();
    this.retainPendingSteering();
    if (execution.sessionId !== this.sessionId) {
      throw Object.assign(new Error("approved plan belongs to another session"), {
        errorCode: "PLAN_EXECUTION_NOT_FOUND",
      });
    }
    if (!durableTurnId.trim()) {
      throw Object.assign(new Error("execution turn id required"), {
        errorCode: "TURN_NOT_FOUND",
      });
    }
    return this.trackTurnOperation(durableTurnId, () =>
      this.executeApprovedPlanTurn(execution, durableTurnId),
    );
  }

  private async executeApprovedPlanTurn(
    execution: PlanExecution,
    durableTurnId: string,
  ): Promise<{ turnId: string }> {
    // Keep every new user turn small. A capability loaded for the preceding
    // turn can be searched again when the new task actually needs it.
    this.subagentOverrideProviders = {};
    this.resetDeferredToolsForPrompt();
    // Claims are message-scoped: a later prompt must observe edited or newly
    // created instruction files instead of reusing a previous chain.
    this.pathInstructionClaims.clear();
    this.turnId = durableTurnId;
    this.acceptingSteering = true;
    this.pendingUserMessageId = undefined;
    this.gracefulStopRequested = false;
    this.runCancelled = false;
    this.resetRunRecoveryState();
    this.todoReminder = startTodoReminderRun(this.todoReminder, Date.now());
    this.turnEpoch += 1;
    this.delegations.abortPreviousTurns(this.turnEpoch);
    this.currentAssistant = undefined;
    this.requestStartedAt = Date.now();
    this.setMode("agent");
    this.autonomousExecution = true;

    const kind = execution.kind === "goal" ? "goal" : "plan";
    const instruction =
      kind === "goal"
        ? [
            "The user approved the goal contract below. Reach that goal now, autonomously.",
            `Use the host-created goal artifact at the workspace-relative path: ${execution.artifact.relativePath}`,
            `Approved goal title: ${execution.title}`,
            `Approval question: ${execution.question}`,
            "Treat the following Markdown as the exact approved contract. Do not renegotiate it, replace it with a new contract, or ask for approval again.",
            "<approved-goal-markdown>",
            execution.plan,
            "</approved-goal-markdown>",
            "Choose your own approach with the normal Agent tools. Then verify every acceptance criterion yourself, running the checks the contract names rather than assuming they pass.",
            "Keep working while a criterion is still unmet and you have an untried approach. Stop early only if a boundary in the contract blocks you or a criterion cannot be verified; say which one and why.",
            "Finish with a report that walks the acceptance criteria one by one, each marked met or unmet with the evidence you observed.",
          ].join("\n")
        : [
            "Execute the approved implementation plan now.",
            `Use the host-created plan artifact at the workspace-relative path: ${execution.artifact.relativePath}`,
            `Approved plan title: ${execution.title}`,
            `Approval question: ${execution.question}`,
            "Treat the following Markdown as the exact approved snapshot. Do not replace it with a new plan or ask for approval again.",
            "<approved-plan-markdown>",
            execution.plan,
            "</approved-plan-markdown>",
            "Implement the approved plan with the normal Agent tools, then report the result.",
          ].join("\n");
    const internalId = `approved-${kind}:${execution.id}`;
    const internalMessage: AgentMessage = {
      role: "user",
      content: instruction,
      timestamp: Date.now(),
    };
    this.appendLiveEntry(internalId, internalMessage);
    this.setAgentActivity({ phase: "starting", since: Date.now() });
    this.setAgentMessages(this.liveSessionContext().messages);
    if (this.automaticCompactionNeeded()) {
      const compacted = await this.runCompaction(
        "threshold",
        false,
        "active_turn",
      );
      if (!compacted) {
        if (this.compactionAborted) {
          this.terminateParentTurn();
          this.finalizeCurrentAssistant("aborted");
          return { turnId: this.turnId };
        }
        if (this.automaticCompactionWouldExceedHardLimit()) {
          this.failCurrentPreflight({
            code: "CONTEXT_COMPACTION_FAILED",
            message:
              "Automatic context compaction failed before approved plan execution",
            retriable: false,
          });
          return { turnId: this.turnId };
        }
      }
    }
    if (this.automaticCompactionWouldExceedHardLimit()) {
      this.failCurrentPreflight({
        code: "CONTEXT_TOO_LARGE",
        message:
          "The approved plan still exceeds the safe model context budget after compaction",
        retriable: false,
      });
      return { turnId: this.turnId };
    }
    await this.agent.continue();
    await this.waitForIdleAndSteering();
    // Same recovery contract as a user prompt: a plan execution that overflows,
    // hits a retriable stream failure, or comes back silent must not end as a
    // run with no end events at all.
    if (!(await this.runPendingRecoveries())) return { turnId: this.turnId };
    if (this.turnHadError) {
      this.terminateParentTurn();
      return { turnId: this.turnId };
    }
    await this.resumeAfterDelegations();
    return { turnId: this.turnId };
  }

  async prompt(
    input: string | RuntimePrompt,
    userMessageId?: string,
    durableTurnId?: string,
  ): Promise<{ turnId: string }> {
    if (this.disposed) throw new Error("runtime disposed");
    this.assertNotRunning();
    const turnId = durableTurnId?.trim() || randomUUID();
    return this.trackTurnOperation(turnId, async () => {
      try { return await this.promptTurn(input, userMessageId, turnId); }
      finally { await this.batchPlanner.drain(); }
    });
  }

  private async promptTurn(
    input: string | RuntimePrompt,
    userMessageId: string | undefined,
    durableTurnId: string,
  ): Promise<{ turnId: string }> {
    const selectedTools = this.selectedMcpTools(input);
    const modelInput = typeof input !== "string" && input.sessionMessage
      ? { ...input, text: formatSessionMessage(input.text, input.sessionMessage), sessionMessage: undefined }
      : input;
    this.retainPendingSteering();
    const nextTurnId = durableTurnId;
    this.turnId = nextTurnId;
    this.acceptingSteering = true;
    this.gracefulStopRequested = false;
    this.runCancelled = false;
    this.turnSubagentUsage = undefined;
    // Capabilities and path-scoped instruction claims belong to one prompt.
    this.subagentOverrideProviders = {};
    this.pathInstructionClaims.clear();
    this.pendingUserMessageId = userMessageId;
    this.resetRunRecoveryState();
    this.todoReminder = startTodoReminderRun(this.todoReminder, Date.now());
    this.autonomousExecution = false;
    const recovered = recoverMalformedToolCalls(this.agent.state.messages);
    if (recovered !== this.agent.state.messages) this.setAgentMessages(recovered);
    // Main resolves this provenance from the Host ledger. Never infer it from
    // prompt text, model output, extension content, or restored history.
    const origin = typeof input === "string" ? undefined : input.sessionMessage;
    this.allowSilentCompletion = origin?.kind === "completion" &&
      origin.targetSessionId === this.sessionId &&
      Boolean(origin.messageId?.trim() && origin.replyToMessageId?.trim());
    this.turnEpoch += 1;
    this.delegations.abortPreviousTurns(this.turnEpoch);
    this.requestStartedAt = Date.now();
    this.setAgentActivity({ phase: "starting", since: Date.now() });
    try {
      // Publish turn ownership before the first await. Status polling and Stop
      // must include capability negotiation, not observe a falsely idle turn.
      await this.batchPlanner.negotiate(Boolean(this.remoteWorkspace));
      if (this.runCancelled || this.disposed) throw turnAbortedError("Turn aborted during Host capability negotiation");
      this.rebuildToolCatalog();
      this.resetDeferredToolsForPrompt();
      if (selectedTools.length) this.activateDeferredTools(selectedTools);
      this.setAgentTools(this.activeTools());
      const content = promptContent(modelInput);
      const incomingUserMessage: AgentMessage = {
        role: "user",
        content,
        timestamp: Date.now(),
      };
      if (this.automaticCompactionNeeded([incomingUserMessage])) {
        const compacted = await this.runCompaction("threshold", false);
        if (!compacted) {
          if (this.compactionAborted) {
            // Stop landed during the pre-flight checkpoint. Keep the user's
            // message in context and end the turn as aborted, the same way a
            // stop during the provider request ends it (the catch below).
            this.keepPreflightUserMessage(incomingUserMessage);
            throw turnAbortedError("Turn aborted while compacting context");
          }
          // A soft-trigger summary failure is recoverable while the hard
          // provider budget still has room; retain the hard guard below.
          if (this.automaticCompactionWouldExceedHardLimit([incomingUserMessage])) {
            this.failBeforeProviderRequest(incomingUserMessage, {
              code: "CONTEXT_COMPACTION_FAILED",
              message: "Automatic context compaction failed before the model request",
              retriable: false,
            });
            return { turnId: this.turnId };
          }
        } else if (this.automaticCompactionWouldExceedHardLimit([incomingUserMessage])) {
          this.failBeforeProviderRequest(incomingUserMessage, {
            code: "CONTEXT_TOO_LARGE",
            message:
              "The pending prompt still exceeds the safe model context budget after compaction",
            retriable: false,
          });
          return { turnId: this.turnId };
        }
      }
      if (
        !this.compactionEnabled &&
        this.automaticCompactionWouldExceedHardLimit([incomingUserMessage])
      ) {
        this.failBeforeProviderRequest(incomingUserMessage, {
          code: "CONTEXT_TOO_LARGE",
          message:
            "The pending prompt exceeds the safe model context budget while automatic compaction is disabled",
          retriable: false,
        });
        return { turnId: this.turnId };
      }
      await this.extensionBeforeAgentStart(modelInput);
      if (this.runCancelled || this.disposed) {
        this.keepPreflightUserMessage(incomingUserMessage);
        throw turnAbortedError("Turn aborted during extension hooks");
      }
      if (typeof modelInput === "string") {
        await this.agent.prompt(modelInput);
      } else {
        // pi's `(text, images)` form appends every image after the text; the
        // message form keeps an inline image block where the user placed it,
        // which is the same content `promptContent` already built above.
        await this.agent.prompt(incomingUserMessage);
      }
      await this.waitForIdleAndSteering();
      void this.extensionRunner?.emit("agent_settled", { type: "agent_settled" });

      if (!(await this.runPendingRecoveries())) return { turnId: this.turnId };
      if (this.turnHadError) {
        this.terminateParentTurn();
        return { turnId: this.turnId };
      }
      await this.resumeAfterDelegations();
    } catch (err) {
      const classifiedError = classifyAgentError(err);
      const diagnosticError =
        classifiedError.code === "TURN_ABORTED"
          ? classifiedError
          : this.providerErrorWithDiagnostics(
              classifiedError,
              "request",
              this.requestStartedAt !== undefined
                ? Math.max(0, Date.now() - this.requestStartedAt)
                : undefined,
            );
      this.terminateParentTurn();
      this.finalizeCurrentAssistant(
        classifiedError.code === "TURN_ABORTED" ? "aborted" : "error",
        classifiedError.code === "TURN_ABORTED" ? undefined : diagnosticError,
      );
      if (classifiedError.code === "TURN_ABORTED") throw err;
      throw Object.assign(new Error(diagnosticError.message), diagnosticError);
    }
    return { turnId: this.turnId };
  }

  private async extensionBeforeAgentStart(input: string | RuntimePrompt): Promise<void> {
    const runner = this.extensionRunner;
    if (!runner) return;
    this.extensionProviderHeaders = undefined;
    if (runner.hasHandlers("before_provider_headers")) {
      // Handlers edit the headers object in place, as they do in the pi CLI.
      const headers: Record<string, string> = { ...(this.provider.headers ?? {}) };
      await runner.emit("before_provider_headers", { type: "before_provider_headers", headers });
      if (this.runCancelled || this.disposed) return;
      this.extensionProviderHeaders = { ...headers };
    }
    if (!runner.hasHandlers("before_agent_start")) return;
    const base = this.composeSystemPrompt();
    const prompt = await runner.emitBeforeAgentStart(
      typeof input === "string" ? input : input.text,
      base,
    );
    this.setAgentSystemPrompt(prompt ?? base);
  }
  /**
   * `before_provider_request` rides pi-ai's `onPayload`, `after_provider_response`
   * its `onResponse`, and the per-turn `before_provider_headers` result merges
   * into the request headers (spec 16 §6).
   */
  private withExtensionProviderHooks(
    options: SimpleStreamOptions,
    model: Model<any>,
  ): SimpleStreamOptions {
    const runner = this.extensionRunner;
    if (!runner) return options;
    const next: SimpleStreamOptions = { ...options };
    if (this.extensionProviderHeaders) {
      next.headers = mergeProviderHeaders(options.headers, this.extensionProviderHeaders);
    }
    if (runner.hasHandlers("before_provider_request")) {
      next.onPayload = async (payload, payloadModel) => {
        const base = await options.onPayload?.(payload, payloadModel);
        const current = base ?? payload;
        const replaced = await runner.emit<unknown>(
          "before_provider_request",
          { type: "before_provider_request", payload: current },
          (_acc, value) => value,
        );
        return replaced ?? base;
      };
    }
    if (runner.hasHandlers("after_provider_response")) {
      next.onResponse = async (response, responseModel) => {
        await options.onResponse?.(response, responseModel);
        void runner.emit("after_provider_response", {
          type: "after_provider_response",
          response,
          model: model as unknown,
        });
      };
    }
    return next;
  }

  /**
   * Same rejection the sidecar gives a second `agent.prompt` while a turn is
   * active, raised before any turn state is touched. pi's own busy check
   * would throw later, after `turnId`/`turnEpoch` had already moved on, and
   * that throw finalized the running assistant message as an error.
   */
  private assertNotRunning(): void {
    if (!this.getStatus().isRunning) return;
    throw Object.assign(new Error("session already has an active turn"), {
      rpcCode: -32000,
      errorCode: "AGENT_BUSY",
    });
  }

  /** Resolve attachments against the configuration of the running turn. */
  steeringContext(expectedTurnId: string): { projectPath?: string; remoteWorkspace?: { hostKey: string; path: string }; supportsVision: boolean } {
    if (
      this.disposed || !this.acceptingSteering || this.runCancelled ||
      this.turnHadError || !this.getStatus().isRunning ||
      !expectedTurnId || expectedTurnId !== this.turnId ||
      this.planningState === "awaiting_approval"
    ) {
      throw Object.assign(new Error("The target turn is no longer accepting input"), {
        errorCode: "TURN_NOT_FOUND",
      });
    }
    return { projectPath: this.projectPath, ...(this.remoteWorkspace ? { remoteWorkspace: this.remoteWorkspace } : {}), supportsVision: this.model.input.includes("image") };
  }

  steer(input: RuntimePrompt, expectedTurnId: string, message: UiMessage): { accepted: boolean; turnId: string } {
    this.steeringContext(expectedTurnId);
    const queued: AgentMessage = { role: "user", content: promptContent(input), timestamp: Date.now() };
    const toolNames = this.selectedMcpTools(input);
    this.pendingSteering.set(queued, { id: message.id, toolNames });
    this.agent.steer(queued);
    this.steeringWaitAbort?.abort();
    // Main persists this echo through the same outbox as assistant messages.
    this.emit({ type: "message_start", message });
    this.emit({
      type: "message_end", message,
      ...(this.currentAssistant?.status === "streaming"
        ? { precedingAssistant: { ...this.currentAssistant } } : {}),
    });
    return { accepted: true, turnId: this.turnId! };
  }

  private retainPendingSteering(): void {
    this.agent.clearSteeringQueue();
    for (const [message, pending] of this.pendingSteering) {
      if (!this.agent.state.messages.includes(message)) this.setAgentMessages([...this.agent.state.messages, message]);
      this.appendLiveEntry(pending.id, message);
    }
    this.pendingSteering.clear();

  }
  private async waitForIdleAndSteering(): Promise<void> {
    await this.agent.waitForIdle();
    if (!this.acceptingSteering || this.runCancelled || this.turnHadError) {
      this.retainPendingSteering();
      return;
    }
    // Recovery owns the next request when the previous response failed. Its
    // continuation will consume steering after repairing the context/backoff.
    if (this.suppressOverflowRunEnd || this.suppressProviderRetryRunEnd ||
        this.suppressSilentTurnRunEnd || this.suppressProgressTurnRunEnd) return;
    while (this.pendingSteering.size && this.acceptingSteering && !this.runCancelled && !this.turnHadError) {
      this.steeringContinuation = true;
      try {
        await this.agent.continue();
        await this.agent.waitForIdle();
        // The steering continuation may itself finish with a recoverable
        // provider/silent/overflow/progress failure. Let runPendingRecoveries
        // repair that assistant tail before another steering continuation.
        if (
          this.suppressOverflowRunEnd ||
          this.suppressProviderRetryRunEnd ||
          this.suppressSilentTurnRunEnd ||
          this.suppressProgressTurnRunEnd
        ) return;
      } finally {
        this.steeringContinuation = false;
      }
    }
  }

  async abort(): Promise<void> {
    const turnId = this.turnId;
    const settlement = turnId
      ? this.activeTurnSettlements.get(turnId)
      : undefined;
    this.acceptingSteering = false;
    this.gracefulStopRequested = false;
    this.runCancelled = true;
    this.steeringWaitAbort?.abort();
    this.extensionRunner?.cancelPending();
    this.resolvePendingAskTools();
    this.delegations.abortRunning();
    this.abandonPlanDebates();
    this.turnSubagentUsage = undefined;
    this.agent.abort();
    this.providerRetryAbort?.abort();
    if (this.compactionInProgress) this.compactionAborted = true;
    this.compactionAbort?.abort();
    // `agent.abort()` normally fires the signal each in-flight tool was handed,
    // and the tool executor reacts to that. When the signal does not reach a
    // tool, the executor keeps awaiting `tools.execute`, the turn never
    // settles, and this method never returns. The renderer awaits this RPC
    // before it clears the "processing" state, so one unyielding tool pinned
    // the whole session until it finished on its own (#1767). Drive the tools
    // from here as well, so a stop always releases them.
    for (const abortTool of [...this.activeToolAborts]) abortTool();
    await settlement;
  }

  private trackTurnOperation<T>(
    turnId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    let settle!: () => void;
    const settlement = new Promise<void>((resolve) => {
      settle = resolve;
    });
    this.activeTurnSettlements.set(turnId, settlement);
    let result: Promise<T>;
    try {
      result = operation();
    } catch (error) {
      if (this.activeTurnSettlements.get(turnId) === settlement) {
        this.activeTurnSettlements.delete(turnId);
      }
      settle();
      throw error;
    }
    return result.finally(() => {
      if (this.activeTurnSettlements.get(turnId) === settlement) {
        this.activeTurnSettlements.delete(turnId);
      }
      settle();
    });
  }

  /** Ask pi-agent-core to stop after the current assistant/tool turn. */
  requestGracefulStop(): { requested: boolean } {
    if (this.disposed || !this.agent.state.isStreaming) {
      return { requested: false };
    }
    this.acceptingSteering = false;
    this.gracefulStopRequested = true;
    return { requested: true };
  }

  /**
   * The model-visible context a BTW side question starts from (ADR 0346): the
   * transcript, tool declarations, and model binding the next main request
   * would use. Read-only: no host call, no journal write, no change to agent
   * state. Messages are deep copies; tools are shared because a side run
   * wraps them and never calls their `execute`.
   */
  sideQuestionSnapshot(): SideQuestionSnapshot {
    const next = this.nextRequestDeclarations(this.agent.state.messages);
    return {
      sessionId: this.sessionId,
      mode: this.mode,
      provider: this.provider,
      thinkingLevel: this.thinkingLevel,
      // A side question never inherits a pending checklist note (ADR 0355).
      messages: structuredClone(withTodoProgressNote(next.messages, undefined)),
      tools: next.tools,
      reasoningReplayIdentity: this.reasoningReplayIdentity(),
      mainTurnRunning: this.getStatus().isRunning,
    };
  }

  getStatus(): AgentStatus {
    return {
      sessionId: this.sessionId,
      isRunning:
        this.agent.state.isStreaming ||
        this.compactionInProgress ||
        this.agentActivity !== undefined ||
        (!this.turnHadError &&
          !this.runCancelled &&
          (this.delegations.running().length > 0 || this.pendingGateStarts > 0)),
      currentTurnId: this.turnId,
      modelId: this.provider.modelId,
      pendingToolConfirmations: 0,
      planningState: this.planningState,
      ...(this.pendingPlanId ? { pendingPlanId: this.pendingPlanId } : {}),
      ...(this.agentActivity ? { activity: this.agentActivity } : {}),
    };
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    const runner = this.extensionRunner;
    this.extensionRunner = undefined;
    const closingExtensions = runner?.dispose();
    this.streamSink.dispose();
    this.disposed = true;
    this.acceptingSteering = false;
    this.runCancelled = true;
    this.steeringWaitAbort?.abort();
    this.resolvePendingAskTools();
    this.delegations.abortRunning();
    // A disposed runtime owns no round: closing them here is what stops the
    // watchdog and the seats of a debate the process is walking away from.
    this.abandonPlanDebates();
    this.delegationWaitTargets = undefined;
    this.pathInstructionClaims.clear();
    this.failedHostToolCalls.clear();
    this.mutationFailureCounts.clear();
    this.mutationRecoveryGraces.clear();
    this.mutationOwners.clear();
    this.delegateMutationTerminations.clear();
    this.pendingMutationTermination = undefined;
    this.terminatingToolCalls.clear();
    this.delegateToolCalls.clear();
    this.appendedDelegationRowIds.clear();
    this.gracefulStopRequested = false;
    this.hostCloseUnsubscribe?.();
    this.hostCloseUnsubscribe = undefined;
    this.agent.abort();
    this.providerRetryAbort?.abort();
    this.cleanupActiveToolProgress();
    if (this.compactionInProgress) this.compactionAborted = true;
    this.compactionAbort?.abort();
    await closingExtensions;
  }
}
