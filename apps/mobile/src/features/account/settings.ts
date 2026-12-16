import { type AppLanguageSetting, isAppLanguageSetting } from "@pi-harbor/i18n";
import type { DocumentSlotPort } from "../../platform/documents";
import { followedList } from "../notifications/followed";
import {
  approvalScopeOf,
  defaultNotificationPreferences,
  type NotificationPreferences,
  parseNotificationPreferences,
} from "../notifications/preferences";

/*
 * The phone's own settings (android app design §3.4, §4.4, §7.2).
 *
 * Only what the phone must remember across restarts lives here: the sharing
 * switch, whether its one-time confirmation has been seen, the language and
 * theme overrides, A-12's notification switches and the sessions whose “关注”
 * bell is on (§6.1).
 * Transcripts, drafts and cursors are deliberately absent (§3.4: no message
 * content is written to disk).
 *
 * Parsing is total: a slot written by an older build, a hand-edited document, or a
 * field of the wrong type falls back to the default for that field instead of
 * failing the launch. The slot is sealed by the Keystore like the account
 * document, so corruption is the only realistic damage and defaults are the right
 * answer to it.
 */

/** The slot name this document lives in; separate from the account document. */
export const SETTINGS_SLOT = "settings";

export const SETTINGS_VERSION = 1;

/** A-13's appearance row: follow the system, or pin one mode (§7.2). */
export type ThemePreference = "system" | "light" | "dark";

const THEME_PREFERENCES: readonly string[] = ["system", "light", "dark"];

export type MobileSettings = {
  readonly v: typeof SETTINGS_VERSION;
  /** A-13: may this phone drive sessions on the computers that share them (§4.4). */
  readonly sharingEnabled: boolean;
  /** True once the one-time explanation has been accepted. */
  readonly sharingConfirmed: boolean;
  readonly theme: ThemePreference;
  /** §7.2: a pinned UI language, or `auto` to follow the system. */
  readonly language: AppLanguageSetting;
  /** A-12 (§6.1, §6.2, §6.5): background connection, approval scope, lock screen. */
  readonly notifications: NotificationPreferences;
  /** §6.1: the sessions whose bell is on, as `hostId:sessionId` keys. */
  readonly followedSessions: readonly string[];
};

/**
 * A fresh install shares nothing: the switch is offered, not pre-flipped, because
 * a phone that can drive a computer without its owner having agreed is exactly
 * what §4.4's confirmation exists to prevent. The join flow turns it on and shows
 * that confirmation in the same step.
 */
export const defaultSettings: MobileSettings = {
  v: SETTINGS_VERSION,
  sharingEnabled: false,
  sharingConfirmed: false,
  theme: "system",
  language: "auto",
  notifications: defaultNotificationPreferences,
  followedSessions: [],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function themeOf(value: unknown): ThemePreference {
  return typeof value === "string" && THEME_PREFERENCES.includes(value) ? (value as ThemePreference) : defaultSettings.theme;
}

function languageOf(value: unknown): AppLanguageSetting {
  return typeof value === "string" && isAppLanguageSetting(value) ? value : defaultSettings.language;
}

type Parsed = { readonly settings: MobileSettings; readonly usable: boolean };

/**
 * Read one stored document. Every field is validated on its own so a single bad
 * value cannot reset the others, and a document from another version is ignored
 * as a whole: guessing what version 2's fields mean is how a settings file
 * silently changes behavior.
 */
function parse(raw: string | null): Parsed {
  if (raw === null) return { settings: defaultSettings, usable: true };
  let document: unknown;
  try {
    document = JSON.parse(raw);
  } catch {
    return { settings: defaultSettings, usable: false };
  }
  if (!isRecord(document) || document.v !== SETTINGS_VERSION) {
    return { settings: defaultSettings, usable: false };
  }
  return {
    settings: {
      v: SETTINGS_VERSION,
      sharingEnabled:
        typeof document.sharingEnabled === "boolean" ? document.sharingEnabled : defaultSettings.sharingEnabled,
      sharingConfirmed:
        typeof document.sharingConfirmed === "boolean" ? document.sharingConfirmed : defaultSettings.sharingConfirmed,
      theme: themeOf(document.theme),
      language: languageOf(document.language),
      notifications: parseNotificationPreferences(document.notifications),
      // A document written before the bell existed follows nothing (§6.1).
      followedSessions: followedList(document.followedSessions),
    },
    usable: true,
  };
}

/** The settings a stored document holds; an unreadable one yields the defaults. */
export function parseSettings(raw: string | null): MobileSettings {
  return parse(raw).settings;
}

/**
 * What an account change drops (pairing design §3, D11): the followed sessions
 * and the sharing switch with its one-time consent belong to the account that
 * just left. Language, appearance and the notification presentation stay.
 */
export function clearAccountScopedSettings(current: MobileSettings): MobileSettings {
  return { ...current, sharingEnabled: false, sharingConfirmed: false, followedSessions: [] };
}

export type SettingsStore = {
  load(fallback?: MobileSettings): Promise<MobileSettings>;
  /** Persists and answers what was stored, so a caller renders the written value. */
  save(next: MobileSettings): Promise<MobileSettings>;
};

export type SettingsStoreOptions = {
  /** Diagnostics only: never called with the document's content. */
  readonly log?: (message: string) => void;
};

export function settingsStore(documents: DocumentSlotPort, options: SettingsStoreOptions = {}): SettingsStore {
  const log = options.log ?? ((): void => undefined);

  return {
    async load(fallback = defaultSettings) {
      const raw = await documents.get(SETTINGS_SLOT);
      if (raw === null) return fallback;
      const result = parse(raw);
      if (!result.usable) {
        // The slot held something this build cannot use: say so once, without the
        // content, and continue on defaults.
        log("the stored settings could not be read; continuing with defaults");
      }
      return result.settings;
    },

    async save(next) {
      const document: MobileSettings = {
        v: SETTINGS_VERSION,
        sharingEnabled: next.sharingEnabled,
        sharingConfirmed: next.sharingConfirmed,
        theme: themeOf(next.theme),
        language: languageOf(next.language),
        notifications: {
          keepConnected: next.notifications.keepConnected === true,
          approvalScope: approvalScopeOf(next.notifications.approvalScope),
          showOnLockScreen: next.notifications.showOnLockScreen === true,
        },
        followedSessions: followedList(next.followedSessions),
      };
      await documents.put(SETTINGS_SLOT, JSON.stringify(document));
      return document;
    },
  };
}
