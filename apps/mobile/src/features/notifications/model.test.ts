import type {
  RacpApprovalRequest,
  RacpEventEnvelope,
  RacpEventKind,
  RacpInputRequest,
  RacpSessionSnapshot,
} from "@pi-harbor/shared";
import { describe, expect, it } from "vitest";

import {
  type ApprovalNotificationRequest,
  BACKGROUND_EVENT_KINDS,
  type ForegroundContext,
  type InputNotificationRequest,
  NOTIFICATION_ACTIONS,
  NOTIFICATION_CHANNELS,
  type NotificationContext,
  type NotificationRequest,
  type TurnNotificationRequest,
  backgroundSubscriptionKinds,
  decideNotification,
  genericCopy,
  hostSupportsBackgroundNotifications,
  initiatedLocally,
  isBackfillableKind,
  isWatching,
  notificationId,
  requestFromEvent,
  snapshotRequests,
  turnOriginDeviceId,
} from "./model";
import { defaultNotificationPreferences, type NotificationPreferences } from "./preferences";

/*
 * T-MC-14 (android app design §9, §6.1): the notification decision table —
 * kind, approver role, local-initiated or followed turn, whether the app is
 * looking at the session, dedupe id, resolved revocation, view-only approval
 * shortcut and the generic lock-screen copy.
 *
 * The clock and the foreground are plain values here: nothing reads
 * `Date.now()` or `AppState`.
 */

const BACKGROUND: ForegroundContext = { app: "background", viewing: null };

function context(overrides: Partial<NotificationContext> = {}): NotificationContext {
  return {
    isApprover: true,
    preferences: defaultNotificationPreferences,
    foreground: BACKGROUND,
    supportsBackgroundNotifications: true,
    ...overrides,
  };
}

function prefs(overrides: Partial<NotificationPreferences> = {}): NotificationPreferences {
  return { ...defaultNotificationPreferences, ...overrides };
}

const SESSION = {
  hostId: "host",
  hostLabel: "MacBook-Work",
  sessionId: "s1",
  sessionTitle: "Fix tests",
};

function approval(overrides: Partial<ApprovalNotificationRequest> = {}): ApprovalNotificationRequest {
  return {
    ...SESSION,
    kind: "approval",
    approvalId: "a1",
    turnId: "t1",
    approvalKind: "tool",
    toolName: "Bash",
    summary: "Run pnpm test",
    initiatedLocally: false,
    ...overrides,
  };
}

function input(overrides: Partial<InputNotificationRequest> = {}): InputNotificationRequest {
  return {
    ...SESSION,
    kind: "input",
    inputId: "i1",
    turnId: "t1",
    question: "Which branch?",
    ...overrides,
  };
}

function turn(overrides: Partial<TurnNotificationRequest> = {}): TurnNotificationRequest {
  return {
    ...SESSION,
    kind: "turn",
    turnId: "t1",
    outcome: "completed",
    errorCode: null,
    initiatedLocally: false,
    followed: false,
    ...overrides,
  };
}

function notify(decision: ReturnType<typeof decideNotification>) {
  if (decision.action !== "notify") throw new Error(`expected a notification, got ${decision.reason}`);
  return decision;
}

function none(decision: ReturnType<typeof decideNotification>) {
  if (decision.action !== "none") throw new Error(`expected no notification, got ${decision.id}`);
  return decision.reason;
}

describe("§6.1 notification table", () => {
  it("alerts an approver about a tool approval with the command and the view-only shortcut", () => {
    const decision = notify(decideNotification(approval(), context()));
    expect(decision.id).toBe("approval:host:a1");
    expect(decision.category).toBe("approval");
    expect(decision.channel).toBe("reply");
    expect(decision.presentation).toBe("system");
    expect(decision.revokeOn).toBe("resolved");
    expect(decision.copy).toEqual({
      titleKey: "notifications.permissionTitle",
      titleVars: { sessionTitle: "Fix tests" },
      bodyKey: "notifications.permissionBody",
      bodyVars: { sessionTitle: "Fix tests", toolName: "Bash" },
    });
    // §6.5/§11.14: an approval notification never offers allow or deny.
    expect(decision.actions).toEqual(["view"]);
    expect(NOTIFICATION_ACTIONS).toEqual(["view"]);
    expect(decision.target).toEqual({ hostId: "host", sessionId: "s1", cardId: "a1" });
  });

  it("falls back to the summary when the approval names no tool, and uses plan copy for plans and goals", () => {
    const tool = notify(decideNotification(approval({ toolName: null }), context()));
    expect(tool.copy.bodyVars?.toolName).toBe("Run pnpm test");
    for (const approvalKind of ["plan", "goal"] as const) {
      const contract = notify(decideNotification(approval({ approvalKind }), context()));
      expect(contract.copy.titleKey).toBe("notifications.planApprovalTitle");
      expect(contract.copy.bodyKey).toBe("notifications.planApprovalBody");
      expect(contract.actions).toEqual(["view"]);
    }
  });

  it("tells only the turn's own phone that someone else has to approve, when this phone is not the approver", () => {
    const notApprover = context({ isApprover: false });
    expect(none(decideNotification(approval({ initiatedLocally: false }), notApprover))).toBe(
      "not-approver-not-local",
    );
    const local = notify(decideNotification(approval({ initiatedLocally: true }), notApprover));
    expect(local.id).toBe("approval:host:a1");
    expect(local.channel).toBe("reply");
    expect(local.copy).toEqual({
      titleKey: "mobile.notifications.replyNeeded",
      bodyKey: "mobile.notifications.approveOnHost",
      bodyVars: { host: "MacBook-Work" },
    });
    // Even as a bystander the phone only offers “view”.
    expect(local.actions).toEqual(["view"]);
  });

  it("honours A-12's “only turns I start on this phone” switch for approvals", () => {
    const mine = context({ preferences: prefs({ approvalScope: "mine" }) });
    expect(none(decideNotification(approval({ initiatedLocally: false }), mine))).toBe("approval-scope-mine");
    expect(notify(decideNotification(approval({ initiatedLocally: true }), mine)).id).toBe("approval:host:a1");
    // The default covers every session on the account.
    expect(notify(decideNotification(approval({ initiatedLocally: false }), context())).id).toBe("approval:host:a1");
  });

  it("always asks for a reply to an Agent question, with the question text", () => {
    const decision = notify(
      decideNotification(input(), context({ isApprover: false, preferences: prefs({ approvalScope: "mine" }) })),
    );
    expect(decision.id).toBe("input:host:i1");
    expect(decision.category).toBe("input");
    expect(decision.channel).toBe("reply");
    expect(decision.revokeOn).toBe("resolved");
    expect(decision.target.cardId).toBe("i1");
    expect(decision.copy.titleKey).toBe("notifications.askTitle");
    expect(decision.copy.bodyKey).toBe("notifications.askBody");
    expect(decision.copy.bodyVars).toEqual({ question: "Which branch?" });
    expect(decision.actions).toEqual(["view"]);
  });

  it.each([
    ["completed", "notifications.completedTitle", "notifications.completedBody"],
    ["failed", "notifications.failedTitle", "notifications.failedBody"],
    ["interrupted", "notifications.failedTitle", "sessionCollaboration.statusInterrupted"],
    ["canceled", "notifications.failedTitle", "sessionCollaboration.statusCancelled"],
  ] as const)("notifies a locally initiated %s turn on the done channel", (outcome, titleKey, bodyKey) => {
    const decision = notify(decideNotification(turn({ outcome, initiatedLocally: true }), context()));
    expect(decision.id).toBe("turn:host:t1");
    expect(decision.category).toBe("turn");
    expect(decision.channel).toBe("done");
    expect(decision.revokeOn).toBe("opened");
    expect(decision.target).toEqual({ hostId: "host", sessionId: "s1", cardId: null });
    expect(decision.copy.titleKey).toBe(titleKey);
    expect(decision.copy.bodyKey).toBe(bodyKey);
    expect(decision.actions).toEqual(["view"]);
  });

  it("includes the error code on a failed turn when the Host sent one", () => {
    const decision = notify(
      decideNotification(turn({ outcome: "failed", errorCode: "PROVIDER_ERROR", followed: true }), context()),
    );
    expect(decision.copy.bodyKey).toBe("notifications.failedBodyWithCode");
    expect(decision.copy.bodyVars).toEqual({ code: "PROVIDER_ERROR" });
    expect(decision.copy.titleVars).toEqual({ sessionTitle: "Fix tests" });
  });

  it("notifies a followed session's turn end even when another device started it", () => {
    const decision = notify(decideNotification(turn({ followed: true }), context()));
    expect(decision.id).toBe("turn:host:t1");
  });

  it("ignores turn ends that are neither local nor followed", () => {
    for (const outcome of ["completed", "failed", "interrupted", "canceled"] as const) {
      expect(none(decideNotification(turn({ outcome }), context()))).toBe("not-local-or-followed");
    }
  });

  it("does no background notifications for a Host without the eventKindFilter capability (§6.3)", () => {
    const unsupported = context({ supportsBackgroundNotifications: false });
    expect(none(decideNotification(approval(), unsupported))).toBe("host-unsupported");
    expect(none(decideNotification(input(), unsupported))).toBe("host-unsupported");
    expect(none(decideNotification(turn({ initiatedLocally: true }), unsupported))).toBe("host-unsupported");
    expect(hostSupportsBackgroundNotifications({ eventKindFilter: true })).toBe(true);
    expect(hostSupportsBackgroundNotifications({})).toBe(false);
    expect(hostSupportsBackgroundNotifications(null)).toBe(false);
  });
});

describe("§6.1 foreground rules", () => {
  it("suppresses the notification while the app is watching this conversation", () => {
    const watching = context({ foreground: { app: "foreground", viewing: { hostId: "host", sessionId: "s1" } } });
    expect(none(decideNotification(approval(), watching))).toBe("watching-this-session");
    expect(none(decideNotification(input(), watching))).toBe("watching-this-session");
    expect(none(decideNotification(turn({ initiatedLocally: true }), watching))).toBe("watching-this-session");
  });

  it("shows an in-app banner instead of a system notification when the foreground is on another screen", () => {
    for (const viewing of [null, { hostId: "host", sessionId: "other" }, { hostId: "other-host", sessionId: "s1" }]) {
      const decision = notify(
        decideNotification(approval(), context({ foreground: { app: "foreground", viewing } })),
      );
      expect(decision.presentation).toBe("banner");
      expect(decision.channel).toBe("reply");
      // A banner is still keyed by the same id, so it cannot double-pop later.
      expect(decision.id).toBe("approval:host:a1");
    }
  });

  it("uses system notifications while the app is in the background", () => {
    expect(notify(decideNotification(approval(), context())).presentation).toBe("system");
    // A viewing that is remembered while backgrounded does not count as watching.
    const backgrounded = context({ foreground: { app: "background", viewing: { hostId: "host", sessionId: "s1" } } });
    expect(notify(decideNotification(approval(), backgrounded)).presentation).toBe("system");
    expect(isWatching(backgrounded.foreground, "host", "s1")).toBe(false);
    expect(isWatching({ app: "foreground", viewing: { hostId: "host", sessionId: "s1" } }, "host", "s1")).toBe(true);
    expect(isWatching({ app: "foreground", viewing: { hostId: "host", sessionId: "s2" } }, "host", "s1")).toBe(false);
  });
});

describe("§6.4/§6.5 ids, channels and lock-screen copy", () => {
  it("builds the id as <kind>:<hostId>:<approvalId | inputId | turnId>", () => {
    expect(notificationId("approval", "host", "a1")).toBe("approval:host:a1");
    expect(notificationId("input", "host", "i1")).toBe("input:host:i1");
    expect(notificationId("turn", "host", "t1")).toBe("turn:host:t1");
  });

  it("names the three channels with their importance", () => {
    expect(NOTIFICATION_CHANNELS).toEqual({
      reply: { id: "pi-harbor-reply", importance: "high" },
      done: { id: "pi-harbor-done", importance: "default" },
      service: { id: "pi-harbor-service", importance: "low" },
    });
  });

  it("keeps the lock-screen copy to a count, without command, question or session title", () => {
    const reply = genericCopy("reply", 2);
    expect(reply).toEqual({
      titleKey: "notifications.title",
      bodyKey: "mobile.notifications.lockScreenReplies",
      bodyVars: { count: 2 },
    });
    const done = genericCopy("done", 1);
    expect(done.bodyKey).toBe("mobile.notifications.lockScreenDone");
    expect(done.bodyVars).toEqual({ count: 1 });
    for (const copy of [reply, done]) {
      expect(Object.keys(copy.titleVars ?? {})).toEqual([]);
      expect(Object.keys(copy.bodyVars ?? {})).toEqual(["count"]);
    }
    // The generic copy never coincides with content copy from the table.
    const content = notify(decideNotification(approval(), context()));
    expect(reply.bodyKey).not.toBe(content.copy.bodyKey);
    expect(reply.titleKey).not.toBe(content.copy.titleKey);
  });

  it("asks the background subscription only for the event kinds §6.3 lists", () => {
    expect(BACKGROUND_EVENT_KINDS).toEqual([
      "approval.requested",
      "approval.resolved",
      "input.requested",
      "input.resolved",
      "turn.started",
      "turn.completed",
      "turn.failed",
      "turn.interrupted",
      "turn.canceled",
      "session.changed",
    ]);
    expect(backgroundSubscriptionKinds()).toBe(BACKGROUND_EVENT_KINDS);
    // No high-traffic streaming events.
    expect(BACKGROUND_EVENT_KINDS).not.toContain("item.delta");
    expect(BACKGROUND_EVENT_KINDS).not.toContain("tool.progress");
  });
});

describe("§6.1 origin comparison", () => {
  it("counts a turn as local only when the origin device id is this phone's", () => {
    expect(initiatedLocally("phone-1", "phone-1")).toBe(true);
    expect(initiatedLocally("desktop-1", "phone-1")).toBe(false);
    expect(initiatedLocally(null, "phone-1")).toBe(false);
    expect(initiatedLocally("phone-1", null)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// §6.4 envelope adapter and snapshot rebuild (T-MC-16)
// ---------------------------------------------------------------------------

const NOW = Date.parse("2026-12-01T12:00:00.000Z");

function envelope(kind: RacpEventKind, payload: unknown, extra: Partial<RacpEventEnvelope> = {}): RacpEventEnvelope {
  return {
    eventId: "e1",
    scope: "session",
    sessionId: "s1",
    turnId: "t1",
    epoch: "epoch-1",
    sequence: 1,
    revision: 0,
    kind,
    occurredAt: "2026-12-01T11:59:00.000Z",
    payload,
    ...extra,
  };
}

const HOST = {
  hostId: "host",
  hostLabel: "MacBook-Work",
  localDeviceId: "phone-1",
  sessionTitle: (sessionId: string) => (sessionId === "s1" ? "Fix tests" : undefined),
};

const APPROVAL_PAYLOAD: RacpApprovalRequest = {
  id: "a1",
  sessionId: "s1",
  turnId: "t1",
  kind: "tool",
  summary: "Run pnpm test",
  expiresAt: "2026-12-01T13:00:00.000Z",
  revision: 1,
  toolName: "Bash",
  allowedDecisions: ["allow-once", "deny"],
};

const INPUT_PAYLOAD: RacpInputRequest = {
  id: "i1",
  sessionId: "s1",
  turnId: "t1",
  expiresAt: "2026-12-01T13:00:00.000Z",
  questions: [{ id: "q1", question: "Which branch?", options: ["main", "dev"], multiSelect: false }],
};

describe("§6.4 event adapter", () => {
  it("reads approval and input requests from their event payloads", () => {
    const approvalEvent = requestFromEvent(HOST, envelope("approval.requested", APPROVAL_PAYLOAD), NOW);
    expect(approvalEvent).toEqual({
      type: "request",
      request: {
        hostId: "host",
        hostLabel: "MacBook-Work",
        sessionId: "s1",
        sessionTitle: "Fix tests",
        kind: "approval",
        approvalId: "a1",
        turnId: "t1",
        approvalKind: "tool",
        toolName: "Bash",
        summary: "Run pnpm test",
        initiatedLocally: false,
      },
    });

    const inputEvent = requestFromEvent(HOST, envelope("input.requested", INPUT_PAYLOAD), NOW);
    expect(inputEvent).toEqual({
      type: "request",
      request: {
        hostId: "host",
        hostLabel: "MacBook-Work",
        sessionId: "s1",
        sessionTitle: "Fix tests",
        kind: "input",
        inputId: "i1",
        turnId: "t1",
        question: "Which branch?",
      },
    });
  });

  it("rejects a malformed, mismatched or already-expired request", () => {
    expect(requestFromEvent(HOST, envelope("approval.requested", { id: "a1" }), NOW)).toEqual({ type: "none" });
    expect(requestFromEvent(HOST, envelope("approval.requested", APPROVAL_PAYLOAD, { sessionId: "s2" }), NOW)).toEqual({
      type: "none",
    });
    const expired = { ...APPROVAL_PAYLOAD, expiresAt: "2026-12-01T11:00:00.000Z" };
    expect(requestFromEvent(HOST, envelope("approval.requested", expired), NOW)).toEqual({ type: "none" });
    const expiredInput = { ...INPUT_PAYLOAD, expiresAt: "2026-12-01T11:00:00.000Z" };
    expect(requestFromEvent(HOST, envelope("input.requested", expiredInput), NOW)).toEqual({ type: "none" });
    expect(requestFromEvent(HOST, envelope("input.requested", { ...INPUT_PAYLOAD, questions: [] }), NOW)).toEqual({
      type: "none",
    });
    // A payload from another session is not applied to the envelope's session.
    expect(
      requestFromEvent(HOST, envelope("input.requested", { ...INPUT_PAYLOAD, sessionId: "s2" }), NOW),
    ).toEqual({ type: "none" });
  });

  it("reads turn endings with their outcome, error code and origin", () => {
    const local = requestFromEvent(
      HOST,
      envelope("turn.completed", { turn: { id: "t1", sessionId: "s1" }, origin: { deviceId: "phone-1", label: "Pixel" } }),
      NOW,
    );
    expect(local).toMatchObject({
      type: "request",
      request: { kind: "turn", turnId: "t1", outcome: "completed", initiatedLocally: true, errorCode: null },
    });

    const remote = requestFromEvent(
      HOST,
      envelope("turn.completed", { turn: { id: "t1", sessionId: "s1" }, origin: { deviceId: "desktop-1", label: "Mac" } }),
      NOW,
    );
    expect(remote).toMatchObject({ type: "request", request: { initiatedLocally: false } });

    // Origin may ride on the turn object as well as on the payload (§4.12).
    expect(turnOriginDeviceId({ turn: { id: "t1", origin: { deviceId: "phone-1" } } })).toBe("phone-1");
    expect(turnOriginDeviceId({})).toBeNull();

    const failed = requestFromEvent(
      HOST,
      envelope("turn.failed", { turn: { id: "t1", sessionId: "s1", error: { code: "PROVIDER_ERROR" } } }),
      NOW,
    );
    expect(failed).toMatchObject({ type: "request", request: { kind: "turn", outcome: "failed", errorCode: "PROVIDER_ERROR" } });

    for (const [kind, outcome] of [
      ["turn.interrupted", "interrupted"],
      ["turn.canceled", "canceled"],
    ] as const) {
      expect(requestFromEvent(HOST, envelope(kind, { turn: { id: "t1", sessionId: "s1" } }), NOW)).toMatchObject({
        type: "request",
        request: { outcome },
      });
    }

    // A turn this phone sent counts as local even when the event has no origin.
    const remembered = requestFromEvent(
      { ...HOST, localTurnIds: new Set(["t1"]) },
      envelope("turn.completed", { turn: { id: "t1", sessionId: "s1" } }),
      NOW,
    );
    expect(remembered).toMatchObject({ type: "request", request: { initiatedLocally: true } });
  });

  it("turns approval.resolved and input.resolved into the ids they revoke", () => {
    expect(requestFromEvent(HOST, envelope("approval.resolved", { approvalId: "a1", status: "resolved" }), NOW)).toEqual({
      type: "revoke",
      ids: ["approval:host:a1"],
    });
    expect(requestFromEvent(HOST, envelope("input.resolved", { inputId: "i1", status: "resolved" }), NOW)).toEqual({
      type: "revoke",
      ids: ["input:host:i1"],
    });
    expect(requestFromEvent(HOST, envelope("approval.resolved", {}, {}), NOW)).toEqual({ type: "none" });
  });

  it("ignores the kinds the table does not notify on", () => {
    for (const kind of ["turn.started", "item.delta", "tool.progress", "session.changed", "queue.held"] as const) {
      expect(requestFromEvent(HOST, envelope(kind, {}), NOW)).toEqual({ type: "none" });
    }
  });
});

describe("§6.4 snapshot rebuild and no completion backfill (T-MC-16)", () => {
  const snapshot: RacpSessionSnapshot = {
    session: {
      id: "s1",
      title: "Fix tests",
      mode: "agent",
      status: "waiting_permission",
      planningState: "inactive",
      permissionMode: "ask",
      queuedTurnIds: [],
      revision: 3,
      createdAt: "2026-12-01T10:00:00.000Z",
      updatedAt: "2026-12-01T11:00:00.000Z",
    },
    queuedTurns: [],
    items: [],
    activeItems: [],
    pendingApprovals: [APPROVAL_PAYLOAD],
    pendingInputs: [INPUT_PAYLOAD],
    hasMoreHistory: false,
    cursor: { epoch: "epoch-1", sequence: 9 },
    revision: 3,
    generatedAt: "2026-12-01T12:00:00.000Z",
  };

  it("rebuilds only pending approvals and inputs from a snapshot", () => {
    const requests = snapshotRequests({
      hostId: "host",
      hostLabel: "MacBook-Work",
      sessionId: "s1",
      sessionTitle: "Fix tests",
      localTurnIds: new Set(["t1"]),
      pendingApprovals: snapshot.pendingApprovals,
      pendingInputs: snapshot.pendingInputs,
    });
    expect(requests.map((request) => request.kind)).toEqual(["approval", "input"]);
    expect(requests[0]).toMatchObject({ approvalId: "a1", initiatedLocally: true });
    expect(requests[1]).toMatchObject({ inputId: "i1", question: "Which branch?" });
    // Nothing in the rebuild ever stands for a finished turn.
    expect(requests.some((request) => request.kind === "turn")).toBe(false);
  });

  it("marks only approval.requested and input.requested as backfillable", () => {
    expect(isBackfillableKind("approval.requested")).toBe(true);
    expect(isBackfillableKind("input.requested")).toBe(true);
    for (const kind of [
      "turn.completed",
      "turn.failed",
      "turn.interrupted",
      "turn.canceled",
      "turn.started",
      "session.changed",
      "item.delta",
    ] as const) {
      expect(isBackfillableKind(kind)).toBe(false);
    }
  });

  it("skips snapshot inputs that carry no question", () => {
    const requests = snapshotRequests({
      hostId: "host",
      hostLabel: "MacBook-Work",
      sessionId: "s1",
      sessionTitle: "Fix tests",
      pendingApprovals: [],
      pendingInputs: [{ ...INPUT_PAYLOAD, questions: [] }],
    });
    expect(requests).toEqual([]);
  });
});

// Keep the request union type exercised so a new kind cannot skip the table.
const ALL: readonly NotificationRequest[] = [approval(), input(), turn()];
it("every request kind has a decision", () => {
  for (const request of ALL) {
    expect(["notify", "none"]).toContain(decideNotification(request, context()).action);
  }
});
