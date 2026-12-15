import type { NotificationPermission } from "../../platform/notifications";
import type { NotificationCopy } from "./model";
import type { NotificationPreferences } from "./preferences";
import {
  type ServiceCondition,
  type ServiceConditions,
  type ServiceState,
  serviceStartConditions,
  serviceStatusCopy,
} from "./service";

/*
 * A-12's screen model (android app design §7.1: “background connection
 * switch, permission checklist, reminder switches, whether each computer
 * supports it | service status, permissions | switches, go to system
 * settings”).
 *
 * Pure: the account gate, the stored switches, the permission readings and
 * the Hosts go in; the rows the screen draws come out. The screen itself only
 * picks components, which is what lets this be tested in Node.
 */

/** One connectable Host and whether it can filter background events (§6.3). */
export type NotificationHostSupport = {
  readonly deviceId: string;
  readonly hostId: string;
  readonly label: string;
  readonly online: boolean;
  readonly supportsBackgroundNotifications: boolean;
};

export type ChecklistItemId = "account" | "keepConnected" | "notifications" | "battery";

export type ChecklistAction = "fixNotifications" | "openSettings";

export type ChecklistItem = {
  readonly id: ChecklistItemId;
  readonly ok: boolean;
  readonly titleKey: string;
  readonly detailKey: string;
  /** What the row's button does; `null` when the row needs no action. */
  readonly action: ChecklistAction | null;
};

export type NotificationsViewInput = {
  readonly signedIn: boolean;
  readonly trusted: boolean;
  readonly preferences: NotificationPreferences;
  readonly permission: NotificationPermission;
  readonly service: ServiceState;
  readonly hosts: readonly NotificationHostSupport[];
};

export type NotificationsView = {
  readonly service: {
    readonly state: ServiceState;
    readonly shouldRun: boolean;
    readonly missing: readonly ServiceCondition[];
    readonly conditions: ServiceConditions;
    /** The short status line beside the background switch. */
    readonly status: NotificationCopy;
    readonly keepConnected: boolean;
  };
  readonly preferences: NotificationPreferences;
  readonly checklist: readonly ChecklistItem[];
  readonly hosts: readonly NotificationHostSupport[];
  /** True when at least one Host will be left out of background notifications (§6.3). */
  readonly hasUnsupportedHosts: boolean;
};

export function notificationsViewModel(input: NotificationsViewInput): NotificationsView {
  const conditions: ServiceConditions = {
    signedIn: input.signedIn,
    trusted: input.trusted,
    keepConnected: input.preferences.keepConnected,
    notificationsAllowed: input.permission.notificationsAllowed,
  };
  const start = serviceStartConditions(conditions);

  const checklist: ChecklistItem[] = [
    {
      id: "account",
      ok: input.signedIn && input.trusted,
      titleKey: "mobile.notifications.checkAccount",
      detailKey: "mobile.notifications.checkAccountDetail",
      action: null,
    },
    {
      id: "keepConnected",
      ok: input.preferences.keepConnected,
      titleKey: "mobile.notifications.checkKeepConnected",
      detailKey: "mobile.notifications.checkKeepConnectedDetail",
      action: null,
    },
    {
      id: "notifications",
      ok: input.permission.notificationsAllowed,
      titleKey: "mobile.notifications.checkNotifications",
      detailKey: "mobile.notifications.checkNotificationsDetail",
      action: input.permission.notificationsAllowed ? null : "fixNotifications",
    },
    {
      id: "battery",
      ok: input.permission.ignoringBatteryOptimizations,
      titleKey: "mobile.notifications.checkBattery",
      detailKey: "mobile.notifications.checkBatteryDetail",
      action: input.permission.ignoringBatteryOptimizations ? null : "openSettings",
    },
  ];

  return {
    service: {
      state: input.service,
      shouldRun: start.shouldRun,
      missing: start.missing,
      conditions,
      status: serviceStatusCopy(input.service),
      keepConnected: input.preferences.keepConnected,
    },
    preferences: input.preferences,
    checklist,
    hosts: input.hosts,
    hasUnsupportedHosts: input.hosts.some((host) => !host.supportsBackgroundNotifications),
  };
}
