import { beforeEach, describe, expect, it, vi } from "vitest";

/*
 * The React Native binding for `NotificationBridge` (android app design §6.2,
 * §6.5). Without the native module — a Metro-only session, a test, a
 * non-Android platform — every call degrades to "not available, nothing
 * posted, no service", so A-12 shows the checklist instead of pretending the
 * phone is listening in the background.
 */

const host = vi.hoisted(() => ({
  modules: {} as Record<string, unknown>,
  platform: { OS: "android", Version: 34 as number | string },
  request: vi.fn(async () => "granted"),
}));

vi.mock("react-native", () => ({
  NativeModules: host.modules,
  Platform: host.platform,
  PermissionsAndroid: {
    request: host.request,
    PERMISSIONS: { POST_NOTIFICATIONS: "android.permission.POST_NOTIFICATIONS" },
    RESULTS: { GRANTED: "granted", DENIED: "denied" },
  },
}));

import { NO_NOTIFICATION_PERMISSION } from "./notifications";
import { nativeNotifications } from "./notifications-native";

beforeEach(() => {
  for (const key of Object.keys(host.modules)) delete host.modules[key];
  host.platform.OS = "android";
  host.platform.Version = 34;
  host.request.mockReset();
  host.request.mockResolvedValue("granted");
});

describe("notifications-native without the native module", () => {
  it("reports not available and treats every permission as not granted", async () => {
    expect(nativeNotifications.available).toBe(false);
    await expect(nativeNotifications.permission()).resolves.toEqual(NO_NOTIFICATION_PERMISSION);
    await expect(nativeNotifications.requestPermission()).resolves.toBe(false);
    expect(host.request).not.toHaveBeenCalled();
  });

  it("degrades every write to a no-op instead of throwing", async () => {
    await expect(nativeNotifications.post({
      id: "approval:host:a1",
      channel: "reply",
      title: "t",
      body: "b",
      alert: true,
    })).resolves.toBeUndefined();
    await expect(nativeNotifications.cancel("approval:host:a1")).resolves.toBeUndefined();
    await expect(nativeNotifications.startService({ title: "t", body: "b", pauseLabel: "p" })).resolves.toBeUndefined();
    await expect(nativeNotifications.stopService()).resolves.toBeUndefined();
    await expect(nativeNotifications.openSystemSettings()).resolves.toBeUndefined();
  });
});

describe("notifications-native with the native module", () => {
  function install() {
    const module = {
      permission: vi.fn(async () => ({
        notificationsAllowed: true,
        ignoringBatteryOptimizations: true,
        serviceRunning: true,
      })),
      startService: vi.fn(async () => null),
      stopService: vi.fn(async () => null),
      postNotification: vi.fn(async () => null),
      cancelNotification: vi.fn(async () => null),
      openSystemSettings: vi.fn(async () => null),
    };
    host.modules.NotificationBridge = module;
    return module;
  }

  it("normalizes the permission map and forwards the service and notification calls", async () => {
    const module = install();
    expect(nativeNotifications.available).toBe(true);
    await expect(nativeNotifications.permission()).resolves.toEqual({
      notificationsAllowed: true,
      ignoringBatteryOptimizations: true,
      serviceRunning: true,
    });

    await nativeNotifications.startService({ title: "Connected", body: "b", pauseLabel: "Pause" });
    expect(module.startService).toHaveBeenCalledWith("Connected", "b", "Pause");

    await nativeNotifications.stopService();
    expect(module.stopService).toHaveBeenCalledOnce();

    await nativeNotifications.post({
      id: "turn:host:t1",
      channel: "done",
      title: "Fix tests finished",
      body: "The chat finished successfully.",
      alert: false,
    });
    expect(module.postNotification).toHaveBeenCalledWith(
      "turn:host:t1",
      "done",
      "Fix tests finished",
      "The chat finished successfully.",
      false,
    );

    await nativeNotifications.cancel("turn:host:t1");
    expect(module.cancelNotification).toHaveBeenCalledWith("turn:host:t1");

    await nativeNotifications.openSystemSettings();
    expect(module.openSystemSettings).toHaveBeenCalledOnce();
  });

  it("treats a failed permission read as not granted and swallows a failed post", async () => {
    const module = install();
    module.permission.mockRejectedValueOnce(new Error("binder died"));
    await expect(nativeNotifications.permission()).resolves.toEqual(NO_NOTIFICATION_PERMISSION);
    module.postNotification.mockRejectedValueOnce(new Error("not allowed"));
    await expect(nativeNotifications.post({
      id: "approval:host:a1",
      channel: "reply",
      title: "t",
      body: "b",
      alert: true,
    })).resolves.toBeUndefined();
  });

  it("asks POST_NOTIFICATIONS on Android 13+ and falls back to the system state on older releases", async () => {
    const module = install();
    await expect(nativeNotifications.requestPermission()).resolves.toBe(true);
    expect(host.request).toHaveBeenCalledWith("android.permission.POST_NOTIFICATIONS");

    host.request.mockResolvedValueOnce("denied");
    await expect(nativeNotifications.requestPermission()).resolves.toBe(false);

    host.platform.Version = 30;
    host.request.mockClear();
    await expect(nativeNotifications.requestPermission()).resolves.toBe(true);
    expect(host.request).not.toHaveBeenCalled();
    expect(module.permission).toHaveBeenCalledTimes(1);
  });
});
