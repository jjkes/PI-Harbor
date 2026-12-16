import {
  allowedDecisionsAreCoherent, type RacpApprovalRequest, type RacpInputRequest, type RacpInputResponse,
  type RacpPermissionMode,
} from "@pi-harbor/shared";

import { isPermissionMode } from "./permissions";

/*
 * A-09 and A-10: the approval and question cards (android app design §5.5).
 *
 * The buttons are the intersection of the Host's `allowedDecisions` and what
 * the phone can honestly send: a tool offers "allow once" / "deny" (never a
 * session-wide permission), and a plan or goal offers "approve" / "reject" with
 * an explicit permission mode chosen from the request's allowed ladder. A
 * device without the approver role gets a read-only card instead of buttons
 * the Host would refuse.
 */

/** What the phone can send for a tool approval: no session-wide permission. */
export const PHONE_TOOL_DECISIONS = ["allow-once", "deny"] as const;

/** Plan and goal approvals carry their own permission mode over relay. */
export const PHONE_CONTRACT_DECISIONS = ["approve", "reject"] as const;
export type PhoneDecision = (typeof PHONE_TOOL_DECISIONS)[number] | (typeof PHONE_CONTRACT_DECISIONS)[number];

export type ApprovalCard = {
  readonly id: string;
  readonly kind: "tool" | "plan" | "goal";
  readonly title: string;
  readonly question: string | null;
  /** The Host's own summary; A-09 shows it whole, never truncated (§5.5). */
  readonly summary: string;
  readonly toolName: string | null;
  readonly risk: "low" | "medium" | "high" | null;
  readonly expiresAt: string;
  /** Empty when this device may not decide. */
  readonly decisions: readonly PhoneDecision[];
  readonly readOnly: boolean;
};

/**
 * The permission mode sent with a contract approval. Ask is the least
 * privileged offered mode, so it stays inside any Host ceiling; an older or
 * narrowed request may offer another mode, whose ceiling the Host still checks.
 */
export function approvalPermissionMode(request: RacpApprovalRequest): RacpPermissionMode | null {
  if (request.kind === "tool") return null;
  const offered = Array.isArray(request.allowedPermissionModes)
    ? request.allowedPermissionModes.filter(isPermissionMode)
    : [];
  if (offered.includes("ask")) return "ask";
  return offered[0] ?? null;
}

export function phoneDecisions(request: RacpApprovalRequest): readonly PhoneDecision[] {
  if (!allowedDecisionsAreCoherent(request)) return [];
  const supported: readonly PhoneDecision[] = request.kind === "tool" ? PHONE_TOOL_DECISIONS : PHONE_CONTRACT_DECISIONS;
  return supported.filter((decision) => request.allowedDecisions.includes(decision) &&
    (decision !== "approve" || approvalPermissionMode(request) !== null));
}

/**
 * One request as a card. `allowed` is read as a set, not as an order: the Host's
 * ordering is its own, and the phone's buttons are its own two.
 */
export function approvalCard(request: RacpApprovalRequest, options: { readonly isApprover: boolean }): ApprovalCard {
  const decisions = options.isApprover ? phoneDecisions(request) : [];
  return {
    id: request.id,
    kind: request.kind,
    title: request.title ?? request.toolName ?? request.summary,
    question: request.question ?? null,
    summary: request.summary,
    toolName: request.toolName ?? null,
    risk: request.risk ?? null,
    expiresAt: request.expiresAt,
    decisions,
    readOnly: decisions.length === 0,
  };
}

/** Replace-or-append, so a repeated `approval.requested` cannot duplicate a card. */
export function upsertApproval(cards: readonly ApprovalCard[], card: ApprovalCard): readonly ApprovalCard[] {
  const index = cards.findIndex((existing) => existing.id === card.id);
  if (index === -1) return [...cards, card];
  return cards.map((existing, at) => (at === index ? card : existing));
}

/** `approval.resolved` and `input.resolved` retract the card (§5.5). */
export function removeCard<T extends { readonly id: string }>(cards: readonly T[], id: string): readonly T[] {
  return cards.filter((card) => card.id !== id);
}

export type InputCard = {
  readonly id: string;
  readonly expiresAt: string;
  readonly readOnly: boolean;
  readonly questions: readonly {
    readonly id: string;
    readonly question: string;
    /** Empty means the card shows a text field (§5.5). */
    readonly options: readonly string[];
    readonly multiSelect: boolean;
  }[];
};

export function inputCard(request: RacpInputRequest, options: { readonly isApprover: boolean }): InputCard {
  return {
    id: request.id,
    expiresAt: request.expiresAt,
    readOnly: !options.isApprover,
    questions: request.questions.map((question) => ({
      id: question.id,
      question: question.question,
      options: question.options,
      multiSelect: question.multiSelect,
    })),
  };
}

/**
 * The answers array `input/respond` expects: one entry per question, `null` for a
 * question the user skipped. A card that submitted a subset still sends every
 * index, because the Host matches answers to questions by position.
 */
export function answersFor(
  card: InputCard,
  chosen: Readonly<Record<string, readonly string[] | null>>,
): RacpInputResponse["answers"] {
  return card.questions.map((question) => {
    const answer = Object.hasOwn(chosen, question.id) ? chosen[question.id] : null;
    if (!answer?.length || answer.every(value => !value.trim())) return null;
    return [...answer];
  });
}
