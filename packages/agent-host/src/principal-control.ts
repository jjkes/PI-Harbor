import { parseAccountDeviceSubject } from "@pi-harbor/shared";
import type { Principal, RuntimePort } from "./ports.js";

/** Direct controllers retain legacy attach/move behavior; relay devices must opt in. */
export function allowsImplicitResume(principal: Principal): boolean {
  return principal.kind !== "account-device" && parseAccountDeviceSubject(principal.subject) === null;
}

export type TurnEndReason = "consent_withdrawn" | "device_removed" | "host_sharing_disabled";

/** Queue each session's operation immediately, including admissions not yet visible in the queue. */
export async function controlPrincipalSessions(
  sessions: Iterable<string>,
  admitting: Iterable<string>,
  operation: (sessionId: string) => Promise<number>,
): Promise<number> {
  const ids = new Set([...sessions, ...admitting]);
  const results = await Promise.allSettled([...ids].map(operation));
  let affected = 0;
  const failures: unknown[] = [];
  for (const result of results) {
    if (result.status === "fulfilled") affected += result.value;
    else failures.push(result.reason);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length) throw new AggregateError(failures, "Principal control failed in multiple sessions");
  return affected;
}

/** Called under session admission. An abort can synchronously settle the runtime turn. */
export async function abortPrincipalTurn(
  runtime: RuntimePort,
  turn: { sessionId: string; id: string; runtimeTurnId?: string; principalSubject?: string; abortReason?: TurnEndReason },
  subject: string,
  reason: TurnEndReason,
): Promise<number> {
  if (reason !== "device_removed" || !subject || turn.principalSubject !== subject || turn.abortReason) return 0;
  turn.abortReason = reason;
  try {
    await runtime.abort(turn.sessionId, turn.runtimeTurnId ?? turn.id);
    return 1;
  } catch (error) {
    delete turn.abortReason;
    throw error;
  }
}
