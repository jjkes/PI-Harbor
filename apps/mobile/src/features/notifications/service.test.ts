import { describe, expect, it } from "vitest";

import {
  SERVICE_PAUSE_ACTION_KEY,
  nextServiceState,
  serviceNotificationCopy,
  serviceStartConditions,
  serviceStatusCopy,
} from "./service";

/*
 * The remoteMessaging foreground service rules (android app design §6.2) as a
 * pure state machine: the four start conditions, the state diagram and the
 * persistent notification's copy. The device-only half (process death, boot,
 * Android 15 boot broadcast limits) is T-MC-18 and lives on an emulator.
 */

const ALL_ON = { signedIn: true, trusted: true, keepConnected: true, notificationsAllowed: true };

describe("§6.2 service start conditions", () => {
  it("runs only when signed in, trusted, keep-connected and notifications are allowed", () => {
    expect(serviceStartConditions(ALL_ON)).toEqual({ shouldRun: true, missing: [] });
  });

  it("stops when any one condition is missing and names it", () => {
    expect(serviceStartConditions({ ...ALL_ON, signedIn: false })).toEqual({
      shouldRun: false,
      missing: ["signedIn"],
    });
    expect(serviceStartConditions({ ...ALL_ON, trusted: false })).toEqual({
      shouldRun: false,
      missing: ["trusted"],
    });
    expect(serviceStartConditions({ ...ALL_ON, keepConnected: false })).toEqual({
      shouldRun: false,
      missing: ["keepConnected"],
    });
    expect(serviceStartConditions({ ...ALL_ON, notificationsAllowed: false })).toEqual({
      shouldRun: false,
      missing: ["notificationsAllowed"],
    });
    expect(
      serviceStartConditions({ signedIn: false, trusted: false, keepConnected: false, notificationsAllowed: false }),
    ).toEqual({
      shouldRun: false,
      missing: ["signedIn", "trusted", "keepConnected", "notificationsAllowed"],
    });
  });
});

describe("§6.2 service state machine", () => {
  const conditions = (overrides: Partial<typeof ALL_ON> = {}) => ({
    type: "conditions" as const,
    conditions: { ...ALL_ON, ...overrides },
  });

  it("starts when the conditions become true and connects when the link is ready", () => {
    expect(nextServiceState("off", conditions())).toBe("starting");
    expect(nextServiceState("starting", { type: "connected", hosts: 2 })).toBe("connected");
    expect(nextServiceState("starting", conditions())).toBe("starting");
  });

  it("moves connected → reconnecting on disconnect and back on reconnect", () => {
    expect(nextServiceState("connected", { type: "disconnected" })).toBe("reconnecting");
    expect(nextServiceState("reconnecting", { type: "connected", hosts: 1 })).toBe("connected");
    // A disconnected service that is not allowed to run stays off.
    expect(nextServiceState("off", { type: "disconnected" })).toBe("off");
  });

  it("turns off when a start condition is lost or the user pauses", () => {
    for (const state of ["starting", "connected", "reconnecting"] as const) {
      expect(nextServiceState(state, conditions({ keepConnected: false }))).toBe("off");
      expect(nextServiceState(state, conditions({ signedIn: false }))).toBe("off");
      expect(nextServiceState(state, conditions({ trusted: false }))).toBe("off");
      expect(nextServiceState(state, conditions({ notificationsAllowed: false }))).toBe("off");
      expect(nextServiceState(state, { type: "paused" })).toBe("off");
    }
  });

  it("keeps its state when the conditions stay true", () => {
    for (const state of ["starting", "connected", "reconnecting"] as const) {
      expect(nextServiceState(state, conditions())).toBe(state);
    }
    expect(nextServiceState("off", conditions({ notificationsAllowed: false }))).toBe("off");
  });
});

describe("§6.2 persistent notification copy", () => {
  it("shows the connected device count while connected", () => {
    const copy = serviceNotificationCopy("connected", 2);
    expect(copy.titleKey).toBe("mobile.notifications.connectedDevices");
    expect(copy.titleVars).toEqual({ count: 2 });
    expect(copy.bodyKey).toBe("mobile.nav.notifications");
  });

  it("reads as reconnecting while starting or reconnecting", () => {
    expect(serviceNotificationCopy("reconnecting", 2).titleKey).toBe("status.restarting");
    expect(serviceNotificationCopy("starting", 0).titleKey).toBe("status.restarting");
  });

  it("names the pause action and the A-12 status line", () => {
    expect(SERVICE_PAUSE_ACTION_KEY).toBe("mobile.notifications.pauseBackground");
    expect(serviceStatusCopy("connected").titleKey).toBe("status.hostOk");
    expect(serviceStatusCopy("reconnecting").titleKey).toBe("status.restarting");
    expect(serviceStatusCopy("starting").titleKey).toBe("status.restarting");
    expect(serviceStatusCopy("off").titleKey).toBe("mobile.notifications.serviceOff");
  });
});
