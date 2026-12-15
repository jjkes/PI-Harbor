import { describe, expect, it } from "vitest";

import { NO_NOTIFICATION_PERMISSION, type NotificationPermission } from "../../platform/notifications";
import { defaultNotificationPreferences, type NotificationPreferences } from "./preferences";
import { type NotificationHostSupport, notificationsViewModel } from "./view-model";

/*
 * A-12's screen model (android app design §7.1): background switch, permission
 * checklist, reminder switches and whether each computer supports background
 * notifications (§6.3).
 */

const ALLOWED: NotificationPermission = {
  notificationsAllowed: true,
  ignoringBatteryOptimizations: true,
  serviceRunning: true,
};

const HOST: NotificationHostSupport = {
  deviceId: "mac",
  hostId: "host-mac",
  label: "MacBook-Work",
  online: true,
  supportsBackgroundNotifications: true,
};

function view(
  overrides: {
    readonly signedIn?: boolean;
    readonly trusted?: boolean;
    readonly preferences?: Partial<NotificationPreferences>;
    readonly permission?: Partial<NotificationPermission>;
    readonly service?: "off" | "starting" | "connected" | "reconnecting";
    readonly hosts?: readonly NotificationHostSupport[];
  } = {},
) {
  return notificationsViewModel({
    signedIn: overrides.signedIn ?? true,
    trusted: overrides.trusted ?? true,
    preferences: { ...defaultNotificationPreferences, ...overrides.preferences },
    permission: { ...ALLOWED, ...overrides.permission },
    service: overrides.service ?? "connected",
    hosts: overrides.hosts ?? [HOST],
  });
}

function item(model: ReturnType<typeof view>, id: string) {
  const found = model.checklist.find((entry) => entry.id === id);
  if (!found) throw new Error(`missing checklist item ${id}`);
  return found;
}

describe("A-12 notifications view model", () => {
  it("starts the service when the account, the switch and the permissions all line up", () => {
    const model = view();
    expect(model.service.shouldRun).toBe(true);
    expect(model.service.missing).toEqual([]);
    expect(model.service.state).toBe("connected");
    expect(model.service.status).toEqual({
      titleKey: "status.hostOk",
      bodyKey: "mobile.notifications.backgroundConnection",
    });
    expect(model.service.keepConnected).toBe(true);
    expect(model.checklist.map((entry) => [entry.id, entry.ok, entry.action])).toEqual([
      ["account", true, null],
      ["keepConnected", true, null],
      ["notifications", true, null],
      ["battery", true, null],
    ]);
  });

  it("offers the system prompt or settings when notification permission is missing", () => {
    const model = view({ permission: NO_NOTIFICATION_PERMISSION });
    expect(model.service.shouldRun).toBe(false);
    expect(model.service.missing).toEqual(["notificationsAllowed"]);
    expect(item(model, "notifications")).toMatchObject({ ok: false, action: "fixNotifications" });
    expect(item(model, "battery")).toMatchObject({ ok: false, action: "openSettings" });
    // The account and the switch are still satisfied: only the permission rows ask for action.
    expect(item(model, "account").ok).toBe(true);
    expect(item(model, "keepConnected").ok).toBe(true);
  });

  it("turns the service off and shows the off status when the background switch is off", () => {
    const model = view({ preferences: { keepConnected: false }, service: "off" });
    expect(model.service.shouldRun).toBe(false);
    expect(model.service.missing).toEqual(["keepConnected"]);
    expect(model.service.keepConnected).toBe(false);
    expect(model.service.status.titleKey).toBe("mobile.notifications.serviceOff");
    expect(item(model, "keepConnected")).toMatchObject({ ok: false, action: null });
  });

  it("reads as reconnecting while starting or reconnecting, with the connected device copy keys", () => {
    expect(view({ service: "reconnecting" }).service.status.titleKey).toBe("status.restarting");
    expect(view({ service: "starting" }).service.status.titleKey).toBe("status.restarting");
  });

  it("fails the account row and the service when the phone is not signed in or not trusted", () => {
    const signedOut = view({ signedIn: false, service: "off" });
    expect(signedOut.service.missing).toEqual(["signedIn"]);
    expect(item(signedOut, "account")).toMatchObject({ ok: false, action: null });

    const untrusted = view({ trusted: false, service: "off" });
    expect(untrusted.service.missing).toEqual(["trusted"]);
    expect(item(untrusted, "account").ok).toBe(false);
  });

  it("passes the reminder switches through to the screen", () => {
    const model = view({ preferences: { approvalScope: "mine", showOnLockScreen: true } });
    expect(model.preferences).toEqual({
      keepConnected: true,
      approvalScope: "mine",
      showOnLockScreen: true,
    });
  });

  it("marks hosts that cannot filter event kinds so A-12 can say so (§6.3)", () => {
    const legacy: NotificationHostSupport = {
      deviceId: "old",
      hostId: "host-old",
      label: "Old Studio",
      online: true,
      supportsBackgroundNotifications: false,
    };
    expect(view({ hosts: [HOST] }).hasUnsupportedHosts).toBe(false);
    const mixed = view({ hosts: [HOST, legacy] });
    expect(mixed.hasUnsupportedHosts).toBe(true);
    expect(mixed.hosts.map((host) => [host.label, host.supportsBackgroundNotifications])).toEqual([
      ["MacBook-Work", true],
      ["Old Studio", false],
    ]);
    expect(view({ hosts: [] }).hasUnsupportedHosts).toBe(false);
  });
});
