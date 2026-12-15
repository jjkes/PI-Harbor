import type { RacpApprovalRequest, RacpEventKind, RacpInputRequest } from "@pi-harbor/shared";

import { notificationId } from "./events";
import type { NotificationPreferences } from "./preferences";

/*
 * The notification decision table (android app design §6.1–§6.5, T-MC-14).
 *
 * Pure on purpose: an event, who this phone is to that Host, and what is on
 * screen go in; a notification decision (or the reason there is none) comes
 * out. Nothing here reads a clock, talks to Android or imports React. The
 * delivery and the sealed ledger live in `center.ts` and `dedupe.ts`.
 *
 * Two rules from the design are enforced here instead of in a screen:
 *
 * 1. “本机发起” means the turn's `origin.deviceId` is this phone's device id
 *    (§6.1). “关注” is a per-session bell stored on the phone.
 * 2. An approval notification offers “查看” only — never allow or deny
 *    (§6.5, §11.14). Approving needs the full arguments on the card.
 */

/** §6.5: the three channels and their importance. Ids are shared with Kotlin. */
export const NOTIFICATION_CHANNELS = {
  reply: { id: "pi-harbor-reply", importance: "high" },
  done: { id: "pi-harbor-done", importance: "default" },
  service: { id: "pi-harbor-service", importance: "low" },
} as const;

export type NotificationChannel = keyof typeof NOTIFICATION_CHANNELS;

/** What a notification is about; the `<种类>` part of the notification id (§6.4). */
export type NotificationCategory = "approval" | "input" | "turn";

/** §6.5: v1 puts no approve/deny shortcut on a notification — only “查看”. */
export type NotificationAction = "view";

export const NOTIFICATION_ACTIONS: readonly NotificationAction[] = ["view"];

export type TurnOutcome = "completed" | "failed" | "interrupted" | "canceled";

export type CopyVars = Readonly<Record<string, string | number>>;

/** Copy is a key plus its variables; the screen or the bridge resolves it (§7.2). */
export type NotificationCopy = {
  readonly titleKey: string;
  readonly titleVars?: CopyVars;
  readonly bodyKey: string;
  readonly bodyVars?: CopyVars;
};

/** Where a tap on the notification goes: the session and, for replies, the card. */
export type NotificationTarget = {
  readonly hostId: string;
  readonly sessionId: string;
  /** `approvalId` or `inputId` for reply notifications, `null` for finished turns. */
  readonly cardId: string | null;
};

export type Viewing = { readonly hostId: string; readonly sessionId: string };

/** What the app is showing right now (§6.1: “正在看这个会话”). */
export type ForegroundContext = {
  readonly app: "foreground" | "background";
  readonly viewing: Viewing | null;
};

export type NotificationContext = {
  /** Whether this phone holds the approver role for the Host (§5.5, §6.1). */
  readonly isApprover: boolean;
  readonly preferences: NotificationPreferences;
  readonly foreground: ForegroundContext;
  /** §6.3: a Host without the `eventKindFilter` capability gets no background notifications. */
  readonly supportsBackgroundNotifications: boolean;
};

export type NotificationNoneReason =
  | "not-approver-not-local"
  | "approval-scope-mine"
  | "not-local-or-followed"
  | "watching-this-session"
  | "host-unsupported";

export type NotificationDecision =
  | {
      readonly action: "notify";
      /** `<category>:<hostId>:<approvalId | inputId | turnId>` (§6.4). */
      readonly id: string;
      readonly category: NotificationCategory;
      readonly channel: NotificationChannel;
      /** `banner` when the app is in the foreground on another screen (§6.1). */
      readonly presentation: "system" | "banner";
      readonly copy: NotificationCopy;
      readonly actions: readonly NotificationAction[];
      readonly target: NotificationTarget;
      /** `resolved` for replies, `opened` for finished turns (§6.1 “何时撤销”). */
      readonly revokeOn: "resolved" | "opened";
    }
  | { readonly action: "none"; readonly reason: NotificationNoneReason };

export type NotificationRequestBase = {
  readonly hostId: string;
  readonly hostLabel: string;
  readonly sessionId: string;
  readonly sessionTitle: string;
};

export type ApprovalNotificationRequest = NotificationRequestBase & {
  readonly kind: "approval";
  readonly approvalId: string;
  readonly turnId: string;
  readonly approvalKind: "tool" | "plan" | "goal";
  readonly toolName: string | null;
  readonly summary: string;
  readonly initiatedLocally: boolean;
};

export type InputNotificationRequest = NotificationRequestBase & {
  readonly kind: "input";
  readonly inputId: string;
  readonly turnId: string;
  readonly question: string;
};

export type TurnNotificationRequest = NotificationRequestBase & {
  readonly kind: "turn";
  readonly turnId: string;
  readonly outcome: TurnOutcome;
  readonly errorCode: string | null;
  readonly initiatedLocally: boolean;
  readonly followed: boolean;
};

export type NotificationRequest =
  | ApprovalNotificationRequest
  | InputNotificationRequest
  | TurnNotificationRequest;

/** §6.1: the words for one approval request, with or without the approver role. */
export function approvalCopy(
  request: ApprovalNotificationRequest,
  isApprover: boolean,
): NotificationCopy {
  if (!isApprover) {
    // “需要在 MacBook-Work 上审批” — the phone cannot decide, only show who can.
    return {
      titleKey: "mobile.notifications.replyNeeded",
      bodyKey: "mobile.notifications.approveOnHost",
      bodyVars: { host: request.hostLabel },
    };
  }
  if (request.approvalKind === "tool") {
    return {
      titleKey: "notifications.permissionTitle",
      titleVars: { sessionTitle: request.sessionTitle },
      bodyKey: "notifications.permissionBody",
      bodyVars: { sessionTitle: request.sessionTitle, toolName: request.toolName ?? request.summary },
    };
  }
  return {
    titleKey: "notifications.planApprovalTitle",
    titleVars: { sessionTitle: request.sessionTitle },
    bodyKey: "notifications.planApprovalBody",
    bodyVars: { sessionTitle: request.sessionTitle },
  };
}

/** §6.1: an Agent question always asks for a reply. */
export function inputCopy(request: InputNotificationRequest): NotificationCopy {
  return {
    titleKey: "notifications.askTitle",
    bodyKey: "notifications.askBody",
    bodyVars: { question: request.question },
  };
}

/** §6.1: “已完成”“失败”或“已中断/已取消”. */
export function turnCopy(request: TurnNotificationRequest): NotificationCopy {
  const titleVars = { sessionTitle: request.sessionTitle };
  switch (request.outcome) {
    case "completed":
      return { titleKey: "notifications.completedTitle", titleVars, bodyKey: "notifications.completedBody" };
    case "failed":
      return request.errorCode !== null
        ? {
            titleKey: "notifications.failedTitle",
            titleVars,
            bodyKey: "notifications.failedBodyWithCode",
            bodyVars: { code: request.errorCode },
          }
        : { titleKey: "notifications.failedTitle", titleVars, bodyKey: "notifications.failedBody" };
    case "interrupted":
      return { titleKey: "notifications.failedTitle", titleVars, bodyKey: "sessionCollaboration.statusInterrupted" };
    case "canceled":
      return { titleKey: "notifications.failedTitle", titleVars, bodyKey: "sessionCollaboration.statusCancelled" };
  }
}

/**
 * §6.5: with “锁屏显示内容” off (the default) a notification carries only a
 * count and generic copy — never a command, a question or a session title.
 */
export function genericCopy(channel: Exclude<NotificationChannel, "service">, count: number): NotificationCopy {
  return {
    titleKey: "notifications.title",
    bodyKey: channel === "reply" ? "mobile.notifications.lockScreenReplies" : "mobile.notifications.lockScreenDone",
    bodyVars: { count },
  };
}

/** Whether the app is looking at this exact conversation right now. */
export function isWatching(foreground: ForegroundContext, hostId: string, sessionId: string): boolean {
  return (
    foreground.app === "foreground" &&
    foreground.viewing !== null &&
    foreground.viewing.hostId === hostId &&
    foreground.viewing.sessionId === sessionId
  );
}

/**
 * The §6.1 table as one decision. Order matters: a Host that cannot filter
 * event kinds does no background notifications at all (§6.3); a request the
 * app is currently looking at is never notified (§6.1); everything else first
 * decides whether the user should hear about it, then whether it is a system
 * notification or an in-app banner.
 */
export function decideNotification(
  request: NotificationRequest,
  context: NotificationContext,
): NotificationDecision {
  if (!context.supportsBackgroundNotifications) {
    return { action: "none", reason: "host-unsupported" };
  }

  const notification = decideContent(request, context);
  if (notification.action === "none") return notification;

  if (isWatching(context.foreground, request.hostId, request.sessionId)) {
    return { action: "none", reason: "watching-this-session" };
  }
  return {
    ...notification,
    presentation: context.foreground.app === "foreground" ? "banner" : "system",
    actions: NOTIFICATION_ACTIONS,
  };
}

function decideContent(
  request: NotificationRequest,
  context: NotificationContext,
): NotificationDecision {
  switch (request.kind) {
    case "approval": {
      if (!context.isApprover) {
        // Only the turn's own phone is told that someone else has to approve it.
        if (!request.initiatedLocally) return { action: "none", reason: "not-approver-not-local" };
        return approvalNotification(request, request.hostId, false);
      }
      if (context.preferences.approvalScope === "mine" && !request.initiatedLocally) {
        return { action: "none", reason: "approval-scope-mine" };
      }
      return approvalNotification(request, request.hostId, true);
    }
    case "input": {
      // §6.1: `input.requested` is always a reply notification.
      return {
        action: "notify",
        id: notificationId("input", request.hostId, request.inputId),
        category: "input",
        channel: "reply",
        presentation: "system",
        copy: inputCopy(request),
        actions: NOTIFICATION_ACTIONS,
        target: { hostId: request.hostId, sessionId: request.sessionId, cardId: request.inputId },
        revokeOn: "resolved",
      };
    }
    case "turn": {
      if (!request.initiatedLocally && !request.followed) {
        return { action: "none", reason: "not-local-or-followed" };
      }
      return {
        action: "notify",
        id: notificationId("turn", request.hostId, request.turnId),
        category: "turn",
        channel: "done",
        presentation: "system",
        copy: turnCopy(request),
        actions: NOTIFICATION_ACTIONS,
        target: { hostId: request.hostId, sessionId: request.sessionId, cardId: null },
        revokeOn: "opened",
      };
    }
  }
}

function approvalNotification(
  request: ApprovalNotificationRequest,
  hostId: string,
  isApprover: boolean,
): NotificationDecision {
  return {
    action: "notify",
    id: notificationId("approval", hostId, request.approvalId),
    category: "approval",
    channel: "reply",
    presentation: "system",
    copy: approvalCopy(request, isApprover),
    actions: NOTIFICATION_ACTIONS,
    target: { hostId, sessionId: request.sessionId, cardId: request.approvalId },
    revokeOn: "resolved",
  };
}

// ---------------------------------------------------------------------------
// Snapshot rebuild and backfill (§6.4, T-MC-16)
// ---------------------------------------------------------------------------

/**
 * Only “needs reply” is rebuilt when a cursor expired: `pendingApprovals` and
 * `pendingInputs` from a session snapshot. A missed `turn.completed` (or
 * failed/interrupted/canceled) is never backfilled — waking up to a pile of
 * “finished” notifications from while the phone was offline is noise (§6.4).
 */
export function isBackfillableKind(kind: RacpEventKind): boolean {
  return kind === "approval.requested" || kind === "input.requested";
}

export type SnapshotRequestInput = {
  readonly hostId: string;
  readonly hostLabel: string;
  readonly sessionId: string;
  readonly sessionTitle: string;
  /** Turns this phone started, so a rebuilt approval still counts as local. */
  readonly localTurnIds?: ReadonlySet<string>;
  readonly pendingApprovals: readonly RacpApprovalRequest[];
  readonly pendingInputs: readonly RacpInputRequest[];
};

/**
 * The “needs reply” requests a snapshot stands for. There is deliberately no
 * function turning a snapshot into completion notifications.
 */
export function snapshotRequests(input: SnapshotRequestInput): readonly NotificationRequest[] {
  const base = {
    hostId: input.hostId,
    hostLabel: input.hostLabel,
    sessionId: input.sessionId,
    sessionTitle: input.sessionTitle,
  };
  const requests: NotificationRequest[] = [];
  for (const approval of input.pendingApprovals) {
    requests.push({
      ...base,
      kind: "approval",
      approvalId: approval.id,
      turnId: approval.turnId,
      approvalKind: approval.kind,
      toolName: approval.toolName ?? null,
      summary: approval.summary,
      initiatedLocally: input.localTurnIds?.has(approval.turnId) ?? false,
    });
  }
  for (const request of input.pendingInputs) {
    const question = request.questions[0]?.question;
    if (question === undefined) continue;
    requests.push({
      ...base,
      kind: "input",
      inputId: request.id,
      turnId: request.turnId,
      question,
    });
  }
  return requests;
}

// §6.3/§6.4 primitives and the envelope adapter live in `events.ts`; re-exported
// here so callers keep importing the notification model from one place.
export {
  BACKGROUND_EVENT_KINDS,
  type BackgroundEventKind,
  type EventHostContext,
  type ParsedHostEvent,
  backgroundSubscriptionKinds,
  hostSupportsBackgroundNotifications,
  initiatedLocally,
  notificationId,
  requestFromEvent,
  resolvedNotificationId,
  turnOriginDeviceId,
} from "./events";

