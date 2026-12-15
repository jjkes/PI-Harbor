import type { NotificationChannel } from "../features/notifications/model";

/*
 * The platform port the notification feature talks to (android app design
 * §6.2, §6.5, §7.1 A-12).
 *
 * The React Native binding lives in `./notifications-native`; Node tests use
 * `memoryNotifications` here. Keeping the port free of `react-native` is what
 * lets the decision model and the screen's view model be tested without a
 * runtime (the same split as `./documents` and `./keystore`).
 */

export type NotificationPermission = {
  /** System notifications enabled and, on Android 13+, POST_NOTIFICATIONS granted. */
  readonly notificationsAllowed: boolean;
  /** This app is on the battery-optimization exemption list (§6.2 Doze guidance). */
  readonly ignoringBatteryOptimizations: boolean;
  /** The `remoteMessaging` foreground service is running right now. */
  readonly serviceRunning: boolean;
};

export type NotificationText = {
  readonly title: string;
  readonly body: string;
};

export type PostedNotification = NotificationText & {
  /** `<category>:<hostId>:<approvalId | inputId | turnId>` (§6.4). */
  readonly id: string;
  readonly channel: NotificationChannel;
  /** False when the same id is updated: the phone must not alert again (§6.4). */
  readonly alert: boolean;
};

export type ServiceNotification = NotificationText & {
  /** The “暂停后台连接” action label on the persistent notification (§6.2). */
  readonly pauseLabel: string;
};

export interface NotificationPort {
  /** False when the native module is absent (Metro-only, tests, non-Android). */
  readonly available: boolean;
  permission(): Promise<NotificationPermission>;
  requestPermission(): Promise<boolean>;
  openSystemSettings(): Promise<void>;
  startService(notification: ServiceNotification): Promise<void>;
  stopService(): Promise<void>;
  post(notification: PostedNotification): Promise<void>;
  cancel(id: string): Promise<void>;
}

export type MemoryNotificationPort = NotificationPort & {
  readonly posted: PostedNotification[];
  readonly cancelled: string[];
  readonly serviceStarts: ServiceNotification[];
  /** Mutable counters: the fake bumps them in place as calls arrive. */
  serviceStops: number;
  settingsOpened: number;
  permissionRequests: number;
  state: NotificationPermission;
};

export const NO_NOTIFICATION_PERMISSION: NotificationPermission = {
  notificationsAllowed: false,
  ignoringBatteryOptimizations: false,
  serviceRunning: false,
};

/** An in-memory port for tests: records calls, returns a fixed permission state. */
export function memoryNotifications(
  initial: Partial<NotificationPermission> & { readonly available?: boolean } = {},
): MemoryNotificationPort {
  const { available = true, ...permission } = initial;
  const port: MemoryNotificationPort = {
    available,
    state: { ...NO_NOTIFICATION_PERMISSION, ...permission },
    posted: [],
    cancelled: [],
    serviceStarts: [],
    serviceStops: 0,
    settingsOpened: 0,
    permissionRequests: 0,
    async permission() {
      return port.state;
    },
    async requestPermission() {
      port.permissionRequests += 1;
      port.state = { ...port.state, notificationsAllowed: true };
      return true;
    },
    async openSystemSettings() {
      port.settingsOpened += 1;
    },
    async startService(notification) {
      port.serviceStarts.push(notification);
      port.state = { ...port.state, serviceRunning: true };
    },
    async stopService() {
      port.serviceStops += 1;
      port.state = { ...port.state, serviceRunning: false };
    },
    async post(notification) {
      port.posted.push(notification);
    },
    async cancel(id) {
      port.cancelled.push(id);
    },
  };
  return port;
}
