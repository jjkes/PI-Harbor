import type { RacpApprovalRequest, RacpInputRequest } from "@pi-harbor/shared";
import { describe, expect, it } from "vitest";

import {
  answersFor,
  approvalCard,
  approvalChoices,
  inputCard,
  PHONE_CONTRACT_DECISIONS,
  PHONE_TOOL_DECISIONS,
  removeCard,
  upsertApproval,
} from "./approvals";

/*
 * A-09 and A-10 (android app design §5.5): the phone offers the same approval
 * vocabulary as Desktop, limited to the decisions the Host lists, and a device
 * the Host did not make an approver gets a read-only card instead of buttons the
 * Host would refuse.
 */

function approval(overrides: Partial<RacpApprovalRequest> = {}): RacpApprovalRequest {
  return {
    id: "ap-1",
    sessionId: "s1",
    turnId: "turn-1",
    kind: "tool",
    summary: "Run pnpm test",
    expiresAt: "2026-12-01T00:30:00.000Z",
    revision: 1,
    allowedDecisions: ["allow-once", "allow-session", "deny"],
    ...overrides,
  };
}

function input(overrides: Partial<RacpInputRequest> = {}): RacpInputRequest {
  return {
    id: "in-1",
    sessionId: "s1",
    turnId: "turn-1",
    expiresAt: "2026-12-01T00:30:00.000Z",
    questions: [
      { id: "q1", question: "Which database?", options: ["sqlite", "postgres"], multiSelect: false },
      { id: "q2", question: "Anything else?", options: [], multiSelect: false },
    ],
    ...overrides,
  };
}

describe("A-09, a tool approval", () => {
  it("offers Desktop's tool decisions: allow once, allow for this chat and deny", () => {
    const card = approvalCard(approval(), { isApprover: true });

    expect(card.choices).toEqual([
      { decision: "allow-once" },
      { decision: "allow-session" },
      { decision: "deny" },
    ]);
    expect(PHONE_TOOL_DECISIONS).toEqual(["allow-once", "allow-session", "deny"]);
  });

  it("never offers a decision the Host does not list", () => {
    const card = approvalCard(approval({ allowedDecisions: ["allow-once", "deny"] }), { isApprover: true });
    expect(card.choices).toEqual([{ decision: "allow-once" }, { decision: "deny" }]);
  });

  it("keeps the Host's summary whole and shows the risk", () => {
    const card = approvalCard(approval({ risk: "high", toolName: "bash" }), { isApprover: true });
    expect(card.summary).toBe("Run pnpm test");
    expect(card).toMatchObject({ risk: "high", toolName: "bash" });
  });

  it("is read-only when this device is not an approver", () => {
    const card = approvalCard(approval(), { isApprover: false });
    expect(card.readOnly).toBe(true);
    expect(card.choices).toEqual([]);
  });

  it("only offers what the Host actually allows", () => {
    const card = approvalCard(approval({ allowedDecisions: ["deny"] }), { isApprover: true });
    expect(card.choices).toEqual([{ decision: "deny" }]);
  });
});

describe("A-09, a plan or goal approval", () => {
  it("offers one approve choice per offered mode in Desktop's order, then reject", () => {
    const request = approval({
      kind: "plan", allowedDecisions: ["approve", "reject"], allowedPermissionModes: ["accept-edits", "ask"],
    });
    const card = approvalCard(request, { isApprover: true });
    expect(card.choices).toEqual([
      { decision: "approve", permissionMode: "ask" },
      { decision: "approve", permissionMode: "accept-edits" },
      { decision: "reject" },
    ]);
    expect(PHONE_CONTRACT_DECISIONS).toEqual(["approve", "reject"]);
  });

  it("offers another offered mode and refuses approve when no valid mode is offered", () => {
    const auto = approval({ kind: "goal", allowedDecisions: ["approve", "reject"], allowedPermissionModes: ["auto"] });
    expect(approvalChoices(auto)).toEqual([{ decision: "approve", permissionMode: "auto" }, { decision: "reject" }]);
    // An empty mode list makes the contract request incoherent: read-only.
    const empty = approval({ kind: "goal", allowedDecisions: ["approve", "reject"], allowedPermissionModes: [] });
    expect(approvalCard(empty, { isApprover: true })).toMatchObject({ choices: [], readOnly: true });
    // An unknown mode is not offered; reject stays available.
    const invalid = approval({
      kind: "goal", allowedDecisions: ["approve", "reject"], allowedPermissionModes: ["bogus"] as never,
    });
    expect(approvalCard(invalid, { isApprover: true }).choices).toEqual([{ decision: "reject" }]);
    const onlyApprove = approval({ kind: "goal", allowedDecisions: ["approve"], allowedPermissionModes: ["bogus"] as never });
    expect(approvalCard(onlyApprove, { isApprover: true })).toMatchObject({ choices: [], readOnly: true });
  });
});

describe("card lists", () => {
  it("replaces a re-sent request instead of stacking a second card", () => {
    const first = approvalCard(approval(), { isApprover: true });
    const updated = approvalCard(approval({ summary: "Run pnpm test --watch" }), { isApprover: true });

    const cards = upsertApproval(upsertApproval([], first), updated);
    expect(cards).toHaveLength(1);
    expect(cards[0]?.summary).toBe("Run pnpm test --watch");
  });

  it("drops a card when the request is resolved", () => {
    const cards = upsertApproval([], approvalCard(approval(), { isApprover: true }));
    expect(removeCard(cards, "ap-1")).toEqual([]);
  });
});

describe("A-10, a question", () => {
  it("keeps the options the Host sent and marks a free-text question", () => {
    const card = inputCard(input(), { isApprover: true });
    expect(card.questions[0]).toMatchObject({ id: "q1", options: ["sqlite", "postgres"] });
    expect(card.questions[1]?.options).toEqual([]);
    expect(card.readOnly).toBe(false);
  });

  it("is read-only when this device cannot answer", () => {
    expect(inputCard(input(), { isApprover: false }).readOnly).toBe(true);
  });

  it("answers by position, with null for a skipped question", () => {
    const card = inputCard(input(), { isApprover: true });
    expect(answersFor(card, { q1: ["sqlite"] })).toEqual([["sqlite"], null]);
    expect(answersFor(card, { q1: [], q2: ["later"] })).toEqual([null, ["later"]]);
  });
});
