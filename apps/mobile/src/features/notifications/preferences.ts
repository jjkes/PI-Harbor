/*
 * What A-12 lets the user choose about notifications and the background
 * connection (android app design §6.1, §6.2, §6.5, §7.1 A-12).
 *
 * Kept apart from `features/account/settings.ts` so the notification model can
 * read these values without depending on the sealed settings document; the
 * document embeds one of these under `notifications`.
 */

/** §6.1: approvals cover every session by default, or only turns this phone started. */
export type ApprovalNotificationScope = "all" | "mine";

const APPROVAL_SCOPES: readonly string[] = ["all", "mine"];

export type NotificationPreferences = {
  /**
   * A-12 “后台保持连接” (§6.2). One of the four start conditions of the
   * foreground service; the switch itself does not grant the other three.
   */
  readonly keepConnected: boolean;
  /** §6.1: “approval notifications cover all sessions” versus “only mine”. */
  readonly approvalScope: ApprovalNotificationScope;
  /** A-12 “锁屏显示内容” (§6.5): off by default, so lock screen shows counts only. */
  readonly showOnLockScreen: boolean;
};

/**
 * A fresh phone keeps the background connection on — after joining, the user's
 * expectation is that approvals and finished turns reach them — while the lock
 * screen shows counts and generic copy until they opt in (§6.5).
 */
export const defaultNotificationPreferences: NotificationPreferences = {
  keepConnected: true,
  approvalScope: "all",
  showOnLockScreen: false,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function approvalScopeOf(value: unknown): ApprovalNotificationScope {
  return typeof value === "string" && APPROVAL_SCOPES.includes(value)
    ? (value as ApprovalNotificationScope)
    : defaultNotificationPreferences.approvalScope;
}

/**
 * Field-level repair, like the settings document itself: a damaged field falls
 * back to its default without discarding the others.
 */
export function parseNotificationPreferences(value: unknown): NotificationPreferences {
  if (!isRecord(value)) return defaultNotificationPreferences;
  return {
    keepConnected:
      typeof value.keepConnected === "boolean" ? value.keepConnected : defaultNotificationPreferences.keepConnected,
    approvalScope: approvalScopeOf(value.approvalScope),
    showOnLockScreen:
      typeof value.showOnLockScreen === "boolean"
        ? value.showOnLockScreen
        : defaultNotificationPreferences.showOnLockScreen,
  };
}

export function equalNotificationPreferences(
  left: NotificationPreferences,
  right: NotificationPreferences,
): boolean {
  return (
    left.keepConnected === right.keepConnected &&
    left.approvalScope === right.approvalScope &&
    left.showOnLockScreen === right.showOnLockScreen
  );
}
