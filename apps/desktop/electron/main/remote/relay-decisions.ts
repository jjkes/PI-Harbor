import {
  ErrorCodes, IPC, isRelayDecisionInvocation,
  type RacpApprovalRequest, type RacpApprovalResult, type RacpInputRequest, type RacpSessionSnapshot,
  type RelayApprovalDecision, type RelayPendingApproval, type RelayPendingDecisions, type RelayPendingInput,
  type RelayRespondApproval, type RelayRespondInput,
} from "@pi-harbor/shared";
import type { RemoteRacpClient } from "./remote-backend.js";
import { relayDecisionPermissions } from "./relay-control.js";

function unavailable(): never {
  throw Object.assign(new Error("relay decision unavailable"), { errorCode: ErrorCodes.CAPABILITY_UNAVAILABLE });
}

function validId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.trim() === id;
}

function current<T extends RacpApprovalRequest | RacpInputRequest>(rows: T[], snapshot: RacpSessionSnapshot): T[] {
  if (!Array.isArray(rows)) return [];
  const counts = new Map<string, number>();
  for (const row of rows) if (validId(row?.id)) counts.set(row.id, (counts.get(row.id) ?? 0) + 1);
  const { id, activeTurnId } = snapshot.session;
  return rows.filter(row => counts.get(row?.id) === 1 && row.sessionId === id && validId(row.turnId) &&
    row.turnId === activeTurnId && typeof row.expiresAt === "string" && Date.parse(row.expiresAt) > Date.now());
}

/** Project peer data, never spread a raw snapshot, event, permission mode or runtime metadata into IPC. */
function approvalCard(row: RacpApprovalRequest): RelayPendingApproval[] {
  const { id, turnId, expiresAt, kind, summary, title, question, toolName, risk } = row;
  if (!["tool", "plan", "goal"].includes(kind) || typeof summary !== "string" || !Array.isArray(row.allowedDecisions)) return [];
  // Desktop's relay decision surface currently exposes only rejection for plans and goals;
  // the RACP relay path accepts approve with an explicit offered permissionMode (ADR remote-session-approvals).
  const safe: RelayApprovalDecision[] = kind === "tool" ? ["allow-once", "deny"] : ["reject"];
  return [{
    id, turnId, expiresAt, kind, summary, allowedDecisions: safe.filter(decision => row.allowedDecisions.includes(decision)),
    ...(typeof title === "string" ? { title } : {}),
    ...(typeof question === "string" ? { question } : {}),
    ...(typeof toolName === "string" ? { toolName } : {}),
    ...(risk === "low" || risk === "medium" || risk === "high" ? { risk } : {}),
  }];
}

function inputCard(row: RacpInputRequest): RelayPendingInput[] {
  const { id, turnId, expiresAt, questions } = row;
  if (!Array.isArray(questions) || !questions.length || !questions.every(q => validId(q?.id) &&
    typeof q.question === "string" && q.question.trim() && typeof q.multiSelect === "boolean" &&
    Array.isArray(q.options) && q.options.every(option => typeof option === "string" && option.trim()))) return [];
  return [{ id, turnId, expiresAt, questions: questions.map(q => ({
    id: q.id, question: q.question, multiSelect: q.multiSelect, options: [...q.options],
  })) }];
}

export function createRelayDecisions(
  client: RemoteRacpClient,
  attach: (id: string) => Promise<{ snapshot?: RacpSessionSnapshot }>,
  newRequestId: () => string,
) {
  const inFlight = new Set<string>();
  const read = async (hostId: string, sessionId: string): Promise<RelayPendingDecisions> => {
    const { snapshot } = await attach(hostId);
    if (!snapshot || snapshot.session.id !== hostId) unavailable();
    return {
      sessionId, ...relayDecisionPermissions(client.relayHandshake?.()),
      approvals: current(snapshot.pendingApprovals, snapshot).flatMap(approvalCard),
      inputs: current(snapshot.pendingInputs, snapshot).flatMap(inputCard),
    };
  };

  return async (channel: string, args: readonly unknown[], hostId: string, remoteId: string) => {
    if (args.length !== 1 || !isRelayDecisionInvocation(channel, args[0])) unavailable();
    if (channel === IPC.invoke.relayPendingDecisions) return read(hostId, remoteId);
    const req = args[0] as RelayRespondApproval | RelayRespondInput;
    const { turnId } = req;
    const key = JSON.stringify([channel, hostId, turnId, "approvalId" in req ? req.approvalId : req.inputId]);
    if (inFlight.has(key)) unavailable();
    inFlight.add(key);
    try {
      // Re-attach on every explicit action. A missing or replaced request is never retargeted.
      const latest = await read(hostId, remoteId);
      const live = relayDecisionPermissions(client.relayHandshake?.());
      if ("approvalId" in req) {
        const { approvalId, decision } = req;
        const row = latest.approvals.find(item => item.id === approvalId && item.turnId === turnId);
        if (!live.canApprove || !row?.allowedDecisions.includes(decision)) unavailable();
        const result = await client.request<RacpApprovalResult>("approval/respond", {
          sessionId: hostId, turnId, approvalId, decision, context: { requestId: newRequestId() },
        });
        return { ok: result?.approvalId === approvalId && result.status === "resolved" &&
          result.alreadyResolved === false && (result.decision === undefined || result.decision === decision) };
      }
      const { inputId, answers } = req;
      const row = latest.inputs.find(item => item.id === inputId && item.turnId === turnId);
      if (!live.canAnswer || !row || answers.length !== row.questions.length || answers.some((values, index) => {
        if (values === null) return false;
        const { multiSelect, options } = row.questions[index];
        return (!multiSelect && values.length !== 1) || new Set(values).size !== values.length ||
          (options.length > 0 && values.some(value => !options.includes(value)));
      })) unavailable();
      const result = await client.request<{ inputId: string; status: string }>("input/respond", {
        sessionId: hostId, turnId, inputId, answers, context: { requestId: newRequestId() },
      });
      return { ok: result?.inputId === inputId && result.status === "resolved" };
    } finally {
      inFlight.delete(key);
    }
  };
}
