import { expandMcpInvocation } from "../composer-mcp";
import { IPC, ErrorCodes, compactionRecordId, findSkillMentions, isGlobalPermissionMode, isRpcTimeoutError, normalizePlanExecutionModel, type AgentEventEnvelope, type AgentPromptRequest, type AgentSteerRequest, type UiMessage, type AgentQueuePushRequest, type AgentStopRequest, type AgentStopSubagentsRequest, type AskToolResolution, type GlobalPermissionMode, type MessageUsage, type PendingInteractiveRequests, type PlanDebateStartRequest, type PlanDebateEndRequest, type PlanDebateEndResult, type PlanDebateDeleteRequest, type PlanDebateDeleteResult, type PlanExecutionFinishStatus, type PlanResolutionResult, type PlanResolveRequest, type SessionSummary, type VoiceOrigin } from "@pi-harbor/shared";
import { REMOTE_SESSION_PREFIX, type AgentQueueDismissReviewedRequest, type AgentQueueListResult } from "@pi-harbor/shared";
import type { FinishTurn } from "../runtime/plans";
import { expandSlashInvocation, visionFromModelConfig, type ComposerTemplate } from "@pi-harbor/agent-runtime";
import { resolveSessionReferences } from "../session-references";
import {
  appendPromptFallbackPaths,
  durableUserMessageId,
  preparePromptAttachments,
  type PreparedPromptAttachment,
} from "../prompt-attachments";
import { executionFromResponse, resolveSessionMessageInput } from "@pi-harbor/host-runtime";
import type { AgentExtensionBridge } from "../agent-extensions";
import { ACCOUNT_DEVICE_DELIVERY, accountDeviceCeiling, type AgentHostBridge, type DeliverPrompt } from "../agent-host-bridge";
import type { AgentSidecar } from "../agent-sidecar";
import type { HostProcess } from "../host-process";
import type { Logger } from "../logger";
import type { PersistenceOutbox } from "../persistence-outbox";
import type { ComposerCommandService } from "./composer-ipc";
import type { IpcRegistrar } from "./types";

export type AgentIpcDependencies = {
  registrar: IpcRegistrar;
  getHost: () => HostProcess | null;
  getSidecar: () => AgentSidecar | null;
  getAgentHostBridge: () => AgentHostBridge | null;
  logger: Pick<Logger, "app">;
  agentExtensions: AgentExtensionBridge;
  cancelSessionTools: (sessionId: string, reason?: string) => void;
  persistenceOutbox: PersistenceOutbox;
  dataDir: string;
  activeTurns: Map<string, string>;
  completionNoticeTurns: Set<string>;
  recordTurnStart: (sessionId: string, turnId: string) => void;
  /** Whether the named turn can still start or steer host work. */
  isTurnDispatchable: (sessionId: string, turnId: string | null | undefined) => boolean;
  activeTurnUsages: Map<string, MessageUsage>;
  approvedExecutionIdsBySession: Map<string, string>;
  claimedExecutionSessions: Map<string, string>;
  resolveAgentRuntimeLaunch: (...args: any[]) => Promise<any>;
  acquireSessionOperation: (sessionId: string) => Promise<() => void>;
  finishTurn: FinishTurn;
  /**
   * Record a cancellation before the cancel request is issued, so a terminal
   * event arriving while it is in flight cannot restate the abort as a
   * completion. A session without a live turn locks nothing.
   */
  lockAbortReason: (sessionId: string, turnId: string | null | undefined) => void;
  finishApprovedExecution: (executionId: string, status: PlanExecutionFinishStatus, errorCode?: string) => Promise<void>;
  dispatchApprovedPlan: (execution: unknown) => Promise<void>;
  dispatchExecutionForProposal: (proposalId: string) => Promise<void>;
  emitAgentEvent: (envelope: AgentEventEnvelope) => void;
  setNotificationViewingSessionId: (sessionId: string | null) => void;
  optionalWorkspaceRoot: () => Promise<string | null>;
  composerCommandService: Pick<ComposerCommandService, "buildComposerCommands">;
  loadComposerTemplatesCached: (root: string | null) => Promise<ComposerTemplate[]>;
};

function rejectNativeAgentOperation(sessionId: string): void {
  if (sessionId.startsWith("native-pi:")) {
    throw Object.assign(new Error("Operation is unsupported for native Pi sessions"), { errorCode: "NATIVE_PI_UNSUPPORTED" });
  }
}

function requireLocalQueueSession(sessionId: string): void {
  if (typeof sessionId !== "string" || !sessionId || sessionId.trim() !== sessionId) {
    throw Object.assign(new Error("Invalid queue session"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
  }
  rejectNativeAgentOperation(sessionId);
  if (sessionId.startsWith(REMOTE_SESSION_PREFIX)) {
    throw Object.assign(new Error("Remote queue cannot use the local Host"), { errorCode: "FORBIDDEN" });
  }
}

function parseVoiceOrigin(value: unknown): VoiceOrigin | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw Object.assign(new Error("voiceOrigin is invalid"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
  }
  const origin = value as Record<string, unknown>;
  const keys = Object.keys(origin);
  if (
    keys.length !== 2 ||
    !keys.includes("callId") ||
    !keys.includes("operationId") ||
    typeof origin.callId !== "string" || !origin.callId.trim() || origin.callId.length > 128 ||
    typeof origin.operationId !== "string" || !origin.operationId.trim() || origin.operationId.length > 128
  ) {
    throw Object.assign(new Error("voiceOrigin is invalid"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
  }
  return { callId: origin.callId, operationId: origin.operationId };
}

/** Register prompt, agent lifecycle, queue, approval and plan channels. */
export function registerAgentIpc({
  registrar,
  getHost,
  getSidecar,
  getAgentHostBridge,
  logger,
  agentExtensions,
  cancelSessionTools,
  persistenceOutbox,
  dataDir,
  activeTurns,
  completionNoticeTurns,
  recordTurnStart,
  isTurnDispatchable,
  activeTurnUsages,
  approvedExecutionIdsBySession,
  claimedExecutionSessions,
  resolveAgentRuntimeLaunch,
  acquireSessionOperation,
  finishTurn,
  lockAbortReason,
  finishApprovedExecution,
  dispatchApprovedPlan,
  dispatchExecutionForProposal,
  emitAgentEvent,
  setNotificationViewingSessionId,
  optionalWorkspaceRoot,
  composerCommandService,
  loadComposerTemplatesCached,
}: AgentIpcDependencies): DeliverPrompt {
  let host: HostProcess | null = null;
  let sidecar: AgentSidecar | null = null;
  let agentHostBridge: AgentHostBridge | null = null;
  const handle = (channel: string, fn: (...args: any[]) => Promise<any>) => {
    registrar.handle(channel, async (...args) => {
      host = getHost();
      sidecar = getSidecar();
      agentHostBridge = getAgentHostBridge();
      return fn(...args);
    });
  };
  handle(IPC.invoke.agentSteer, async (req: AgentSteerRequest, source?: unknown) => {
    if (!host || !sidecar) throw new Error("backend unavailable");
    if (
      !req?.sessionId || typeof req.content !== "string" || !req.expectedTurnId ||
      (!req.content.trim() && !req.attachments?.length)
    ) {
      throw Object.assign(new Error("Steering input and expectedTurnId required"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    const voiceOrigin = parseVoiceOrigin(req.voiceOrigin);
    // A steering input belongs to the turn it names: it is refused once that
    // turn was cancelled, has started finalizing, or no longer owns the session.
    if (!isTurnDispatchable(req.sessionId, req.expectedTurnId)) {
      throw Object.assign(new Error("The target turn has ended"), {
        errorCode: ErrorCodes.TURN_NOT_FOUND,
      });
    }
    const context = await sidecar.call<{ projectPath?: string; remoteWorkspace?: unknown; supportsVision: boolean }>(
      "agent.steeringContext", { sessionId: req.sessionId, expectedTurnId: req.expectedTurnId },
    );
    const localProjectPath = context.remoteWorkspace ? undefined : context.projectPath;
    const mcpExpansion = source !== ACCOUNT_DEVICE_DELIVERY && /^\/mcp:\S/.test(req.content)
      ? expandMcpInvocation(
          req.content,
          await composerCommandService.buildComposerCommands(localProjectPath ?? null, {
            remote: Boolean(context.remoteWorkspace),
          }),
          Boolean(req.attachments?.length),
        )
      : null;
    // The inline text the user's draft carried decides both what the message
    // shows and where each image block sits in the prompt.
    const steerContent = mcpExpansion?.expanded ?? req.content;
    const prepared = await preparePromptAttachments(
      dataDir, req.sessionId, localProjectPath, req.attachments ?? [],
      context.supportsVision, steerContent,
    );
    const session = await host.call<{ session?: { messages?: UiMessage[] } }>("session.get", {
      id: req.sessionId, messageLimit: 1,
    });
    const message: UiMessage = {
      id: durableUserMessageId(req.messageId, session.session?.messages ?? []),
      role: "user",
      content: steerContent,
      ...(mcpExpansion ? { command: mcpExpansion.command } : {}),
      status: "complete",
      createdAt: new Date().toISOString(),
      steering: true,
      ...(prepared.length ? { attachments: prepared.map((attachment) => attachment.message) } : {}),
      ...(voiceOrigin ? { voiceOrigin } : {}),
    };
    // Revalidate inside the runtime after all file/host IO. A stale target must
    // never turn into a normal prompt or alter the next turn's configuration.
    return sidecar.call<{ accepted: boolean; turnId: string }>("agent.steer", {
      sessionId: req.sessionId, expectedTurnId: req.expectedTurnId, message,
      content: appendPromptFallbackPaths(steerContent, prepared),
      ...(mcpExpansion ? { mcpServerIds: mcpExpansion.mcpServerIds, mcpToolNames: mcpExpansion.mcpToolNames } : {}),
      attachments: prepared.filter((attachment) => attachment.inlineData).map((attachment) => ({
        path: attachment.message.ref, name: attachment.message.name, kind: attachment.message.kind,
        mimeType: attachment.message.mimeType, size: attachment.message.size, data: attachment.inlineData,
        ...(attachment.message.inlinePath ? { inlinePath: attachment.message.inlinePath } : {}),
      })),
    });
  });

  const admitting = new Map<string, ReturnType<AgentHostBridge["startPrompt"]>>();
  handle(IPC.invoke.agentPrompt, async (req: AgentPromptRequest) => {
    if (!sidecar) throw new Error("sidecar unavailable");
    const voiceOrigin = parseVoiceOrigin(req.voiceOrigin);
    if (req.sessionId.startsWith("native-pi:")) {
      // Desktop-managed MCP servers are not installed in native Pi sessions.
      if (/^\/mcp:\S/.test(req.content)) expandMcpInvocation(req.content, []);
      if (voiceOrigin) {
        throw Object.assign(new Error("Live Voice work is unsupported for native Pi sessions"), {
          errorCode: "NATIVE_PI_UNSUPPORTED",
        });
      }
      if (req.sessionMessageId || req.truncateFromMessageId || req.truncateBefore !== undefined || req.attachments?.length) {
        throw Object.assign(new Error("Native Pi continuation currently supports text prompts only"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      setNotificationViewingSessionId(req.sessionId);
      return sidecar.call("agent.prompt", {
        sessionId: req.sessionId,
        content: req.content,
        userMessageId: req.messageId,
      });
    }
    if (!host) throw new Error("host unavailable");
    if (!agentHostBridge) throw new Error("agent host unavailable");
    const pending = agentHostBridge.startPrompt({ ...req, voiceOrigin });
    admitting.set(req.sessionId, pending);
    try {
      return await pending;
    } finally {
      if (admitting.get(req.sessionId) === pending) admitting.delete(req.sessionId);
    }
  });

  // Main-only port. Queue drains can run before the first renderer invocation.
  const deliverPrompt: DeliverPrompt = async (req, source) => {
    const host = getHost();
    const sidecar = getSidecar();
    const accountDevice = source === ACCOUNT_DEVICE_DELIVERY;
    rejectNativeAgentOperation(req.sessionId);
    if (!sidecar) throw new Error("sidecar unavailable");
    const voiceOrigin = parseVoiceOrigin(req.voiceOrigin);
    if (!host) throw new Error("host unavailable");
    const releaseSessionOperation = await acquireSessionOperation(req.sessionId);
    try {
    const sessionMessage = await resolveSessionMessageInput(host, req);
    // Install the renderer's prompt-time snapshot before any asynchronous
    // setup. This closes the gap where a fast completion could beat the
    // effect that reports the active chat session. Missing or mismatched
    // context is deliberately fail-safe.
    const requestedViewingSessionId =
      typeof req.viewingSessionId === "string" ? req.viewingSessionId.trim() : "";
    setNotificationViewingSessionId(
      requestedViewingSessionId && requestedViewingSessionId === req.sessionId
        ? requestedViewingSessionId
        : null,
    );
    const settings = await host.call<any>("settings.get");
    const sessionResult = await host.call<{ session?: any }>("session.get", {
      id: req.sessionId,
      messageLimit: 1,
    });
    let session = sessionResult.session;
    if (!session) {
      throw Object.assign(new Error("Session not found"), {
        errorCode: ErrorCodes.NOT_FOUND,
      });
    }
    // Validate explicit MCP selection before a turn or history replacement.
    // Use the session's project, never the currently focused renderer project.
    const mcpExpansion = !accountDevice && !sessionMessage && /^\/mcp:\S/.test(req.content)
      ? expandMcpInvocation(
          req.content,
          await composerCommandService.buildComposerCommands(
            !session.remoteWorkspace && typeof session.projectPath === "string" ? session.projectPath.trim() || null : null,
            { remote: Boolean(session.remoteWorkspace) },
          ),
          Boolean(req.attachments?.length),
        )
      : null;

    const truncateFromMessageId =
      typeof req.truncateFromMessageId === "string"
        ? req.truncateFromMessageId.trim()
        : "";
    const truncateBefore =
      typeof req.truncateBefore === "number" &&
      Number.isFinite(req.truncateBefore) &&
      req.truncateBefore >= 0
        ? Math.floor(req.truncateBefore)
        : undefined;
    if (truncateFromMessageId || truncateBefore !== undefined) {
      cancelSessionTools(req.sessionId, "Session turn was replaced");
      // Host-owned cut: the kept prefix never crosses the JSON-RPC pipe
      // (issue #211). Abort any leftover running turn first so beginTurn
      // cannot see AGENT_BUSY after a timed-out retry.
      //
      // Capture the target turn and lock the abort reason before the cancel
      // request, as the plain abort path does: a terminal event arriving while
      // the request is in flight must not restate this abort as a completion.
      const regenerateTurnId = activeTurns.get(req.sessionId);
      lockAbortReason(req.sessionId, regenerateTurnId);
      if (sidecar) {
        await sidecar
          .call("agent.abort", { sessionId: req.sessionId })
          .catch(() => undefined);
      }
      if (regenerateTurnId) {
        await finishTurn(req.sessionId, "aborted", "TURN_ABORTED", {
          turnId: regenerateTurnId,
        });
      }

      try {
        await persistenceOutbox.flush(() => host);
        const truncated = await host.call<{
          revision?: {
            rootUserId?: string;
            revisionCount?: number;
            activeRevision?: number;
          } | null;
        }>("session.truncateFrom", {
          sessionId: req.sessionId,
          ...(truncateFromMessageId ? { fromMessageId: truncateFromMessageId } : {}),
          ...(truncateBefore !== undefined ? { truncateBefore } : {}),
        });
        const revision = truncated.revision;
        if (
          revision?.rootUserId &&
          typeof revision.revisionCount === "number" &&
          typeof revision.activeRevision === "number"
        ) {
          (req as any).__revisionMeta = {
            rootUserId: revision.rootUserId,
            revisionCount: revision.revisionCount,
            activeRevision: revision.activeRevision,
          };
        }
      } catch (error) {
        logger.app("persistence", "warn", "truncate regenerate transcript failed", {
          sessionId: req.sessionId,
          data: String(error),
        });
        throw error;
      }
      if (sidecar) {
        sidecar.clearProjectInstructionRoot(req.sessionId);
        sidecar.clearVendorAuthBindings(req.sessionId);
        await sidecar
          .call("agent.disposeSession", { sessionId: req.sessionId })
          .catch(() => undefined);
      }
      const refreshed = await host.call<{ session?: any }>("session.get", {
        id: req.sessionId,
        messageLimit: 1,
      });
      session = refreshed.session ?? session;
    }

    const launch = await resolveAgentRuntimeLaunch(
      req.sessionId,
      session,
      settings,
    );
    sidecar.setProjectInstructionRoot(req.sessionId, launch.workspaceRoot ?? launch.projectPath);

    // Open a durable turn row, then persist the user message under it.
    // Recheck inside the session lock in case it tightened since admission.
    const permissionCeiling = accountDevice
      ? accountDeviceCeiling(session.permissionMode, req.permissionMode)
      : req.permissionMode;
    const turn = await host.call<{ turnId?: string }>("session.beginTurn", {
      sessionId: req.sessionId,
      providerId: launch.providerId,
      modelId: launch.modelId,
      ...(sessionMessage ? { sessionMessageId: sessionMessage.origin.messageId } : {}),
      ...(permissionCeiling ? { permissionCeiling } : {}),
    });
    const durableTurnId = String(turn?.turnId ?? "").trim();
    if (!durableTurnId) {
      throw new Error("session.beginTurn returned no turn");
    }
    activeTurns.set(req.sessionId, durableTurnId);
    recordTurnStart(req.sessionId, durableTurnId);
    activeTurnUsages.delete(req.sessionId);

    // Slash expansion (D123, ADR 0024): templates expand before persistence
    // so reseed replays exactly what the model saw; the typed form rides along
    // as `command` for transcript display. Skill aliases are converted into a
    // short model instruction that makes the existing Skill tool call
    // explicit, while the typed form remains the visible transcript chip.
    // Builtin/plugin slash aliases never reach this channel, and unknown
    // /names stay literal text.
    let promptContent = mcpExpansion?.expanded ?? sessionMessage?.content ?? req.content;
    let slashCommand: string | undefined = mcpExpansion?.command;
    let skillMentions: UiMessage["skillMentions"];
    if (!accountDevice && !sessionMessage && !mcpExpansion && /(^|\s)\/\S/.test(req.content)) {
      try {
        const root = await optionalWorkspaceRoot();
        const commandEnd = req.content.search(/\s/);
        const commandName = req.content.startsWith("/")
          ? req.content.slice(1, commandEnd === -1 ? undefined : commandEnd)
          : "";
        const commands = await composerCommandService.buildComposerCommands(
          session.remoteWorkspace ? null : launch.projectPath ?? root,
          { remote: Boolean(session.remoteWorkspace) },
        );
        const command = commands.find((item) => item.name === commandName);
        const activeSkills = new Map(
          commands.flatMap((item) => item.kind === "skill" && item.skillId
            ? [[item.name, item.skillId] as const]
            : []),
        );
        const mentions = findSkillMentions(req.content, activeSkills);
        if (mentions.length > 0 && (!command || command.kind === "skill")) {
          let body = "";
          let end = 0;
          for (const mention of mentions) {
            body += req.content.slice(end, mention.start);
            end = mention.end;
          }
          body = (body + req.content.slice(end)).trim();
          const ids = [...new Set(mentions.map((mention) => mention.id))];
          promptContent = [
            `Call the \`Skill\` tool with each of these ids before answering this request, in order: ${ids.map((id) => JSON.stringify(id)).join(", ")}. Follow the loaded skill instructions.`,
            body,
          ]
            .filter(Boolean)
            .join("\n\n");
          slashCommand = req.content;
          skillMentions = mentions;
        } else if (req.content.startsWith("/")) {
          const templates = await loadComposerTemplatesCached(root);
          const expansion = expandSlashInvocation(req.content, templates);
          if (expansion) {
            promptContent = expansion.expanded;
            slashCommand = expansion.command;
          }
        }
      } catch (error) {
        logger.app("session", "warn", "slash expansion failed; sending literal text", {
          sessionId: req.sessionId,
          data: String(error),
        });
      }
    }

    // The binding's image override already shaped this modelConfig, so the
    // transport gate and the settings switch cannot disagree.
    const supportsVision = visionFromModelConfig(
      launch.sidecarParams.provider.modelConfig,
    );
    let preparedAttachments: PreparedPromptAttachment[];
    try {
      preparedAttachments = await preparePromptAttachments(
        dataDir,
        req.sessionId,
        !session.remoteWorkspace && typeof session.projectPath === "string" && session.projectPath.trim()
          ? session.projectPath.trim()
          : undefined,
        req.attachments ?? [],
        supportsVision,
        // The text the durable message will hold: an image chip the Composer
        // left inline keeps its place in the prompt and in the transcript.
        promptContent,
      );
    } catch (error) {
      await finishTurn(req.sessionId, "error", (error as any)?.errorCode, {
        turnId: durableTurnId,
      });
      throw error;
    }
    // A `pi-harbor://session/<id>` link in the draft becomes a bounded excerpt
    // that travels with this message from now on (issue #1324). A skipped link
    // stays plain text; nothing else about the prompt changes.
    const sessionReferences = accountDevice ? [] : await resolveSessionReferences({
      host,
      logger,
      sessionId: req.sessionId,
      projectPath:
        typeof session.projectPath === "string" && session.projectPath.trim()
          ? session.projectPath.trim()
          : undefined,
      content: req.content,
    });
    const modelContent = appendPromptFallbackPaths(
      promptContent,
      preparedAttachments,
    );

    // Persist user message
    const revisionMeta = (req as any).__revisionMeta as
      | {
          rootUserId?: string;
          revisionCount?: number;
          activeRevision?: number;
        }
      | undefined;
    // The renderer already shows this row under its own id (D288); persisting
    // and echoing under the same id lets the echo replace it in place.
    const userMessage = {
      id: durableUserMessageId(
        req.messageId,
        Array.isArray(session.messages) ? session.messages : [],
      ),

      role: "user" as const,
      content: promptContent,
      ...(sessionMessage ? { sessionMessage: sessionMessage.origin } : {}),
      createdAt: new Date().toISOString(),
      status: "complete" as const,
      ...(preparedAttachments.length || sessionReferences.length
        ? {
            attachments: [
              ...preparedAttachments.map((attachment) => attachment.message),
              ...sessionReferences,
            ],
          }
        : {}),
      ...(voiceOrigin ? { voiceOrigin } : {}),
      ...(slashCommand ? { command: slashCommand } : {}),
      ...(skillMentions ? { skillMentions } : {}),
      ...(revisionMeta?.revisionCount
        ? {
            revisionRootId: revisionMeta.rootUserId,
            revisionCount: revisionMeta.revisionCount,
            activeRevision: revisionMeta.activeRevision,
          }
        : {}),
    };
    try {
      await host.call("session.appendMessage", {
        sessionId: req.sessionId,
        message: userMessage,
        turnId: durableTurnId,
      });
    } catch (error) {
      await finishTurn(
        req.sessionId,
        "error",
        (error as { data?: { errorCode?: string }; errorCode?: string })?.data
          ?.errorCode ??
          (error as { errorCode?: string })?.errorCode,
        { turnId: durableTurnId },
      );
      // A turn whose user message could not be appended must not be started:
      // restarting it here would run a prompt the transcript does not contain.
      throw error;
    }
    emitAgentEvent({
      sessionId: req.sessionId,
      ts: Date.now(),
      event: { type: "message_start", message: userMessage },
    } satisfies AgentEventEnvelope);
    emitAgentEvent({
      sessionId: req.sessionId,
      ts: Date.now(),
      event: { type: "message_end", message: userMessage },
    } satisfies AgentEventEnvelope);

    let result: { accepted: boolean; turnId: string };
    const isTrustedCompletionNotice =
      sessionMessage?.origin.kind === "completion" &&
      sessionMessage.origin.targetSessionId === req.sessionId &&
      Boolean(
        sessionMessage.origin.messageId.trim() &&
        sessionMessage.origin.replyToMessageId?.trim(),
      );
    // sessionMessage was resolved from the Host ledger above; keep this
    // provenance Main-owned and tied to the durable turn, never the prompt text.
    if (isTrustedCompletionNotice) completionNoticeTurns.add(durableTurnId);
    try {
      result = await sidecar.call<{ accepted: boolean; turnId: string }>(
        "agent.prompt",
        {
          ...launch.sidecarParams,
          // The host-created durable turn is the approval identity used by
          // Rust. The runtime must not replace it with a provider-local UUID.
          turnId: durableTurnId,
          content: modelContent,
          ...(mcpExpansion ? { mcpServerIds: mcpExpansion.mcpServerIds, mcpToolNames: mcpExpansion.mcpToolNames } : {}),
          ...(sessionMessage ? { sessionMessage: sessionMessage.origin } : {}),
          attachments: [
            ...preparedAttachments
              .filter((attachment) => attachment.inlineData)
              .map((attachment) => ({
                path: attachment.message.ref,
                name: attachment.message.name,
                kind: attachment.message.kind,
                mimeType: attachment.message.mimeType,
                size: attachment.message.size,
                data: attachment.inlineData,
                ...(attachment.message.inlinePath
                  ? { inlinePath: attachment.message.inlinePath }
                  : {}),
              })),
            // A referenced conversation crosses the sidecar as quoted text for
            // this turn; the durable record above keeps it for later turns.
            ...sessionReferences.map((attachment) => ({
              path: attachment.ref,
              name: attachment.name,
              kind: attachment.kind,
              text: attachment.text,
            })),
          ],
          userMessageId: userMessage.id,
          ...(permissionCeiling ? { permissionMode: permissionCeiling } : {}),
        },
      );
    } catch (e) {
      completionNoticeTurns.delete(durableTurnId);
      await finishTurn(req.sessionId, "error", (e as any)?.errorCode, {
        turnId: durableTurnId,
      });
      throw e;
    }
    logger.app("session", "info", "prompt accepted", {
      sessionId: req.sessionId,
      turnId: result.turnId,
      data: { providerId: launch.providerId, modelId: launch.modelId },
    });
    return result;
    } finally {
      releaseSessionOperation();
    }
  };

  handle(IPC.invoke.agentCompact, async (req: { sessionId: string }) => {
    rejectNativeAgentOperation(req.sessionId);
    if (!host || !sidecar) throw new Error("backend unavailable");
    if (activeTurns.has(req.sessionId)) {
      throw Object.assign(new Error("Session already has an active turn"), {
        errorCode: ErrorCodes.AGENT_BUSY,
      });
    }
    const settings = await host.call<any>("settings.get");
    const detail = await host.call<{ session?: any }>("session.get", {
      id: req.sessionId,
    });
    if (!detail.session) {
      throw Object.assign(new Error("Session not found"), {
        errorCode: ErrorCodes.NOT_FOUND,
      });
    }
    const launch = await resolveAgentRuntimeLaunch(
      req.sessionId,
      detail.session,
      settings,
    );
    sidecar.setProjectInstructionRoot(req.sessionId, launch.workspaceRoot ?? launch.projectPath);
    // A lost reply is not the sidecar's verdict: the sidecar keeps summarizing
    // and persists the checkpoint through host-core, so the durable record
    // decides whether this manual compaction succeeded (issue #795).
    const startedWith = compactionRecordId(detail.session);
    let result: unknown;
    try {
      result = await sidecar.call("agent.compact", launch.sidecarParams);
    } catch (error) {
      if (!isRpcTimeoutError(error)) throw error;
      const settled = await host.call<{ session?: unknown }>("session.get", {
        id: req.sessionId,
      });
      const landed = compactionRecordId(settled.session);
      if (landed === startedWith) throw error;
      logger.app("session", "warn", "manual compaction outlived its transport deadline; the checkpoint landed", {
        sessionId: req.sessionId,
        data: { compactionId: landed },
      });
      return { accepted: true };
    }
    logger.app("session", "info", "context compacted manually", {
      sessionId: req.sessionId,
      data: { providerId: launch.providerId, modelId: launch.modelId },
    });
    return result;
  });

  handle(IPC.invoke.agentAbort, async (req: { sessionId: string; turnId?: string }) => {
    if (!sidecar) throw new Error("sidecar unavailable");
    // Admission now precedes the operation lock. Do not take that lock while
    // waiting, since delivery itself needs it. A rejected prompt must not let
    // an untargeted abort cancel a competing turn that won admission instead.
    const pending = admitting.get(req.sessionId);
    if (pending && !req.turnId && !activeTurns.has(req.sessionId)) {
      const [result] = await Promise.allSettled([pending]);
      if (result.status === "rejected") return { ok: false, aborted: false };
      req = { ...req, turnId: result.value.turnId };
    }
    const releaseSessionOperation = await acquireSessionOperation(req.sessionId);
    try {
    const abortedTurnId = activeTurns.get(req.sessionId);
    if (req.turnId && abortedTurnId !== req.turnId) return { ok: false, aborted: false };
    logger.app("session", "info", "prompt aborted", { sessionId: req.sessionId });
    if (abortedTurnId) agentHostBridge?.markAborting(req.sessionId, abortedTurnId);
    // Lock the abort reason before the first await: the cancel RPC can take a
    // while, and a terminal event arriving in that window must not settle the
    // turn as completed.
    lockAbortReason(req.sessionId, abortedTurnId);
    const executionId =
      approvedExecutionIdsBySession.get(req.sessionId) ??
      [...claimedExecutionSessions].find(
        ([, sessionId]) => sessionId === req.sessionId,
      )?.[0];
    let result: unknown;
    try {
      // An open extension prompt resolves with its abort value (spec 16 §9).
      agentExtensions.cancelPrompts(req.sessionId);
      cancelSessionTools(req.sessionId, "Session turn was aborted");
      result = await sidecar.call("agent.abort", {
        ...req,
        ...(abortedTurnId ? { turnId: abortedTurnId } : {}),
      });
    } finally {
      // A turn that already stopped owning the session is refused inside the
      // finalizer, so the identity captured above is the only one used here.
      if (abortedTurnId) {
        await finishTurn(req.sessionId, "aborted", "TURN_ABORTED", {
          turnId: abortedTurnId,
        });
      }
      if (executionId) {
        await finishApprovedExecution(
          executionId,
          "interrupted",
          "PLAN_EXECUTION_INTERRUPTED",
        );
      }
    }
    return result;
    } finally {
      releaseSessionOperation?.();
    }
  });

  handle(IPC.invoke.agentStopSubagents, async (req: AgentStopSubagentsRequest) => {
    if (!req || typeof req.sessionId !== "string" || !req.sessionId.trim() ||
      (req.delegationIds !== undefined && (!Array.isArray(req.delegationIds) ||
        req.delegationIds.length === 0 || req.delegationIds.length > 100 ||
        req.delegationIds.some(id => typeof id !== "string" || !id.trim())))) {
      throw new Error("Invalid subagent stop request");
    }
    rejectNativeAgentOperation(req.sessionId);
    if (!sidecar) throw new Error("sidecar unavailable");
    return sidecar.call("agent.stopSubagents", req);
  });

  handle(IPC.invoke.planDebateStart, async (req: PlanDebateStartRequest) => {
    if (!req || typeof req.sessionId !== "string" || !req.sessionId.trim() ||
      typeof req.round !== "number" || !Number.isInteger(req.round) || req.round < 1) {
      throw new Error("Invalid plan debate start request");
    }
    rejectNativeAgentOperation(req.sessionId);
    if (!sidecar) throw new Error("sidecar unavailable");
    return sidecar.call("agent.planDebateStart", req);
  });

  handle(IPC.invoke.planDebateEnd, async (req: PlanDebateEndRequest) => {
    if (!req || typeof req.sessionId !== "string" || !req.sessionId.trim() ||
      typeof req.round !== "number" || !Number.isInteger(req.round) || req.round < 1) {
      throw new Error("Invalid plan debate end request");
    }
    rejectNativeAgentOperation(req.sessionId);
    if (!sidecar) throw new Error("sidecar unavailable");
    return sidecar.call("agent.planDebateEnd", req);
  });

  handle(IPC.invoke.planDebateDelete, async (req: PlanDebateDeleteRequest) => {
    if (!req || typeof req.sessionId !== "string" || !req.sessionId.trim() ||
      typeof req.round !== "number" || !Number.isInteger(req.round) || req.round < 1 ||
      (req.projectPath !== undefined &&
        (typeof req.projectPath !== "string" || !req.projectPath.trim()))) {
      throw new Error("Invalid plan debate delete request");
    }
    rejectNativeAgentOperation(req.sessionId);
    if (!sidecar) throw new Error("sidecar unavailable");
    return sidecar.call("agent.planDebateDelete", req);
  });



  handle(IPC.invoke.agentStop, async (req: AgentStopRequest) => {
    if (!sidecar) throw new Error("sidecar unavailable");
    const activeTurnId = activeTurns.get(req.sessionId);
    if (req.turnId && activeTurnId !== req.turnId) {
      return { requested: false };
    }
    logger.app("session", "info", "prompt graceful stop requested", {
      sessionId: req.sessionId,
      ...(req.turnId ? { turnId: req.turnId } : {}),
    });
    // The runtime owns the boundary decision. Do not close the durable turn
    // here: agent_end must arrive after the current reply/tool batch completes
    // and finish it as a normal completed turn.
    return sidecar.call("agent.stop", req);
  });

  handle(IPC.invoke.agentGetStatus, async (sessionId: string) => {
    if (!sidecar) throw new Error("sidecar unavailable");
    return sidecar.call("agent.getStatus", { sessionId });
  });

  // The Host-owned turn queue (D375 / D386). The renderer mirrors it; the
  // headless module admits, orders, and drains it.
  handle(IPC.invoke.agentQueuePush, async (req: AgentQueuePushRequest) => {
    requireLocalQueueSession(req?.sessionId);
    if (!agentHostBridge) throw new Error("agent host unavailable");
    return agentHostBridge.queue.push(req);
  });
  handle(IPC.invoke.agentQueueList, async (req: { sessionId: string }): Promise<AgentQueueListResult> => {
    requireLocalQueueSession(req?.sessionId);
    if (!agentHostBridge) throw new Error("agent host unavailable");
    const { queue } = agentHostBridge;
    return { entries: queue.list(req.sessionId), queueHeld: queue.isHeld(req.sessionId) };
  });
  handle(IPC.invoke.agentQueueResume, async (req: { sessionId: string }) => {
    requireLocalQueueSession(req?.sessionId);
    if (!agentHostBridge) throw new Error("agent host unavailable");
    return agentHostBridge.queue.resume(req.sessionId);
  });
  handle(IPC.invoke.agentQueueDismissReviewed, async (req: AgentQueueDismissReviewedRequest) => {
    requireLocalQueueSession(req?.sessionId);
    if (typeof req.turnId !== "string" || !req.turnId.trim() || (req.kind !== "unresolved" && req.kind !== "legacy")) {
      throw Object.assign(new Error("Invalid queue review request"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
    }
    if (!agentHostBridge) throw new Error("agent host unavailable");
    await agentHostBridge.queue.dismissReviewed(req);
    return { ok: true };
  });
  handle(IPC.invoke.agentQueueRemove, async (req: { turnId: string }) => {
    if (!agentHostBridge) throw new Error("agent host unavailable");
    await agentHostBridge.queue.remove(req.turnId);
    return { ok: true };
  });
  handle(IPC.invoke.agentQueuePrioritize, async (req: { turnId: string }) => {
    if (!agentHostBridge) throw new Error("agent host unavailable");
    await agentHostBridge.queue.prioritize(req.turnId);
    return { ok: true };
  });

  handle(
    IPC.invoke.agentQueueReorder,
    async (req: { turnId: string; direction: "up" | "down" }) => {
      if (!agentHostBridge) throw new Error("agent host unavailable");
      if (req.direction !== "up" && req.direction !== "down") {
        throw new Error(`unknown queue reorder direction: ${String(req.direction)}`);
      }
      return agentHostBridge.queue.reorder(req.turnId, req.direction);
    },
  );

  // All card paths converge here, including the Host's internal dispatch.
  // Claim before sending the RPC, not when its asynchronous result arrives.
  const resolvingApprovals = new Set<string>();
  async function resolveOnce<T extends { ok: boolean }>(
    bridge: AgentHostBridge | null, id: string, resolve: () => Promise<T>,
  ): Promise<T> {
    if (resolvingApprovals.has(id) || bridge?.agentHost?.approvals.result(id)?.status === "resolved") {
      throw Object.assign(new Error("approval is already claimed"), { errorCode: "CONFLICT" });
    }
    resolvingApprovals.add(id);
    try {
      const result = await resolve();
      if (result?.ok !== true) throw new Error("approval was not acknowledged");
      return result;
    } finally {
      resolvingApprovals.delete(id);
    }
  }

  handle(IPC.invoke.toolResolvePermission, async (resolution: {
    requestId: string;
    decision: string;
  }) => {
    if (!host) throw new Error("host unavailable");
    logger.app("permission", "info", "permission resolved", {
      data: { requestId: resolution.requestId, decision: resolution.decision },
    });
    const bridge = agentHostBridge;
    const backend = host;
    const internal = bridge?.isHostDecision?.(resolution);
    const resolved = await resolveOnce(bridge, resolution.requestId, () =>
      backend.call<{ ok: boolean }>("permissions.resolve", resolution));
    if (!internal) bridge?.settleApproval(resolution.requestId, {
      ...(resolution.decision === "allow-once" ||
      resolution.decision === "allow-session" ||
      resolution.decision === "deny"
        ? { decision: resolution.decision }
        : {}),
    });
    return resolved;
  });

  handle(IPC.invoke.askToolResolve, async (resolution: AskToolResolution) => {
    if (!sidecar) throw new Error("sidecar unavailable");
    const sessionId = String(resolution?.sessionId ?? "").trim();
    const requestId = String(resolution?.requestId ?? "").trim();
    if (!sessionId || !requestId) throw new Error("asktool resolution identity required");
    const runtime = sidecar;
    const normalized = { ...resolution, sessionId, requestId };
    // Only a private Host callback or an unknown legacy ask goes straight to the sidecar.
    if (agentHostBridge && !agentHostBridge.isHostDecision?.(resolution)) {
      const settled = await agentHostBridge.resolveAskByRequestId(normalized);
      if (settled) return settled;
    }
    return runtime.call("asktool.resolve", normalized);
  });

  /**
   * Interactive cards a reloaded renderer rebuilds instead of losing: the ask
   * questions the current agent runtime still holds plus Host-owned permission
   * requests. Native Pi sessions own their own input path and answer empty.
   */
  handle(IPC.invoke.pendingInteractive, async (input: { sessionId?: string } = {}) => {
    const sessionId = String(input.sessionId ?? "").trim();
    if (!sessionId) {
      throw Object.assign(new Error("sessionId required"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
    }
    const empty: PendingInteractiveRequests = { asks: [], permissions: [] };
    if (sessionId.startsWith("native-pi:")) return empty;
    const bridge = getAgentHostBridge();
    return bridge ? bridge.pendingInteractiveRequests(sessionId) : empty;
  });

  handle(IPC.invoke.plansPending, async (input: { sessionId?: string } = {}) => {
    if (!host) throw new Error("host unavailable");
    return host.call("plans.pending", {
      ...(typeof input.sessionId === "string" && input.sessionId.trim()
        ? { sessionId: input.sessionId.trim() }
        : {}),
    });
  });

  handle(IPC.invoke.plansResolve, async (resolution: PlanResolveRequest) => {
    if (!host) throw new Error("host unavailable");
    const backend = host;
    const bridge = agentHostBridge;
    const internal = bridge?.isHostDecision?.(resolution);
    const proposalId = String(resolution?.proposalId ?? "").trim();
    if (!proposalId) throw new Error("proposalId required");
    const sessionId = String(resolution?.sessionId ?? "").trim();
    if (!sessionId) throw new Error("sessionId required");
    const turnId = String(resolution?.turnId ?? "").trim();
    if (!turnId) throw new Error("turnId required");
    const toolCallId = String(resolution?.toolCallId ?? "").trim();
    if (!toolCallId) throw new Error("toolCallId required");
    const action = resolution?.action;
    if (action !== "approve" && action !== "reject") {
      throw new Error("invalid plan approval action");
    }
    let targetPermissionMode: GlobalPermissionMode | undefined;
    if (action === "approve") {
      if (!isGlobalPermissionMode(resolution?.targetPermissionMode)) {
        throw Object.assign(new Error("targetPermissionMode is required for approval"), {
          errorCode: ErrorCodes.PLAN_PERMISSION_MODE_REQUIRED,
        });
      }
      targetPermissionMode = resolution.targetPermissionMode;
    }
    const rawTargetModel: unknown = resolution?.targetModel;
    const hasTargetModel = rawTargetModel !== undefined && rawTargetModel !== null;
    const targetModel = normalizePlanExecutionModel(rawTargetModel);
    if (hasTargetModel && (action !== "approve" || !targetModel)) {
      throw Object.assign(new Error("targetModel is invalid for this plan resolution"), {
        errorCode: ErrorCodes.PLAN_TARGET_MODEL_INVALID,
      });
    }
    if (targetModel) {
      // Native sessions are Main-owned ids; Desktop sessions are re-read from
      // host-core so a renderer cannot forge model-configuration capability.
      const nativeSession = sessionId.startsWith("native-pi:");
      const sessionResult = nativeSession
        ? undefined
        : await host.call<{
            session?: Pick<SessionSummary, "source" | "capabilities">;
          }>("session.get", { id: sessionId, messageLimit: 1 });
      const session = sessionResult?.session;
      if (
        nativeSession ||
        session?.source === "pi-native" ||
        session?.source === "remote" ||
        session?.capabilities?.canConfigureModel === false
      ) {
        throw Object.assign(new Error("targetModel is unavailable for this session"), {
          errorCode: ErrorCodes.PLAN_TARGET_MODEL_INVALID,
        });
      }
    }
    const version =
      typeof resolution?.version === "number" &&
      Number.isSafeInteger(resolution.version) &&
      resolution.version > 0
        ? resolution.version
        : undefined;
    const result = await resolveOnce(bridge, proposalId, () => backend.call<PlanResolutionResult>("plans.resolve", {
      proposalId,
      sessionId,
      turnId,
      toolCallId,
      action,
      ...(version !== undefined ? { version } : {}),
      ...(targetPermissionMode ? { targetPermissionMode } : {}),
      ...(targetModel ? { targetModel } : {}),
    }));
    if (!internal) bridge?.settleApproval(proposalId, {
      decision: action,
      ...(targetPermissionMode ? { permissionMode: targetPermissionMode } : {}),
    });
    if (action === "approve") {
      const execution = executionFromResponse(result);
      if (execution) {
        void dispatchApprovedPlan(execution);
      } else {
        void dispatchExecutionForProposal(proposalId);
      }
    }
    return result;
  });

  return deliverPrompt;
}
