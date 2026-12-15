import { NativeModules, PermissionsAndroid, Platform } from "react-native";

import { type NotificationPermission, NO_NOTIFICATION_PERMISSION, type NotificationPort } from "./notifications";

/*
 * The React Native binding for the notification bridge (android app design
 * §6.2, §6.5; `NotificationBridgeModule.kt`).
 *
 * `NotificationBridge` owns the `remoteMessaging` foreground service, the three
 * notification channels and the system settings screen. `POST_NOTIFICATIONS`
 * is asked for with React Native's runtime permission API because that prompt
 * belongs to the Activity, not to a background service.
 *
 * Without the native module (a Metro-only session, a test, a non-Android
 * platform) `available` is false and every call degrades to "permission not
 * granted, nothing posted, no service": the A-12 screen then shows the
 * checklist instead of pretending the phone is listening in the background.
 */

type NativeNotificationModule = {
  permission(): Promise<{
    notificationsAllowed?: boolean;
    ignoringBatteryOptimizations?: boolean;
    serviceRunning?: boolean;
  }>;
  startService(title: string, body: string, pauseLabel: string): Promise<null>;
  stopService(): Promise<null>;
  postNotification(
    id: string,
    channel: string,
    title: string,
    body: string,
    alert: boolean,
  ): Promise<null>;
  cancelNotification(id: string): Promise<null>;
  openSystemSettings(): Promise<null>;
};

const MODULE_NAME = "NotificationBridge";

/** Android 13 (API 33) introduced the runtime POST_NOTIFICATIONS permission (§6.2). */
const POST_NOTIFICATIONS_API = 33;

function nativeModule(): NativeNotificationModule | null {
  const candidate = (NativeModules as Record<string, unknown>)[MODULE_NAME];
  if (typeof candidate !== "object" || candidate === null) return null;
  return candidate as NativeNotificationModule;
}

function normalize(value: unknown): NotificationPermission {
  if (typeof value !== "object" || value === null) return NO_NOTIFICATION_PERMISSION;
  const record = value as Record<string, unknown>;
  return {
    notificationsAllowed: record.notificationsAllowed === true,
    ignoringBatteryOptimizations: record.ignoringBatteryOptimizations === true,
    serviceRunning: record.serviceRunning === true,
  };
}

async function readPermission(module: NativeNotificationModule): Promise<NotificationPermission> {
  try {
    return normalize(await module.permission());
  } catch {
    // A failed permission read is "not granted", never a crash on launch.
    return NO_NOTIFICATION_PERMISSION;
  }
}

async function quietly(action: () => Promise<unknown>): Promise<void> {
  try {
    await action();
  } catch {
    // Posting or cancelling a notification must never take down the caller.
  }
}

export const nativeNotifications: NotificationPort = {
  get available() {
    return nativeModule() !== null;
  },

  async permission() {
    const module = nativeModule();
    return module === null ? NO_NOTIFICATION_PERMISSION : readPermission(module);
  },

  async requestPermission() {
    const module = nativeModule();
    if (module === null) return false;
    if (Platform.OS === "android" && Number(Platform.Version) >= POST_NOTIFICATIONS_API) {
      try {
        const result = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
        return result === PermissionsAndroid.RESULTS.GRANTED;
      } catch {
        // Fall through to the system state: the user may have granted it anyway.
      }
    }
    return (await readPermission(module)).notificationsAllowed;
  },

  async openSystemSettings() {
    const module = nativeModule();
    if (module === null) return;
    await quietly(() => module.openSystemSettings());
  },

  async startService(notification) {
    const module = nativeModule();
    if (module === null) return;
    await quietly(() => module.startService(notification.title, notification.body, notification.pauseLabel));
  },

  async stopService() {
    const module = nativeModule();
    if (module === null) return;
    await quietly(() => module.stopService());
  },

  async post(notification) {
    const module = nativeModule();
    if (module === null) return;
    await quietly(() =>
      module.postNotification(
        notification.id,
        notification.channel,
        notification.title,
        notification.body,
        notification.alert,
      ),
    );
  },

  async cancel(id) {
    const module = nativeModule();
    if (module === null) return;
    await quietly(() => module.cancelNotification(id));
  },
};
