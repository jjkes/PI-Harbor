import { IPC, isRelayDecisionChannel, isRelayDecisionInvocation } from "@pi-harbor/shared";
import i18n from "i18next";
import { isRelayMessage, isRelaySessionId, relayTargetHost } from "./remote-session-safety";

const localOnly = new Set<string>([
  IPC.invoke.sessionConfigure, IPC.invoke.sessionFork, IPC.invoke.sessionMoveProject,
  IPC.invoke.sessionReplaceMessages, IPC.invoke.sessionSaveRevision,
  IPC.invoke.sessionDeleteMessage, IPC.invoke.sessionRetractPendingPrompt,
  IPC.invoke.sessionListRevisions, IPC.invoke.sessionActivateRevision,
  IPC.invoke.sessionGetScratchPath, IPC.invoke.sessionOpenScratchPath,
  IPC.invoke.agentSteer, IPC.invoke.agentQueuePush, IPC.invoke.agentQueueList,
  IPC.invoke.agentQueueDismissReviewed, IPC.invoke.agentQueueResume,
  IPC.invoke.agentStopSubagents, IPC.invoke.planDebateStart,
  IPC.invoke.workspaceReviewRollback,
  IPC.invoke.workspaceReviewFileDiff,
  IPC.invoke.extensionsCommandRun, IPC.invoke.browserNavigate,
  IPC.invoke.fsResolveRef,
]);

function allowedRelayInvocation(channel: string, request: Record<string, unknown> | undefined): boolean {
  if (channel === IPC.invoke.agentGetStatus || channel === IPC.invoke.sessionGet || channel === IPC.invoke.plansPending) return true;
  if (!request || typeof request.sessionId !== "string") return false;
  if (channel === IPC.invoke.agentQueueList || channel === IPC.invoke.agentQueueResume) {
    return Object.keys(request).length === 1;
  }
  if (channel === IPC.invoke.agentStop) {
    return Object.keys(request).length === 2 && typeof request.turnId === "string" && request.turnId.trim().length > 0;
  }
  return (channel === IPC.invoke.agentPrompt || channel === IPC.invoke.agentQueuePush)
    && Object.keys(request).length === 3 && isRelayMessage(request.content)
    && typeof request.idempotencyKey === "string" && request.idempotencyKey.trim().length > 0;
}

/** Defense in depth for keyboard/service callers that bypass disabled controls. */
export function guardRemoteInvocation(channel: string, first: unknown): void {
  const object = first && typeof first === "object" ? first as Record<string, unknown> : undefined;
  const id = typeof first === "string" ? first : object?.sessionId ?? object?.id;
  if (isRelayDecisionChannel(channel)) {
    if (typeof id === "string" && relayTargetHost(id) && isRelayDecisionInvocation(channel, first)) return;
    throw Object.assign(new Error(i18n.t("team.readOnly")), { code: "CAPABILITY_UNAVAILABLE" });
  }
  if (typeof id !== "string" || !id.startsWith("remote:")) return;
  if (isRelaySessionId(id)) {
    if (relayTargetHost(id) && allowedRelayInvocation(channel, object)) return;
    throw Object.assign(new Error(i18n.t("team.readOnly")), { code: "CAPABILITY_UNAVAILABLE" });
  }
  const unsupportedPrompt = channel === IPC.invoke.agentPrompt && (
    (Array.isArray(object?.attachments) && object.attachments.length > 0)
    || object?.truncateFromMessageId !== undefined
  );
  if (localOnly.has(channel) || unsupportedPrompt) {
    throw Object.assign(new Error(i18n.t("remote:readOnly")), { code: "CAPABILITY_UNAVAILABLE" });
  }
}
