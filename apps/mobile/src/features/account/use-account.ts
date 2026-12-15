import { accountErrorKey } from "@pi-harbor/i18n";
import { type AccountSnapshot, type DefaultAccountService, RELAY_CLIENT_ERROR_CODES } from "@pi-harbor/relay-client/account";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppState, Platform } from "react-native";

import { buildHasRelay, relayAddressLabel, relayBuildConfig } from "../../app/relay";
import { sealedAccountStore } from "../../platform/account-store";
import type { DocumentSlotPort } from "../../platform/documents";
import { nativeDocuments } from "../../platform/documents-native";
import { nativeKeystore } from "../../platform/keystore-native";
import { hermesWebSocketFactory } from "../../platform/websocket";
import { relayHostLinkFactory } from "../hosts/relay-link";
import { startAccountSession } from "./account-session";
import { type AccountGate, type AccountView, accountView, type StartupFailure } from "./account-view-model";
import { ControlCodes, type ControlCodeView } from "./control-codes";
import { withFollowed } from "../notifications/followed";
import type { NotificationPreferences } from "../notifications/preferences";
import { defaultSettings, type MobileSettings, settingsStore, type ThemePreference } from "./settings";

/*
 * The account controller of the phone (android app design §3.4, §4, §7.1).
 *
 * It owns exactly one `DefaultAccountService` for the life of the app: builds the
 * mobile ports around it, preserves the sealed account if startup fails, and
 * exposes a pure `AccountView` plus the actions the screens call. Control codes
 * and their refresh timers live only while the app is active.
 */

/** The label a fresh device identity gets; the user can rename it on Desktop (§4.1). */
function defaultDeviceLabel(): string {
  const model = (Platform.constants as { Model?: unknown } | undefined)?.Model;
  if (typeof model === "string" && model.trim().length > 0) return model.trim().slice(0, 64);
  return "Android phone";
}

export type SignInInput = { readonly email: string; readonly password: string };

export type AccountController = {
  readonly view: AccountView;
  readonly createHostLink: ReturnType<typeof relayHostLinkFactory>;
  readonly settings: MobileSettings;
  /** True while an action is in flight; the screens disable their buttons on it. */
  readonly busy: boolean;
  /** Copy key for the last failed action, cleared by the next one. */
  readonly failureKey: string | null;
  /** A one-shot explanation shown on the sign-in screen. */
  readonly noticeKey: string | null;
  readonly controlCode: ControlCodeView;
  signIn(input: SignInInput): Promise<void>;
  generateControlCode(): void;
  leaveSettings(): void;
  signOut(): Promise<void>;
  setSharing(enabled: boolean): Promise<void>;
  setTheme(theme: ThemePreference): Promise<void>;
  /** A-12 (§6.1, §6.2, §6.5): persists the notification switches in the settings slot. */
  setNotificationPreferences(preferences: NotificationPreferences): Promise<void>;
  /** §6.1: the conversation title bar's bell, persisted in the settings slot. */
  setFollowedSession(hostId: string, sessionId: string, followed: boolean): Promise<void>;
};

export type UseAccountOptions = {
  /** Overridden by tests and by a Metro-only session; defaults to the native slots. */
  readonly documents?: DocumentSlotPort;
};

function errorKeyOf(error: unknown): string {
  const record = error as { code?: unknown; errorCode?: unknown } | null;
  const code =
    typeof record?.code === "string"
      ? record.code
      : typeof record?.errorCode === "string"
        ? record.errorCode
        : null;
  if (code === RELAY_CLIENT_ERROR_CODES.timeout || code === RELAY_CLIENT_ERROR_CODES.unreachable) {
    return "settings.account.errors.unavailable";
  }
  return accountErrorKey(code);
}

export function useAccount(options: UseAccountOptions = {}): AccountController {
  const documents = options.documents ?? nativeDocuments;
  const [settings, setSettings] = useState<MobileSettings>(defaultSettings);
  const [snapshot, setSnapshot] = useState<AccountSnapshot | null>(null);
  const [controlCode, setControlCode] = useState<ControlCodeView>({ kind: "idle" });
  const codesRef = useRef<ControlCodes | null>(null);
  const [started, setStarted] = useState(false);
  const [owner, setOwner] = useState<{ documents: DocumentSlotPort; service: DefaultAccountService } | null>(null);
  const [failure, setFailure] = useState<StartupFailure | null>(null);
  const [busy, setBusy] = useState(false);
  const [failureKey, setFailureKey] = useState<string | null>(null);
  const [noticeKey, setNoticeKey] = useState<string | null>(null);
  const pending = useRef(false);

  const serviceRef = useRef<DefaultAccountService | null>(null);
  // The service reads the switch through this closure, so a changed setting is
  // visible to `presence.set` without rebuilding the client (§4.4).
  const sharingRef = useRef(false);
  // Settings writes are serialized and always rebased on the last saved
  // document: two quick changes (a bell tap and an A-12 switch) must not
  // overwrite each other with a copy captured before the other one landed.
  const savedSettings = useRef<MobileSettings>(defaultSettings);
  const writes = useRef<Promise<unknown>>(Promise.resolve());

  // Mount: load settings, build the service, subscribe, then start it once.
  useEffect(() => {
    let disposed = false;
    let unsubscribe: (() => void) | null = null;
    setStarted(false);
    setFailure(null);
    setSnapshot(null);
    setOwner(null);
    pending.current = false;
    setBusy(false);
    setFailureKey(null);
    setNoticeKey(null);

    async function boot(): Promise<void> {
      const store = settingsStore(documents);
      const loaded = await store.load();
      // Older settings can contain an enabled switch without explicit consent.
      const stored = loaded.sharingConfirmed ? loaded : { ...loaded, sharingEnabled: false };
      if (disposed) return;
      setSettings(stored);
      savedSettings.current = stored;
      sharingRef.current = stored.sharingEnabled;

      const startup = await startAccountSession({
        // A build without a relay has nothing to talk to; the gate says so (§1.4).
        relayOrigin: buildHasRelay ? relayBuildConfig.relayOrigin : null,
        keystore: nativeKeystore,
        store: sealedAccountStore(documents),
        deviceLabel: defaultDeviceLabel(),
        sharing: () => sharingRef.current,
        sockets: hermesWebSocketFactory(),
      });
      if (disposed) {
        if (startup.ok) await startup.service.dispose();
        return;
      }
      if (!startup.ok) {
        setFailure(startup.reason);
        return;
      }

      const service = startup.service;
      serviceRef.current = service;
      unsubscribe = service.onChange((next) => {
        if (disposed) return;
        setSnapshot(next);
        codesRef.current?.update(next);
      });

      try {
        await service.start();
      } catch (error) {
        if (disposed) return;
        // An incompatible identity or a transient startup failure is not
        // permission to erase the account or retry as a new device.
        unsubscribe();
        unsubscribe = null;
        serviceRef.current = null;
        setFailure("document_rejected");
        setFailureKey(errorKeyOf(error));
        await service.dispose();
        return;
      }
      if (disposed) return;
      const codes = new ControlCodes(service, setControlCode);
      codesRef.current = codes;
      codes.setActive(AppState.currentState === "active");
      const current = service.getSnapshot();
      setSnapshot(current);
      codes.update(current);
      setOwner({ documents, service });
      setStarted(true);
    }

    void boot();

    return () => {
      disposed = true;
      unsubscribe?.();
      codesRef.current?.update(null);
      codesRef.current = null;
      const service = serviceRef.current;
      serviceRef.current = null;
      // Disposing drops the link and the in-memory keys; the stored session stays.
      void service?.dispose();
    };
  }, [documents]);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (next) => {
      codesRef.current?.setActive(next === "active");
    });
    return () => subscription.remove();
  }, []);

  const persistSettings = useCallback(
    (update: (current: MobileSettings) => MobileSettings): Promise<void> => {
      const write = writes.current.then(async () => {
        const service = serviceRef.current;
        const saved = await settingsStore(documents).save(update(savedSettings.current));
        savedSettings.current = saved;
        if (service !== serviceRef.current) return;
        const changed = sharingRef.current !== saved.sharingEnabled;
        sharingRef.current = saved.sharingEnabled;
        setSettings(saved);
        if (changed) service?.refreshSharing();
      });
      // A failed write must not stop the next one.
      writes.current = write.catch(() => undefined);
      return write;
    },
    [documents],
  );

  const run = useCallback(
    async (action: () => Promise<void>): Promise<void> => {
      const service = serviceRef.current;
      if (service === null || pending.current) return;
      pending.current = true;
      setNoticeKey(null);
      setBusy(true);
      setFailureKey(null);
      try {
        await action();
      } catch (error) {
        if (service === serviceRef.current) setFailureKey(errorKeyOf(error));
      } finally {
        if (service === serviceRef.current) {
          pending.current = false;
          setBusy(false);
        }
      }
    },
    [],
  );

  const signIn = useCallback(
    async (input: SignInInput): Promise<void> => {
      await run(async () => {
        const service = serviceRef.current;
        if (service === null) return;
        await service.signIn({ email: input.email.trim(), password: input.password });
      });
    },
    [run],
  );

  const generateControlCode = useCallback(() => {
    void codesRef.current?.generate();
  }, []);

  const leaveSettings = useCallback(() => codesRef.current?.leaveSettings(), []);

  const signOut = useCallback(async (): Promise<void> => {
    await run(async () => {
      const service = serviceRef.current;
      if (service === null) return;
      codesRef.current?.update(null);
      try {
        await service.signOut();
        if (service === serviceRef.current) setNoticeKey("mobile.signedOut");
      } catch (error) {
        if (service === serviceRef.current) codesRef.current?.update(service.getSnapshot());
        throw error;
      }
    });
  }, [run]);

  const setSharing = useCallback(
    async (enabled: boolean): Promise<void> => {
      // The settings dialog confirms first-time enablement. Persist both flags together.
      await persistSettings((current) => ({
        ...current,
        sharingEnabled: enabled,
        sharingConfirmed: enabled || current.sharingConfirmed,
      }));
    },
    [persistSettings],
  );

  const setTheme = useCallback(
    async (theme: ThemePreference): Promise<void> => {
      await persistSettings((current) => ({ ...current, theme }));
    },
    [persistSettings],
  );

  const setNotificationPreferences = useCallback(
    async (notifications: NotificationPreferences): Promise<void> => {
      await persistSettings((current) => ({ ...current, notifications }));
    },
    [persistSettings],
  );

  const setFollowedSession = useCallback(
    async (hostId: string, sessionId: string, followed: boolean): Promise<void> => {
      await persistSettings((current) => ({
        ...current,
        followedSessions: withFollowed(current.followedSessions, hostId, sessionId, followed),
      }));
    },
    [persistSettings],
  );

  const view = useMemo(
    () =>
      accountView({
        started,
        failure,
        snapshot,
        relayAddress: relayAddressLabel(),
        sharing: { enabled: settings.sharingEnabled, confirmed: settings.sharingConfirmed },
      }),
    [failure, settings.sharingConfirmed, settings.sharingEnabled, snapshot, started],
  );

  const active = owner?.documents === documents && view.gate.kind === "ready" &&
    settings.sharingConfirmed && settings.sharingEnabled ? owner.service : null;
  const createHostLink = useMemo(() => relayHostLinkFactory(active), [active]);

  return {
    view,
    createHostLink,
    settings,
    busy,
    failureKey,
    noticeKey,
    controlCode,
    signIn,
    generateControlCode,
    leaveSettings,
    signOut,
    setSharing,
    setTheme,
    setNotificationPreferences,
    setFollowedSession,
  };
}

/** The gate a screen must render, for callers that only need the discriminant. */
export type { AccountGate };
