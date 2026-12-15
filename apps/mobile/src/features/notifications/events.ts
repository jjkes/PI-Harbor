import type { RacpEventEnvelope, RacpServerCapabilities } from "@pi-harbor/shared";

import type { NotificationCategory, NotificationRequest, TurnOutcome } from "./model";

/*
 * The Host-event side of notifications (android app design §6.3, §6.4).
 *
 * `model.ts` holds the decision table for already-understood requests; this
 * file turns the untrusted JSON payloads of RACP envelopes into those
 * requests, and holds the handful of primitives both sides share: the
 * notification id, the local-origin comparison, the background subscription
 * kinds and the turn outcome mapping.
 *
 * Payloads are unknown JSON from the network, so every field read here is
 * checked — the same way `features/conversation/prompts.ts` guards its cards.
 * Nothing here reads a clock: callers pass `now` so expiry is testable.
 */

/** §6.3: the only kinds a background host subscription asks for. */
export const BACKGROUND_EVENT_KINDS = [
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
] as const;

export type BackgroundEventKind = (typeof BACKGROUND_EVENT_KINDS)[number];

/** §6.4: `<kind>:<hostId>:<approvalId | inputId | turnId>`. */
export function notificationId(category: NotificationCategory, hostId: string, refId: string): string {
  return `${category}:${hostId}:${refId}`;
}

/** §6.1: a turn or approval counts as local only when its origin is this phone. */
export function initiatedLocally(originDeviceId: string | null, localDeviceId: string | null): boolean {
  return originDeviceId !== null && localDeviceId !== null && originDeviceId === localDeviceId;
}

const TURN_END_KINDS: Readonly<Record<string, TurnOutcome>> = {
  "turn.completed": "completed",
  "turn.failed": "failed",
  "turn.interrupted": "interrupted",
  "turn.canceled": "canceled",
};

export type EventHostContext = {
  readonly hostId: string;
  readonly hostLabel: string;
  /** This phone's account device id, for comparing with a turn's `origin`. */
  readonly localDeviceId: string | null;
  /** Session titles come from the Host's session list; the Host label stands in. */
  readonly sessionTitle: (sessionId: string) => string | undefined;
  /** Turns started from this phone, used when an event carries no `origin`. */
  readonly localTurnIds?: ReadonlySet<string>;
};

export type ParsedHostEvent =
  | { readonly type: "request"; readonly request: NotificationRequest }
  | { readonly type: "revoke"; readonly ids: readonly string[] }
  | { readonly type: "none" };

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

/** §4.12: turn events may carry `origin: { deviceId, label }` (on the payload or the turn). */
export function turnOriginDeviceId(payload: unknown): string | null {
  if (!record(payload)) return null;
  const direct = record(payload.origin) ? text(payload.origin.deviceId) : null;
  if (direct !== null) return direct;
  const turn = record(payload.turn) ? payload.turn : null;
  return turn !== null && record(turn.origin) ? text(turn.origin.deviceId) : null;
}

function sessionTitleOf(host: EventHostContext, sessionId: string): string {
  return text(host.sessionTitle(sessionId)) ?? host.hostLabel;
}

function baseOf(host: EventHostContext, sessionId: string): {
  hostId: string;
  hostLabel: string;
  sessionId: string;
  sessionTitle: string;
} {
  return {
    hostId: host.hostId,
    hostLabel: host.hostLabel,
    sessionId,
    sessionTitle: sessionTitleOf(host, sessionId),
  };
}

function isFuture(expiresAt: unknown, now: number): boolean {
  return typeof expiresAt === "string" && Date.parse(expiresAt) > now;
}

/**
 * Turn one Host event into a notification request (or the ids it revokes).
 */
export function requestFromEvent(
  host: EventHostContext,
  envelope: RacpEventEnvelope,
  now: number,
): ParsedHostEvent {
  switch (envelope.kind) {
    case "approval.requested": {
      const payload = envelope.payload;
      if (!record(payload)) return { type: "none" };
      const approvalId = text(payload.id);
      const sessionId = text(payload.sessionId);
      const turnId = text(payload.turnId);
      const approvalKind = payload.kind;
      if (
        approvalId === null || sessionId === null || turnId === null ||
        !(approvalKind === "tool" || approvalKind === "plan" || approvalKind === "goal") ||
        typeof payload.summary !== "string" || !isFuture(payload.expiresAt, now)
      ) {
        return { type: "none" };
      }
      if (envelope.sessionId !== undefined && envelope.sessionId !== sessionId) return { type: "none" };
      return {
        type: "request",
        request: {
          ...baseOf(host, sessionId),
          kind: "approval",
          approvalId,
          turnId,
          approvalKind,
          toolName: text(payload.toolName),
          summary: payload.summary,
          initiatedLocally: host.localTurnIds?.has(turnId) ?? false,
        },
      };
    }

    case "input.requested": {
      const payload = envelope.payload;
      if (!record(payload)) return { type: "none" };
      const inputId = text(payload.id);
      const sessionId = text(payload.sessionId);
      const turnId = text(payload.turnId);
      if (inputId === null || sessionId === null || turnId === null || !isFuture(payload.expiresAt, now)) {
        return { type: "none" };
      }
      if (envelope.sessionId !== undefined && envelope.sessionId !== sessionId) return { type: "none" };
      const first = Array.isArray(payload.questions) && record(payload.questions[0])
        ? payload.questions[0]
        : null;
      const question = first !== null ? first.question : null;
      if (question === null || typeof question !== "string") return { type: "none" };
      return {
        type: "request",
        request: {
          ...baseOf(host, sessionId),
          kind: "input",
          inputId,
          turnId,
          question,
        },
      };
    }

    case "turn.completed":
    case "turn.failed":
    case "turn.interrupted":
    case "turn.canceled": {
      const payload = envelope.payload;
      const turn = record(payload) && record(payload.turn) ? payload.turn : null;
      const turnId = text(envelope.turnId) ?? (turn !== null ? text(turn.id) : null);
      const sessionId = text(envelope.sessionId) ?? (turn !== null ? text(turn.sessionId) : null);
      if (turnId === null || sessionId === null) return { type: "none" };
      const errorCode = turn !== null && record(turn.error) ? text(turn.error.code) : null;
      const origin = turnOriginDeviceId(payload);
      return {
        type: "request",
        request: {
          ...baseOf(host, sessionId),
          kind: "turn",
          turnId,
          outcome: TURN_END_KINDS[envelope.kind],
          errorCode,
          initiatedLocally:
            initiatedLocally(origin, host.localDeviceId) || (host.localTurnIds?.has(turnId) ?? false),
          // A followed session is filled in by the caller that knows the bell state.
          followed: false,
        },
      };
    }

    case "approval.resolved": {
      const approvalId = record(envelope.payload) ? text(envelope.payload.approvalId) : null;
      return approvalId === null
        ? { type: "none" }
        : { type: "revoke", ids: [notificationId("approval", host.hostId, approvalId)] };
    }

    case "input.resolved": {
      const inputId = record(envelope.payload) ? text(envelope.payload.inputId) : null;
      return inputId === null
        ? { type: "none" }
        : { type: "revoke", ids: [notificationId("input", host.hostId, inputId)] };
    }

    default:
      return { type: "none" };
  }
}

/** §6.3: background notifications need the Host's `eventKindFilter` capability. */
export function hostSupportsBackgroundNotifications(
  capabilities: Pick<RacpServerCapabilities, "eventKindFilter"> | null | undefined,
): boolean {
  return capabilities?.eventKindFilter === true;
}

/** §6.4 id of one resolved request, without going through the event adapter. */
export function resolvedNotificationId(
  category: Exclude<NotificationCategory, "turn">,
  hostId: string,
  refId: string,
): string {
  return notificationId(category, hostId, refId);
}

/** §6.3: the kinds a host subscription filters on. */
export function backgroundSubscriptionKinds(): readonly BackgroundEventKind[] {
  return BACKGROUND_EVENT_KINDS;
}
