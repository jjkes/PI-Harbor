import { ErrorCodes, IPC, type AgentPromptRequest, type AgentQueuePushRequest, type RacpInitializeResult } from "@pi-harbor/shared";

export type RelayHandshake = Pick<RacpInitializeResult, "principal" | "capabilities">;

/** Authorization is per transport. Never persist the principal or inherit a previous grant. */
export function relayPermissions(handshake?: RelayHandshake) {
  const roles = handshake?.principal?.roles;
  const capabilities = Array.isArray(roles) && roles.includes("controller") ? handshake?.capabilities : undefined;
  const canPrompt = capabilities?.relayText === true;
  return {
    canPrompt,
    canStop: capabilities?.relayStop === true,
    canQueue: canPrompt && capabilities?.turnQueue === true,
    canResumeQueue: canPrompt && capabilities?.queueResume === true,
  };
}

export function relayDecisionPermissions(handshake?: RelayHandshake) {
  const roles = handshake?.principal?.roles;
  const capabilities = Array.isArray(roles) && roles.includes("approver") ? handshake?.capabilities : undefined;
  return { canApprove: capabilities?.relayApprovals === true, canAnswer: capabilities?.relayInputs === true };
}

export function relayHandles(channel: string, handshake?: RelayHandshake): boolean {
  const permissions = relayPermissions(handshake);
  switch (channel) {
    case IPC.invoke.relayPendingDecisions: return true;
    case IPC.invoke.relayRespondApproval: return relayDecisionPermissions(handshake).canApprove;
    case IPC.invoke.relayRespondInput: return relayDecisionPermissions(handshake).canAnswer;
    case IPC.invoke.sessionGet:
    case IPC.invoke.agentGetStatus:
    case IPC.invoke.plansPending: return true;
    case IPC.invoke.agentPrompt: return permissions.canPrompt;
    case IPC.invoke.agentStop: return permissions.canStop;
    case IPC.invoke.agentQueuePush:
    case IPC.invoke.agentQueueList: return permissions.canQueue;
    case IPC.invoke.agentQueueResume: return permissions.canResumeQueue;
    default: return false;
  }
}

/** A relay start never resolves a Host-owned message or forwards renderer metadata. */
export function relayStartInput(req: AgentPromptRequest | AgentQueuePushRequest, newRequestId: () => string) {
  if (req.attachments !== undefined || req.sessionMessageId !== undefined) {
    throw Object.assign(new Error("relay turns only accept plain text"), { errorCode: ErrorCodes.CAPABILITY_UNAVAILABLE });
  }
  const messageId = "messageId" in req ? req.messageId : "userMessageId" in req ? req.userMessageId : undefined;
  const key = "idempotencyKey" in req ? req.idempotencyKey : undefined;
  if (typeof req.content !== "string" || !req.content.trim() ||
      [messageId, key].some(value => value !== undefined && (typeof value !== "string" || !value.trim()))) {
    throw Object.assign(new Error("invalid relay turn input"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
  }
  return {
    input: { text: req.content, ...(messageId ? { messageId } : {}) },
    idempotencyKey: key ?? messageId ?? newRequestId(),
  };
}
