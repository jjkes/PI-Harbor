/**
 * Audit records for the two GUI-facing tools (ADR 0352, ADR 0353).
 *
 * host-core already owns the `audit_log` table and the redaction rules behind
 * `audit.append`; this module only defines the shape main reports. Records stay
 * structural: an action name, its class, the origin or window it targeted, and
 * the outcome. Typed text, coordinates, and screenshots are deliberately absent
 * so the audit log cannot become a copy of what the user was doing.
 */

export type AgentSurface = "browser" | "computer";

export type AgentActionAudit = {
  /** Session that issued the call; host-core stores it beside the payload. */
  sessionId: string;
  surface: AgentSurface;
  /** `Browser` action name, or `perform` for a Computer batch. */
  action: string;
  outcome: "ok" | "failed" | "blocked";
  errorCode?: string;
  /** Origin for a browser action, window/app label for a computer batch. */
  target?: string;
  /** Number of actions in a computer batch. */
  actions?: number;
};

export type AgentAuditSink = (entry: AgentActionAudit) => void;

/** One line for the log when a record could not be stored. */
export function agentAuditLogKind(surface: AgentSurface): string {
  return `agent.${surface}`;
}
