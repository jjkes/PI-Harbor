import { accountErrorKey, type AppLanguageSetting } from "@pi-harbor/i18n";
import { type AccountSnapshot, type DefaultAccountService, isRelayError, RELAY_CLIENT_ERROR_CODES, relayErrorDetail } from "@pi-harbor/relay-client/account";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppState, Platform } from "react-native";

import { buildHasRelay, relayBuildConfig } from "../../app/relay";
import { relayDocumentSlots, sealedAccountStore } from "../../platform/account-store";
import type { DocumentSlotPort } from "../../platform/documents";
import { nativeDocuments } from "../../platform/documents-native";
import { nativeKeystore } from "../../platform/keystore-native";
import { hermesWebSocketFactory } from "../../platform/websocket";
import { relayHostLinkFactory } from "../hosts/relay-link";
import { startAccountSession } from "./account-session";
import { type AccountGate, type AccountView, accountView, type StartupFailure } from "./account-view-model";
import { ControlCodes, type ControlCodeView } from "./control-codes";
import {
  type DirectedAction,
  DirectedPairing,
  type DirectedView,
  idleDirectedView,
} from "./directed-pairing";
import { withFollowed } from "../notifications/followed";
import type { NotificationPreferences } from "../notifications/preferences";
import {
  clearAccountScopedSettings,
  defaultSettings,
  type MobileSettings,
  settingsStore,
  type ThemePreference,
} from "./settings";

/*
 * The account controller of the phone (android app design §3.4, §4, §7.1;
 * pairing design 2026-12-15 §3, §5).
 *
 * It owns exactly one `DefaultAccountService` for the life of the app: builds the
 * mobile ports around it, preserves the sealed account if startup fails, and
 * exposes a pure `AccountView` plus the actions the screens call.
 *
 * Nothing here issues a code on its own. The manual six-digit fallback and the
 * directed request inbox are both explicit, foreground-only and dropped the
 * moment the identity changes; the local settings document is never touched by
 * a sign-out, an account change or a failed startup.
 */

/** The label a fresh device identity gets; the user can rename it on Desktop (§4.1). */
function defaultDeviceLabel(): string {
  const model = (Platform.constants as { Model?: unknown } | undefined)?.Model;
  if (typeof model === "string" && model.trim().length > 0) return model.trim().slice(0, 64);
  return "Android phone";
}

export type SignInInput = { readonly email: string; readonly password: string };

export type ResetPasswordInput = {
  readonly email: string;
  readonly resetCode: string;
  readonly newPassword: string;
};

/** What the relay advertises; `null` until it answered, so an unknown relay is not “supported”. */
export type AccountCapabilities = Awaited<ReturnType<DefaultAccountService["accountCapabilities"]>>;

export type AccountController = {
  readonly view: AccountView;
  readonly createHostLink: ReturnType<typeof relayHostLinkFactory>;
  readonly settings: MobileSettings;
  /** True while an action is in flight; the screens disable their buttons on it. */
  readonly busy: boolean;
  /** Copy key for the last failed action, cleared by the next one. */
  readonly failureKey: string | null;
  /** Diagnostic line for the last failure (code, HTTP status, message); never a secret. */
  readonly failureDetail: string | null;
  /** Available only after a transient failure while restoring the account. */
  readonly retryStartup?: () => void;
  /** A one-shot explanation shown on the sign-in screen. */
  readonly noticeKey: string | null;
  /** The email a verified password reset left behind, so sign-in starts filled (§4). */
  readonly signInEmail: string | null;
  readonly capabilities: AccountCapabilities | null;
  /**
   * False when the sealed settings slot cannot be used at all (§3, D01): local
   * preferences then change in memory only and the screens say “not saved”.
   * A single failed write keeps its own error and is not this flag.
   */
  readonly storageUsable: boolean;
  readonly controlCode: ControlCodeView;
  readonly directed: DirectedView;
  signIn(input: SignInInput): Promise<void>;
  generateControlCode(): void;
  leaveCodeSurface(): void;
  signOut(): Promise<void>;
  setSharing(enabled: boolean): Promise<void>;
  setTheme(theme: ThemePreference): Promise<void>;
  setLanguage(language: AppLanguageSetting): Promise<void>;
  /** A-12 (§6.1, §6.2, §6.5): persists the notification switches in the settings slot. */
  setNotificationPreferences(preferences: NotificationPreferences): Promise<void>;
  /** §6.1: the conversation title bar's bell, persisted in the settings slot. */
  setFollowedSession(hostId: string, sessionId: string, followed: boolean): Promise<void>;
  /** §5: re-read the request inbox; also what a pull-to-refresh does. */
  refreshDirected(): Promise<void>;
  /** §5: this phone asks one named computer for access. It is always the controller. */
  startDirectedPairing(peerDeviceId: string): Promise<void>;
  respondDirectedPairing(id: string, action: DirectedAction): Promise<void>;
  /** §5: re-read this phone's own control authorization; best effort only. */
  refreshTrust?(): Promise<void>;
  /** §4: a strict reset; it never signs this phone in by itself. */
  resetPassword(input: ResetPasswordInput): Promise<void>;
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
  const [directed, setDirected] = useState<DirectedView>(idleDirectedView);
  const [capabilities, setCapabilities] = useState<AccountCapabilities | null>(null);
  const [signInEmail, setSignInEmail] = useState<string | null>(null);
  const [storageUsable, setStorageUsable] = useState(true);
  const codesRef = useRef<ControlCodes | null>(null);
  const directedRef = useRef<DirectedPairing | null>(null);
  const [started, setStarted] = useState(false);
  const [bootAttempt, setBootAttempt] = useState(0);
  const [owner, setOwner] = useState<{ documents: DocumentSlotPort; service: DefaultAccountService } | null>(null);
  const [failure, setFailure] = useState<StartupFailure | null>(null);
  const [busy, setBusy] = useState(false);
  const [failureKey, setFailureKey] = useState<string | null>(null);
  const [failureDetail, setFailureDetail] = useState<string | null>(null);
  const [noticeKey, setNoticeKey] = useState<string | null>(null);
  const pending = useRef(false);

  const serviceRef = useRef<DefaultAccountService | null>(null);
  const capabilitiesAccount = useRef<string | null>(null);
  // `null` is a real answer (a signed-out phone still probes), so “probed”
  // needs its own mark and a failed probe is allowed to be retried.
  const capabilitiesProbed = useRef(false);
  // The last answer the probe produced, so an inbox built after the probe
  // answered still receives it (§5).
  const capabilitiesValue = useRef<AccountCapabilities | null>(null);
  const storageUsableRef = useRef(true);
  const activeDocuments = useRef(documents);
  // The account the local, account-scoped settings currently belong to. It is
  // kept across a sign-out, so the same account coming back keeps its
  // preferences and a different account drops them (§3/D11).
  const settingsAccount = useRef<string | null>(null);
  // The service reads the switch through this closure, so a changed setting is
  // visible to `presence.set` without rebuilding the client (§4.4).
  const sharingRef = useRef(false);
  // Settings writes are serialized and always rebased on the last saved
  // document: two quick changes (a bell tap and an A-12 switch) must not
  // overwrite each other with a copy captured before the other one landed.
  const savedSettings = useRef<MobileSettings>(defaultSettings);
  const writes = useRef<Promise<unknown>>(Promise.resolve());

  // Capabilities are advertised per relay and per account; a relay that does
  // not answer leaves them unknown, which the screens read as “not supported”.
  // A signed-out cold start probes as well (`null` is an account, not “not
  // asked”), and a failed probe stays retryable instead of pinning “unknown”.
  const loadCapabilities = useCallback(async (service: DefaultAccountService, accountId: string | null): Promise<void> => {
    if (capabilitiesProbed.current && accountId === capabilitiesAccount.current) return;
    capabilitiesProbed.current = true;
    capabilitiesAccount.current = accountId;
    try {
      const next = await service.accountCapabilities();
      if (service === serviceRef.current && accountId === capabilitiesAccount.current) {
        capabilitiesValue.current = next;
        setCapabilities(next);
      }
    } catch {
      if (service === serviceRef.current && accountId === capabilitiesAccount.current) {
        capabilitiesValue.current = null;
        setCapabilities(null);
        capabilitiesProbed.current = false;
      }
    }
  }, []);

  // Mount: load settings, build the service, subscribe, then start it once.
  useEffect(() => {
    let disposed = false;
    let unsubscribe: (() => void) | null = null;
    setStarted(false);
    setFailure(null);
    setSnapshot(null);
    setOwner(null);
    setCapabilities(null);
    capabilitiesValue.current = null;
    setDirected(idleDirectedView);
    capabilitiesAccount.current = null;
    capabilitiesProbed.current = false;
    storageUsableRef.current = true;
    setStorageUsable(true);
    pending.current = false;
    setBusy(false);
    setFailureKey(null);
    setFailureDetail(null);
    setNoticeKey(null);

    async function boot(slots = documents): Promise<void> {
      activeDocuments.current = slots;
      const store = settingsStore(slots);
      let stored = slots === documents ? defaultSettings : clearAccountScopedSettings(savedSettings.current);
      try {
        const loaded = await store.load(stored);
        // Older settings can contain an enabled switch without explicit consent.
        stored = loaded.sharingConfirmed ? loaded : { ...loaded, sharingEnabled: false };
      } catch {
        // §3/D01: the sealed slot cannot be opened at all. Local preferences stay
        // usable in memory with a visible “not saved” notice; there is no
        // plaintext fallback and no stored identity is erased.
        storageUsableRef.current = false;
        setStorageUsable(false);
      }
      if (disposed) return;
      setSettings(stored);
      savedSettings.current = stored;
      sharingRef.current = stored.sharingEnabled;

      const startup = await startAccountSession({
        // A build without a relay has nothing to talk to; the gate says so (§1.4).
        relayOrigin: buildHasRelay ? relayBuildConfig.relayOrigin : null,
        keystore: nativeKeystore,
        store: sealedAccountStore(slots),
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
        // Without a keystore nothing can be sealed, so the settings slot is
        // unusable as well (§3).
        if (startup.reason === "keystore_unavailable") {
          storageUsableRef.current = false;
          setStorageUsable(false);
        }
        return;
      }

      const service = startup.service;
      serviceRef.current = service;
      unsubscribe = service.onChange((next) => {
        if (disposed) return;
        setSnapshot(next);
        codesRef.current?.update(next);
        directedRef.current?.update(next);
        void loadCapabilities(service, next.accountId);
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
        await service.dispose();
        if (disposed) return;
        // Only the local, validated legacy document can select a separate slot.
        // A server error or failed read must never cause an identity switch.
        if (slots === documents && relayBuildConfig.relayOrigin && isRelayError(error) &&
          error.code === "RELAY_ORIGIN_MISMATCH" && error.httpStatus === undefined) {
          return boot(relayDocumentSlots(documents, relayBuildConfig.relayOrigin));
        }
        if (isRelayError(error) && (error.code === RELAY_CLIENT_ERROR_CODES.timeout ||
          error.code === RELAY_CLIENT_ERROR_CODES.unreachable)) {
          setFailure("network_unavailable");
          setFailureDetail(relayErrorDetail(error));
          return;
        }
        setFailure("document_rejected");
        setFailureKey(errorKeyOf(error));
        setFailureDetail(relayErrorDetail(error));
        return;
      }
      if (disposed) return;
      const codes = new ControlCodes(service, setControlCode);
      const inbox = new DirectedPairing(service, setDirected, {
        // §5: a polled grant is a hint; the phone re-reads its own trust on it.
        // The promise is handed to the inbox, which owns the bounded retry, so
        // a transient failure is no longer swallowed here.
        refreshTrust: () => service.refreshControlAuthorization(),
      });
      codesRef.current = codes;
      directedRef.current = inbox;
      // §5: the probe can answer before this inbox exists, and the effect
      // below cannot reach a ref it never saw. A new inbox always starts with
      // the capability the relay last reported, so a signed-in cold start
      // keeps polling and an idle phone still finds a new invitation.
      inbox.setSupported(capabilitiesValue.current?.directedPairing === true);
      codes.setActive(AppState.currentState === "active");
      inbox.setActive(AppState.currentState === "active");
      const current = service.getSnapshot();
      setSnapshot(current);
      codes.update(current);
      inbox.update(current);
      void loadCapabilities(service, current.accountId);
      setOwner({ documents, service });
      setStarted(true);
    }

    void boot();

    return () => {
      disposed = true;
      unsubscribe?.();
      codesRef.current?.update(null);
      codesRef.current = null;
      directedRef.current?.dispose();
      directedRef.current = null;
      const service = serviceRef.current;
      serviceRef.current = null;
      // Disposing drops the link and the in-memory keys; the stored session stays.
      void service?.dispose();
    };
  }, [documents, loadCapabilities, bootAttempt]);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (next) => {
      codesRef.current?.setActive(next === "active");
      directedRef.current?.setActive(next === "active");
    });
    return () => subscription.remove();
  }, []);

  // §5: an unknown or unsupported relay is never polled on a timer; the
  // explicit refresh from the screen still answers.
  useEffect(() => {
    directedRef.current?.setSupported(capabilities?.directedPairing === true);
  }, [capabilities]);

  const persistSettings = useCallback(
    (update: (current: MobileSettings) => MobileSettings): Promise<void> => {
      const write = writes.current.then(async () => {
        const service = serviceRef.current;
        const next = update(savedSettings.current);
        const changed = sharingRef.current !== next.sharingEnabled;
        if (!storageUsableRef.current) {
          // §3/D01: secure storage is unavailable, so the change applies in
          // memory only and the screens say “not saved”. Never a plaintext write.
          savedSettings.current = next;
          sharingRef.current = next.sharingEnabled;
          setSettings(next);
          if (changed && service === serviceRef.current) service?.refreshSharing();
          return;
        }
        const saved = await settingsStore(activeDocuments.current).save(next);
        savedSettings.current = saved;
        if (service !== serviceRef.current) return;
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

  // §3/D11: an account change drops the previous account's followed sessions
  // and sharing consent, so nothing of the old identity survives a sign-out or
  // a switch. Language, appearance and notification presentation stay.
  const accountId = snapshot?.accountId ?? null;
  useEffect(() => {
    const owner = settingsAccount.current;
    // Signing out keeps the owner: the preferences stay on disk for the
    // account they belong to, and signing back into that account is a
    // restore, not a switch.
    if (accountId === null || accountId === owner) return;
    settingsAccount.current = accountId;
    // The first account this process sees owns what startup loaded; only a
    // different account drops the previous one's consent and followed sessions.
    if (owner === null) return;
    void persistSettings(clearAccountScopedSettings);
  }, [accountId, persistSettings]);

  const run = useCallback(
    async (action: () => Promise<void>, rethrow = false): Promise<void> => {
      const service = serviceRef.current;
      if (service === null || pending.current) return;
      pending.current = true;
      setNoticeKey(null);
      setBusy(true);
      setFailureKey(null);
      setFailureDetail(null);
      try {
        await action();
      } catch (error) {
        if (service === serviceRef.current) {
          setFailureKey(errorKeyOf(error));
          setFailureDetail(relayErrorDetail(error));
        }
        // §4: the recovery sheet has to tell a verified reset from a failed
        // one, so that caller gets the error back; the notice stays recorded.
        if (rethrow) throw error;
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

  const leaveCodeSurface = useCallback(() => codesRef.current?.leaveSurface(), []);

  const signOut = useCallback(async (): Promise<void> => {
    await run(async () => {
      const service = serviceRef.current;
      if (service === null) return;
      // §3/§6: the previous identity's rows, codes and requests go at once; the
      // sealed settings document (theme, language, notification switches) stays.
      codesRef.current?.update(null);
      directedRef.current?.update(null);
      try {
        await service.signOut();
        if (service === serviceRef.current) setNoticeKey("mobile.signedOut");
      } catch (error) {
        if (service === serviceRef.current) {
          codesRef.current?.update(service.getSnapshot());
          directedRef.current?.update(service.getSnapshot());
        }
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

  const setLanguage = useCallback(
    async (language: AppLanguageSetting): Promise<void> => {
      await persistSettings((current) => ({ ...current, language }));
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

  const refreshDirected = useCallback(async (): Promise<void> => {
    await directedRef.current?.refresh({ explicit: true });
  }, []);

  /** §5: a grant is a hint; re-read this phone's own authorization before a reconnect. */
  const refreshTrust = useCallback(async (): Promise<void> => {
    try {
      await serviceRef.current?.refreshControlAuthorization();
    } catch {
      // Best effort: the real connection state stays visible either way.
    }
  }, []);

  const startDirectedPairing = useCallback(async (peerDeviceId: string): Promise<void> => {
    await directedRef.current?.start(peerDeviceId);
  }, []);

  const respondDirectedPairing = useCallback(async (id: string, action: DirectedAction): Promise<void> => {
    await directedRef.current?.respond(id, action);
  }, []);

  const resetPassword = useCallback(
    async (input: ResetPasswordInput): Promise<void> => {
      await run(async () => {
        const service = serviceRef.current;
        if (service === null) return;
        await service.resetPassword({
          email: input.email.trim(),
          resetCode: input.resetCode.trim(),
          newPassword: input.newPassword,
        });
        if (service !== serviceRef.current) return;
        // §4: a verified reset returns to sign-in with the email filled; it
        // never claims that this phone is signed in or trusted.
        setSignInEmail(input.email.trim());
        setNoticeKey("mobile.recovery.done");
      }, true);
    },
    [run],
  );

  const view = useMemo(
    () =>
      accountView({
        started,
        failure,
        snapshot,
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
    failureDetail,
    ...(failure === "network_unavailable" ? { retryStartup: () => setBootAttempt(bootAttempt + 1) } : {}),
    noticeKey,
    signInEmail,
    capabilities,
    storageUsable,
    controlCode,
    directed,
    signIn,
    generateControlCode,
    leaveCodeSurface,
    signOut,
    setSharing,
    setTheme,
    setLanguage,
    setNotificationPreferences,
    setFollowedSession,
    refreshDirected,
    startDirectedPairing,
    respondDirectedPairing,
    refreshTrust,
    resetPassword,
  };
}

/** The gate a screen must render, for callers that only need the discriminant. */
export type { AccountGate };
