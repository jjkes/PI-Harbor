import { describe, expect, it } from "vitest";

import { memoryDocuments } from "../../platform/documents";
import { defaultNotificationPreferences } from "../notifications/preferences";
import { clearAccountScopedSettings, defaultSettings, parseSettings, SETTINGS_SLOT, settingsStore } from "./settings";

/*
 * The phone's own document (android app design §3.4, §4.4): the sharing switch,
 * the language and the theme survive a restart, and a slot this build cannot
 * read never stops the app from launching.
 */

describe("parsing the stored settings", () => {
  it("yields the defaults when nothing was stored", () => {
    expect(parseSettings(null)).toEqual(defaultSettings);
  });

  it("ignores a document it cannot parse", () => {
    expect(parseSettings("{not json")).toEqual(defaultSettings);
  });

  it("ignores a document from another version instead of guessing its fields", () => {
    expect(parseSettings(JSON.stringify({ v: 2, sharingEnabled: true, theme: "dark" }))).toEqual(defaultSettings);
  });

  it("keeps the good fields and repairs the bad ones", () => {
    const settings = parseSettings(
      JSON.stringify({ v: 1, sharingEnabled: true, sharingConfirmed: "yes", theme: "sepia" }),
    );
    expect(settings).toEqual({
      v: 1,
      sharingEnabled: true,
      // A non-boolean is not "true by accident": it falls back to the default.
      sharingConfirmed: false,
      // An unknown mode follows the system rather than pinning something odd.
      theme: "system",
      // An unknown language follows the phone rather than pinning a catalog.
      language: "auto",
      // A storage written before A-12 has no notification block: defaults apply.
      notifications: defaultNotificationPreferences,
      // A storage written before the bell follows nothing (§6.1).
      followedSessions: [],
    });
  });

  it("keeps a pinned language and follows the phone for an unknown one", () => {
    const base = { v: 1, sharingEnabled: false, sharingConfirmed: false, theme: "system" };
    expect(parseSettings(JSON.stringify({ ...base, language: "zh-CN" })).language).toBe("zh-CN");
    expect(parseSettings(JSON.stringify({ ...base, language: "zh_Cn" })).language).toBe("auto");
    expect(defaultSettings.language).toBe("auto");
  });

  it("reads a document written before the bell without dropping its settings", () => {
    const settings = parseSettings(JSON.stringify({
      v: 1,
      sharingEnabled: true,
      sharingConfirmed: true,
      theme: "dark",
      notifications: { keepConnected: false, approvalScope: "mine", showOnLockScreen: true },
    }));
    expect(settings).toEqual({
      v: 1,
      sharingEnabled: true,
      sharingConfirmed: true,
      theme: "dark",
      language: "auto",
      notifications: { keepConnected: false, approvalScope: "mine", showOnLockScreen: true },
      followedSessions: [],
    });
  });

  it("repairs a damaged followed list without discarding the other fields", () => {
    const base = { v: 1, sharingEnabled: true, sharingConfirmed: true, theme: "light" };
    expect(parseSettings(JSON.stringify({ ...base, followedSessions: "host-1:s1" })).followedSessions).toEqual([]);
    expect(parseSettings(JSON.stringify({ ...base, followedSessions: { 0: "host-1:s1" } })).followedSessions).toEqual([]);
    expect(parseSettings(JSON.stringify({ ...base, followedSessions: ["host-1:s1", 7, "", "host-1:s1"] })))
      .toMatchObject({ followedSessions: ["host-1:s1"], sharingEnabled: true, theme: "light" });
  });
});

describe("the settings store", () => {
  it("round-trips the sharing switch, the theme, A-12's switches and the bell", async () => {
    const documents = memoryDocuments();
    const store = settingsStore(documents);
    const notifications = { keepConnected: false, approvalScope: "mine", showOnLockScreen: true } as const;
    const settings = {
      v: 1,
      sharingEnabled: true,
      sharingConfirmed: true,
      theme: "dark",
      language: "zh-CN",
      notifications,
      followedSessions: ["host-1:s1", "host-2:s2"],
    } as const;

    await store.save(settings);

    expect(JSON.parse((await documents.get(SETTINGS_SLOT)) ?? "{}")).toEqual(settings);
    await expect(store.load()).resolves.toEqual(settings);
  });

  it("stores the bell list without duplicates", async () => {
    const documents = memoryDocuments();
    await settingsStore(documents).save({ ...defaultSettings, followedSessions: ["host-1:s1", "host-1:s1"] });
    await expect(settingsStore(documents).load()).resolves.toMatchObject({ followedSessions: ["host-1:s1"] });
  });

  it("repairs a damaged notification block field by field", () => {
    const settings = parseSettings(
      JSON.stringify({
        v: 1,
        sharingEnabled: false,
        sharingConfirmed: false,
        theme: "system",
        notifications: { keepConnected: "yes", approvalScope: "everyone", showOnLockScreen: true },
      }),
    );
    expect(settings.notifications).toEqual({
      keepConnected: defaultNotificationPreferences.keepConnected,
      approvalScope: defaultNotificationPreferences.approvalScope,
      showOnLockScreen: true,
    });
  });


  it("starts every fresh phone with sharing off and the confirmation unseen", async () => {
    const store = settingsStore(memoryDocuments());
    await expect(store.load()).resolves.toEqual(defaultSettings);
    expect(defaultSettings.sharingEnabled).toBe(false);
    expect(defaultSettings.sharingConfirmed).toBe(false);
  });

  it("says so, without content, when the slot cannot be read", async () => {
    const logged: string[] = [];
    const store = settingsStore(memoryDocuments({ [SETTINGS_SLOT]: "garbage" }), {
      log: (message) => logged.push(message),
    });

    await expect(store.load()).resolves.toEqual(defaultSettings);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("defaults");
    expect(logged[0]).not.toContain("garbage");
  });

  it("does not report a legitimately default document as unreadable", async () => {
    const logged: string[] = [];
    const documents = memoryDocuments();
    const store = settingsStore(documents, { log: (message) => logged.push(message) });
    await store.save(defaultSettings);

    await expect(store.load()).resolves.toEqual(defaultSettings);
    expect(logged).toEqual([]);
  });
});

describe("an account change", () => {
  it("drops the previous account's follows and sharing consent and keeps language and appearance", () => {
    const current = {
      ...defaultSettings,
      sharingEnabled: true,
      sharingConfirmed: true,
      theme: "dark" as const,
      language: "zh-CN" as const,
      followedSessions: ["host-1:session-1"],
    };
    expect(clearAccountScopedSettings(current)).toEqual({
      ...current,
      sharingEnabled: false,
      sharingConfirmed: false,
      followedSessions: [],
    });
  });
});
