import type { RacpEventEnvelope, RacpSessionSnapshot } from "@pi-harbor/shared";

import { NotificationLedger } from "./dedupe";
import {
  type ForegroundContext,
  decideNotification,
  genericCopy,
  type NotificationAction,
  type NotificationCategory,
  type NotificationChannel,
  type NotificationCopy,
  type NotificationDecision,
  type NotificationNoneReason,
  type NotificationTarget,
  requestFromEvent,
  snapshotRequests,
} from "./model";
import type { NotificationPreferences } from "./preferences";

/*
 * The background notification owner (android app design §6.1–§6.4).
 *
 * `model.ts` decides whether one notification should exist; this class keeps
 * the phone's side of the table: the ledger that dedupes ids across restarts
 * (§6.4), the active notifications so a `resolved` or an opened session can
 * revoke them, and the hand-off to the platform delivery port. It imports no
 * React and no `react-native`, so Node tests drive it with a fake delivery.
 */

/** One notification as the platform posts it; copy is already keyed, not resolved. */
export type DeliveryNotice = {
  readonly id: string;
  readonly channel: NotificationChannel;
  readonly copy: NotificationCopy;
  /** False for a repeat of the same id: update in place, never pop again (§6.4). */
  readonly alert: boolean;
  readonly target: NotificationTarget;
  readonly actions: readonly NotificationAction[];
};

export interface NotificationDelivery {
  post(notice: DeliveryNotice): void;
  cancel(id: string): void;
}

export type ActiveNotification = {
  readonly id: string;
  readonly category: NotificationCategory;
  readonly channel: NotificationChannel;
  readonly presentation: "system" | "banner";
  /** The copy actually posted: content, or the generic lock-screen copy (§6.5). */
  readonly copy: NotificationCopy;
  readonly target: NotificationTarget;
  readonly postedAt: number;
};

/** What the center needs to know about a Host to judge its events. */
export type HostNotificationView = {
  readonly hostId: string;
  readonly hostLabel: string;
  readonly isApprover: boolean;
  readonly supportsBackgroundNotifications: boolean;
  readonly localDeviceId: string | null;
  readonly sessionTitle: (sessionId: string) => string | undefined;
};

export type ApplyResult =
  | { readonly kind: "ignored" }
  | { readonly kind: "none"; readonly reason: NotificationNoneReason }
  | {
      readonly kind: "posted";
      readonly id: string;
      readonly channel: NotificationChannel;
      readonly presentation: "system" | "banner";
      readonly copy: NotificationCopy;
      readonly alert: boolean;
    }
  | { readonly kind: "updated"; readonly id: string; readonly copy: NotificationCopy }
  | { readonly kind: "revoked"; readonly ids: readonly string[] };

export type NotificationCenterOptions = {
  readonly delivery: NotificationDelivery;
  readonly preferences: () => NotificationPreferences;
  readonly foreground: () => ForegroundContext;
  /** The phone's per-session “关注” bell (§6.1). Off unless the phone stored it. */
  readonly followed?: (hostId: string, sessionId: string) => boolean;
  readonly now?: () => number;
  readonly ledger?: NotificationLedger;
  /** Called whenever the ledger changes, so the hook can seal it in a slot. */
  readonly onLedgerChange?: (serialized: string) => void;
  /** Called whenever the active set changes, so the app can re-read `banners()` (§6.1). */
  readonly onChange?: () => void;
};

const LOCAL_TURN_LIMIT = 256;
const DISMISSED_LIMIT = 256;

export class NotificationCenter {
  private readonly ledger: NotificationLedger;
  private readonly active = new Map<string, ActiveNotification>();
  /** Ids the user closed: a replayed event must not bring their banner back. */
  private readonly dismissed = new Set<string>();
  private readonly localTurns = new Set<string>();
  private readonly now: () => number;

  constructor(private readonly options: NotificationCenterOptions) {
    this.ledger = options.ledger ?? new NotificationLedger();
    this.now = options.now ?? (() => Date.now());
  }

  /** Turns this phone sent: they count as local even when no event carried `origin`. */
  noteLocalTurn(turnId: string): void {
    if (!turnId.trim()) return;
    this.localTurns.add(turnId);
    if (this.localTurns.size > LOCAL_TURN_LIMIT) {
      const oldest = this.localTurns.values().next().value;
      if (oldest !== undefined) this.localTurns.delete(oldest);
    }
  }

  /** The bell on a session's title bar (§6.1) says whether finished turns notify. */
  private isFollowed(hostId: string, sessionId: string): boolean {
    return this.options.followed?.(hostId, sessionId) ?? false;
  }

  /** One envelope from a Host link. */
  apply(host: HostNotificationView, envelope: RacpEventEnvelope): ApplyResult {
    const now = this.now();
    const parsed = requestFromEvent({ ...host, localTurnIds: this.localTurns }, envelope, now);
    switch (parsed.type) {
      case "none":
        return { kind: "ignored" };
      case "revoke": {
        const ids = this.revokeIds(parsed.ids);
        return ids.length === 0 ? { kind: "ignored" } : { kind: "revoked", ids };
      }
      case "request": {
        const request = parsed.request.kind === "turn"
          ? { ...parsed.request, followed: this.isFollowed(parsed.request.hostId, parsed.request.sessionId) }
          : parsed.request;
        return this.evaluate(host, request, now);
      }
    }
  }

  /**
   * Rebuild “needs reply” after a cursor expired (§6.4): only the snapshot's
   * `pendingApprovals` and `pendingInputs`. Missed turn endings are never
   * backfilled, so nothing here reads a finished turn.
   */
  rebuildFromSnapshot(host: HostNotificationView, snapshot: RacpSessionSnapshot): readonly ApplyResult[] {
    const now = this.now();
    const approvals = (snapshot.pendingApprovals ?? []).filter(
      (approval) => Date.parse(approval.expiresAt) > now,
    );
    const inputs = (snapshot.pendingInputs ?? []).filter((request) => Date.parse(request.expiresAt) > now);
    const requests = snapshotRequests({
      hostId: host.hostId,
      hostLabel: host.hostLabel,
      sessionId: snapshot.session.id,
      sessionTitle: snapshot.session.title.trim() || host.hostLabel,
      localTurnIds: this.localTurns,
      pendingApprovals: approvals,
      pendingInputs: inputs,
    });
    return requests.map((request) => this.evaluate(host, request, now));
  }

  /**
   * The user opened this session: finished-turn notifications for it are
   * revoked (§6.1 “用户打开这个会话”). Reply notifications stay until their
   * request is resolved — opening the list is not answering the card.
   */
  opened(hostId: string, sessionId: string): readonly string[] {
    const ids: string[] = [];
    for (const entry of this.active.values()) {
      if (entry.channel === "done" && entry.target.hostId === hostId && entry.target.sessionId === sessionId) {
        ids.push(entry.id);
      }
    }
    return this.revokeIds(ids);
  }

  /**
   * A banner dismissed by the user, or a notification the system already
   * removed. The id is remembered, so a replayed event updates the notification
   * in place (§6.4) without bringing a closed banner back.
   */
  dismiss(id: string): boolean {
    const revoked = this.revokeIds([id]).length > 0;
    if (revoked) this.noteDismissed(id);
    return revoked;
  }

  /**
   * Drops every active notification and every dismissal: the account on this
   * phone changed, and nothing of the previous one may stay on screen (§3.4).
   */
  clear(): readonly string[] {
    this.dismissed.clear();
    return this.revokeIds([...this.active.keys()]);
  }

  /** Active notifications, oldest first. */
  activeNotifications(): readonly ActiveNotification[] {
    return [...this.active.values()].sort((left, right) => left.postedAt - right.postedAt);
  }

  /** Only the in-app banners the user has not closed (§6.1: foreground on another screen). */
  banners(): readonly ActiveNotification[] {
    return this.activeNotifications().filter(
      (entry) => entry.presentation === "banner" && !this.dismissed.has(entry.id),
    );
  }

  private noteDismissed(id: string): void {
    this.dismissed.add(id);
    if (this.dismissed.size > DISMISSED_LIMIT) {
      const oldest = this.dismissed.values().next().value;
      if (oldest !== undefined) this.dismissed.delete(oldest);
    }
  }

  serializeLedger(): string {
    return this.ledger.serialize();
  }

  private evaluate(
    host: HostNotificationView,
    request: Parameters<typeof decideNotification>[0],
    now: number,
  ): ApplyResult {
    const decision = decideNotification(request, {
      isApprover: host.isApprover,
      preferences: this.options.preferences(),
      foreground: this.options.foreground(),
      supportsBackgroundNotifications: host.supportsBackgroundNotifications,
    });
    if (decision.action === "none") return { kind: "none", reason: decision.reason };
    return this.deliver(decision, now);
  }

  private deliver(decision: Extract<NotificationDecision, { action: "notify" }>, now: number): ApplyResult {
    const outcome = this.ledger.admit(decision.id, now);
    if (outcome === "new") this.options.onLedgerChange?.(this.ledger.serialize());

    const previous = this.active.get(decision.id);
    const active: ActiveNotification = {
      id: decision.id,
      category: decision.category,
      channel: decision.channel,
      presentation: decision.presentation,
      copy: decision.copy,
      target: decision.target,
      postedAt: previous?.postedAt ?? now,
    };
    this.active.set(decision.id, active);
    this.options.onChange?.();
    // §6.5: with “锁屏显示内容” off, what gets posted is only a count.
    const copy = this.presentedCopy(decision);
    if (decision.presentation === "system") {
      this.options.delivery.post({
        id: decision.id,
        channel: decision.channel,
        copy,
        alert: outcome === "new",
        target: decision.target,
        actions: decision.actions,
      });
    }
    if (outcome === "new") {
      return {
        kind: "posted",
        id: decision.id,
        channel: decision.channel,
        presentation: decision.presentation,
        copy,
        alert: true,
      };
    }
    return { kind: "updated", id: decision.id, copy };
  }

  private presentedCopy(decision: Extract<NotificationDecision, { action: "notify" }>): NotificationCopy {
    // The persistent service notification is built by `service.ts`, not here.
    if (decision.channel === "service") return decision.copy;
    if (this.options.preferences().showOnLockScreen) return decision.copy;
    let count = 0;
    for (const entry of this.active.values()) {
      if (entry.channel === decision.channel) count += 1;
    }
    return genericCopy(decision.channel, count);
  }

  private revokeIds(ids: readonly string[]): readonly string[] {
    const revoked: string[] = [];
    for (const id of ids) {
      if (!this.active.delete(id)) continue;
      this.options.delivery.cancel(id);
      revoked.push(id);
    }
    if (revoked.length > 0) this.options.onChange?.();
    return revoked;
  }
}

