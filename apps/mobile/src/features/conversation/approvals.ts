import {
  allowedDecisionsAreCoherent, type RacpApprovalRequest, type RacpInputRequest, type RacpInputResponse,
  type RacpPermissionMode,
} from "@pi-harbor/shared";

import { PERMISSION_MODE_ORDER, isPermissionMode } from "./permissions";

/*
 * A-09 and A-10: the approval and question cards (android app design §5.5).
 *
 * The buttons are the intersection of the Host's `allowedDecisions` and what
 * the phone can send, using the same vocabulary Desktop offers locally: a
 * tool offers "allow once" / "allow for this chat" / "deny", and a plan or
 * goal offers "approve" once for each offered permission mode plus "reject".
 * Every approve choice names its mode explicitly from the request's
 * `allowedPermissionModes`, and the Host still validates the ceiling. A
 * device without the approver role gets a read-only card instead of buttons
 * the Host would refuse.
 */

/** What the phone can send for a tool approval: Desktop's tool vocabulary. */
export const PHONE_TOOL_DECISIONS = ["allow-once", "allow-session", "deny"] as const;

/** Plan and goal approvals carry their own permission mode over relay. */
export const PHONE_CONTRACT_DECISIONS = ["approve", "reject"] as const;
export type PhoneDecision = (typeof PHONE_TOOL_DECISIONS)[number] | (typeof PHONE_CONTRACT_DECISIONS)[number];

/** One button. A contract approval also names the permission mode it sends. */
export type ApprovalChoice = {
  readonly decision: PhoneDecision;
  readonly permissionMode?: RacpPermissionMode;
};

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
  readonly choices: readonly ApprovalChoice[];
  readonly readOnly: boolean;
};

/**
 * The buttons this phone offers for one request. Tools follow the Host's
 * decision order; a plan or goal lists one approve choice per offered mode in
 * Desktop's permission-mode order (`ask`, `accept-edits`, `auto`), then reject.
 */
export function approvalChoices(request: RacpApprovalRequest): readonly ApprovalChoice[] {
  if (!allowedDecisionsAreCoherent(request)) return [];
  const offered = new Set<string>(request.allowedDecisions);
  if (request.kind === "tool") {
    return PHONE_TOOL_DECISIONS
      .filter((decision) => offered.has(decision))
      .map((decision) => ({ decision }));
  }
  const choices: ApprovalChoice[] = [];
  if (offered.has("approve")) {
    const modes = new Set((request.allowedPermissionModes ?? []).filter(isPermissionMode));
    for (const mode of PERMISSION_MODE_ORDER) {
      if (modes.has(mode)) choices.push({ decision: "approve", permissionMode: mode });
    }
  }
  if (offered.has("reject")) choices.push({ decision: "reject" });
  return choices;
}

/**
 * One request as a card. `allowed` is read as a set, not as an order: the Host's
 * ordering is its own, and the phone's buttons follow Desktop's vocabulary.
 */
export function approvalCard(request: RacpApprovalRequest, options: { readonly isApprover: boolean }): ApprovalCard {
  const choices = options.isApprover ? approvalChoices(request) : [];
  return {
    id: request.id,
    kind: request.kind,
    title: request.title ?? request.toolName ?? request.summary,
    question: request.question ?? null,
    summary: request.summary,
    toolName: request.toolName ?? null,
    risk: request.risk ?? null,
    expiresAt: request.expiresAt,
    choices,
    readOnly: choices.length === 0,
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
