import type { CopyVars, NotificationCopy } from "./model";

/*
 * The remoteMessaging foreground service as a state machine (android app
 * design §6.2, T-MC-14/18).
 *
 * The Android side (`RemoteMessagingService.kt`) only keeps a notification and
 * `START_STICKY`; what may run, when it stops and what the persistent
 * notification says is decided here so it can be tested without a device.
 *
 * §6.2: “Start condition: signed in, this phone trusted, A-12's keep-connected
 * switch on, notification permission granted (Android 13+ asks for
 * POST_NOTIFICATIONS at runtime). Any one missing stops the service.”
 */

export type ServiceState = "off" | "starting" | "connected" | "reconnecting";

export type ServiceCondition = "signedIn" | "trusted" | "keepConnected" | "notificationsAllowed";

export type ServiceConditions = {
  readonly signedIn: boolean;
  readonly trusted: boolean;
  readonly keepConnected: boolean;
  readonly notificationsAllowed: boolean;
};

export type ServiceConditionReport = {
  /** True only when all four conditions hold (§6.2). */
  readonly shouldRun: boolean;
  /** Every condition that is not met, in the order of the checklist. */
  readonly missing: readonly ServiceCondition[];
};

export function serviceStartConditions(conditions: ServiceConditions): ServiceConditionReport {
  const missing: ServiceCondition[] = [];
  if (!conditions.signedIn) missing.push("signedIn");
  if (!conditions.trusted) missing.push("trusted");
  if (!conditions.keepConnected) missing.push("keepConnected");
  if (!conditions.notificationsAllowed) missing.push("notificationsAllowed");
  return { shouldRun: missing.length === 0, missing };
}

/**
 * Events the service reacts to. `conditions` is evaluated first: losing any
 * start condition (pause, sign-out, permission revoked) always turns the
 * service off (§6.2 state diagram).
 */
export type ServiceEvent =
  | { readonly type: "conditions"; readonly conditions: ServiceConditions }
  | { readonly type: "connected"; readonly hosts: number }
  | { readonly type: "disconnected" }
  | { readonly type: "paused" };

export function nextServiceState(state: ServiceState, event: ServiceEvent): ServiceState {
  if (event.type === "paused") return "off";
  if (event.type === "conditions") {
    return serviceStartConditions(event.conditions).shouldRun ? (state === "off" ? "starting" : state) : "off";
  }
  switch (event.type) {
    case "connected":
      return "connected";
    case "disconnected":
      // Nothing to reconnect to while the service is not allowed to run.
      return state === "off" ? "off" : "reconnecting";
  }
}

export function isRunning(state: ServiceState): boolean {
  return state !== "off";
}

/**
 * §6.2: the persistent notification sits on the low-importance `service`
 * channel and says “已连接 N 台设备” or “正在重连”, with “暂停后台连接”.
 */
export function serviceNotificationCopy(state: ServiceState, connectedHosts: number): NotificationCopy {
  const vars: CopyVars = { count: connectedHosts };
  if (state === "connected") {
    return {
      titleKey: "mobile.notifications.connectedDevices",
      titleVars: vars,
      bodyKey: "mobile.nav.notifications",
    };
  }
  // `starting` and `reconnecting` both read as “正在重连” until the link is ready.
  return {
    titleKey: "status.restarting",
    bodyKey: "mobile.notifications.backgroundConnection",
  };
}

/** §6.2: the action on the persistent notification. */
export const SERVICE_PAUSE_ACTION_KEY = "mobile.notifications.pauseBackground";

/** §7.1 A-12: the short status line beside the background switch. */
export function serviceStatusCopy(state: ServiceState): NotificationCopy {
  switch (state) {
    case "connected":
      return { titleKey: "status.hostOk", bodyKey: "mobile.notifications.backgroundConnection" };
    case "starting":
    case "reconnecting":
      return { titleKey: "status.restarting", bodyKey: "mobile.notifications.backgroundConnection" };
    case "off":
      return { titleKey: "mobile.notifications.serviceOff", bodyKey: "mobile.notifications.backgroundConnection" };
  }
}
