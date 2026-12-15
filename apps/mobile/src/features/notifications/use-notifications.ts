import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppState } from "react-native";

import type { Translate } from "../../app/i18n";
import type { DocumentSlotPort } from "../../platform/documents";
import { nativeDocuments } from "../../platform/documents-native";
import {
  type NotificationPermission,
  NO_NOTIFICATION_PERMISSION,
  type NotificationPort,
} from "../../platform/notifications";
import { nativeNotifications } from "../../platform/notifications-native";
import type { AccountController } from "../account/use-account";
import type { Subscription } from "../hosts/host-link";
import type { ReaderLink } from "../hosts/relay-link";
import type { HostsController } from "../hosts/use-hosts";
import { visibleBanners } from "./banners";
import { type ActiveNotification, NotificationCenter, type HostNotificationView } from "./center";
import { NotificationLedger } from "./dedupe";
import { portDelivery, resolveCopy } from "./delivery";
import { backgroundSubscriptionKinds } from "./events";
import { isFollowed } from "./followed";
import { type ForegroundContext, type Viewing, hostSupportsBackgroundNotifications } from "./model";
import type { ApprovalNotificationScope, NotificationPreferences } from "./preferences";
import {
  SERVICE_PAUSE_ACTION_KEY,
  type ServiceState,
  serviceNotificationCopy,
  serviceStartConditions,
} from "./service";
import { type NotificationsView, notificationsViewModel } from "./view-model";

/*
 * The A-12 controller and the phone's owner of background notifications
 * (android app design §6, §7.1 A-12).
 *
 * It glues the pure model to the app: the stored switches come from the
 * account controller, the Hosts and their negotiated capabilities from the
 * host registry, the event envelopes from each connected link, and the
 * permission/service state from the native port. It decides no notification
 * policy itself — that lives in `model.ts` and `service.ts`.
 */

/** The sealed document slot the dedupe ledger lives in (§6.4). */
export const NOTIFIED_SLOT = "notified";

/**
 * §6.3: one `scope: "host"` subscription per connectable Host asking only for
 * the notification kinds. Durable host-stream sequences are acknowledged; the
 * filtered session kinds arrive live and carry no host cursor. Only a Host
 * that declared `eventKindFilter` is asked (`hostSupportsBackgroundNotifications`).
 */
function openBackgroundStream(link: ReaderLink): () => void {
  let disposed = false;
  let opened: Subscription | null = null;
  let acked = 0;
  const fail = (error: unknown) => console.warn("Background notification subscription failed", error);
  const detach = link.onEvent((envelope) => {
    if (envelope.scope !== "host" || typeof envelope.sequence !== "number" || envelope.sequence <= acked) return;
    acked = envelope.sequence;
    if (opened !== null) void opened.ack(acked).catch(fail);
  });
  const subscribe = link.subscribeHost;
  if (subscribe !== undefined) {
    void subscribe.call(link, backgroundSubscriptionKinds()).then((subscription) => {
      if (disposed) {
        void subscription.unsubscribe().catch(fail);
        return;
      }
      opened = subscription;
    }, fail);
  }
  return () => {
    disposed = true;
    detach();
    if (opened !== null) void opened.unsubscribe().catch(fail);
  };
}

export type NotificationsController = {
  readonly view: NotificationsView;
  readonly available: boolean;
  readonly busy: boolean;
  readonly failureKey: string | null;
  /** The in-app banners to draw now (§6.1): foreground only, never the watched session. */
  readonly banners: readonly ActiveNotification[];
  /** The conversation on screen, if any (§6.1 “正在看”). */
  readonly viewing: Viewing | null;
  /** §6.1: whether this phone's bell is on for one session. */
  followed(hostId: string, sessionId: string): boolean;
  /** Turns that bell on or off; the settings slot keeps it across restarts. */
  setFollowed(hostId: string, sessionId: string, followed: boolean): Promise<void>;
  /** The user closed one banner (§6.1). */
  dismiss(id: string): void;
  /** The session the conversation screen is showing, if any (§6.1 “正在看”). */
  setViewing(viewing: Viewing | null): void;
  setKeepConnected(enabled: boolean): Promise<void>;
  setApprovalScope(scope: ApprovalNotificationScope): Promise<void>;
  setShowOnLockScreen(enabled: boolean): Promise<void>;
  /** Asks for POST_NOTIFICATIONS and falls back to the system settings screen. */
  fixNotifications(): Promise<void>;
  openSystemSettings(): Promise<void>;
  /** Re-reads the permission state after returning from system settings. */
  refresh(): Promise<void>;
};

export type UseNotificationsOptions = {
  readonly port?: NotificationPort;
  readonly documents?: DocumentSlotPort;
  readonly now?: () => number;
};

export function useNotifications(
  account: AccountController,
  hosts: HostsController,
  t: Translate,
  options: UseNotificationsOptions = {},
): NotificationsController {
  const port = options.port ?? nativeNotifications;
  const documents = options.documents ?? nativeDocuments;
  const now = options.now;

  const [permission, setPermission] = useState<NotificationPermission>(NO_NOTIFICATION_PERMISSION);
  const [busy, setBusy] = useState(false);
  const [failureKey, setFailureKey] = useState<string | null>(null);
  const [, bump] = useState(0);
  const [active, setActive] = useState<readonly ActiveNotification[]>([]);
  const [viewing, setViewingState] = useState<Viewing | null>(null);
  const [app, setApp] = useState<"foreground" | "background">("foreground");

  const preferences = account.settings.notifications;
  const preferencesRef = useRef(preferences);
  preferencesRef.current = preferences;
  const followedRef = useRef(account.settings.followedSessions);
  followedRef.current = account.settings.followedSessions;
  const foregroundRef = useRef<ForegroundContext>({ app: "foreground", viewing: null });
  const everConnectedRef = useRef(false);
  const centerRef = useRef<NotificationCenter | null>(null);
  const tRef = useRef(t);
  tRef.current = t;

  // One center owns the dedupe ledger and the active notifications. It is
  // rebuilt only when the ledger is read back from its slot after launch.
  useEffect(() => {
    let disposed = false;
    // The center owns the active notifications; the app draws them as banners,
    // so every change re-reads the list instead of polling it (§6.1).
    const sync = () => setActive(centerRef.current?.banners() ?? []);
    const create = (ledger: NotificationLedger | undefined): NotificationCenter =>
      new NotificationCenter({
        delivery: portDelivery(port, (path, vars) => tRef.current(path, vars)),
        preferences: () => preferencesRef.current,
        foreground: () => foregroundRef.current,
        // §6.1: the bell is stored on this phone, so the center asks for it.
        followed: (hostId, sessionId) => isFollowed(followedRef.current, hostId, sessionId),
        ...(now === undefined ? {} : { now }),
        ...(ledger === undefined ? {} : { ledger }),
        onLedgerChange: (serialized) => {
          void documents.put(NOTIFIED_SLOT, serialized).catch(() => undefined);
        },
        onChange: sync,
      });
    centerRef.current = create(undefined);
    void documents
      .get(NOTIFIED_SLOT)
      .then((raw) => {
        if (disposed || raw === null) return;
        centerRef.current = create(NotificationLedger.parse(raw));
        bump((count) => count + 1);
        sync();
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      centerRef.current = null;
    };
  }, [documents, now, port]);

  // §3.4: a sign-out or another identity must not leave the previous
  // account's notifications on screen or in the center.
  const identity = account.view.gate.kind === "ready" ? account.view.ownDeviceId : null;
  useEffect(() => {
    centerRef.current?.clear();
    setActive([]);
  }, [identity]);

  const refresh = useCallback(async () => {
    setPermission(await port.permission());
  }, [port]);

  useEffect(() => {
    void refresh();
    const subscription = AppState.addEventListener("change", (state) => {
      const next = state === "active" ? "foreground" : "background";
      foregroundRef.current = { app: next, viewing: foregroundRef.current.viewing };
      setApp(next);
      if (state === "active") void refresh();
    });
    return () => subscription.remove();
  }, [refresh]);

  const ready = account.view.gate.kind === "ready";
  const connectedHosts = hosts.hosts.filter((host) => host.state === "connected").length;
  if (connectedHosts > 0) everConnectedRef.current = true;

  const conditions = useMemo(
    () => ({
      signedIn: account.view.gate.kind !== "signIn" && account.view.gate.kind !== "starting",
      trusted: ready,
      keepConnected: preferences.keepConnected,
      notificationsAllowed: permission.notificationsAllowed,
    }),
    [account.view.gate.kind, permission.notificationsAllowed, preferences.keepConnected, ready],
  );
  const start = serviceStartConditions(conditions);
  const service: ServiceState = !port.available || !start.shouldRun
    ? "off"
    : connectedHosts > 0
      ? "connected"
      : everConnectedRef.current
        ? "reconnecting"
        : "starting";
  if (service === "off") everConnectedRef.current = false;

  // Start or stop the remoteMessaging service whenever the derived state flips.
  const requestedService = useRef<ServiceState>("off");
  useEffect(() => {
    if (requestedService.current === service) return;
    const previous = requestedService.current;
    requestedService.current = service;
    if (service === "off") {
      if (previous !== "off" || permission.serviceRunning) void port.stopService();
      return;
    }
    const copy = serviceNotificationCopy(service, connectedHosts);
    void port.startService({
      ...resolveCopy(tRef.current, copy),
      pauseLabel: tRef.current(SERVICE_PAUSE_ACTION_KEY),
    });
  }, [connectedHosts, permission.serviceRunning, port, service]);

  // Feed each connected Host link's envelopes into the center. The fingerprint
  // keeps a re-render from detaching and re-attaching the listeners.
  const hostFingerprint = hosts.hosts
    .map((host) => `${host.target.deviceId}:${host.target.hostId}:${host.state}`)
    .join("|");
  const hostsRef = useRef(hosts);
  hostsRef.current = hosts;
  const accountRef = useRef(account);
  accountRef.current = account;
  useEffect(() => {
    const attached: Array<() => void> = [];
    const current = hostsRef.current;
    for (const host of current.hosts) {
      if (host.state !== "connected") continue;
      const link = current.link(host.target.deviceId);
      if (link === null) continue;
      const view = (): HostNotificationView => ({
        hostId: host.target.hostId,
        hostLabel: host.target.label,
        isApprover: link.roles.includes("approver"),
        supportsBackgroundNotifications: hostSupportsBackgroundNotifications(link.capabilities),
        localDeviceId: accountRef.current.view.ownDeviceId,
        sessionTitle: (sessionId) => host.sessions.find((session) => session.id === sessionId)?.title,
      });
      attached.push(
        link.onEvent((envelope) => {
          centerRef.current?.apply(view(), envelope);
        }),
      );
      // §6.3: a Host that did not declare `eventKindFilter` gets no background
      // subscription at all; A-12 marks it as unsupported.
      if (link.subscribeHost !== undefined && hostSupportsBackgroundNotifications(link.capabilities)) {
        attached.push(openBackgroundStream(link));
      }
    }
    return () => {
      for (const detach of attached) detach();
    };
  }, [hostFingerprint]);

  const setViewing = useCallback((next: Viewing | null) => {
    foregroundRef.current = { ...foregroundRef.current, viewing: next };
    setViewingState(next);
    if (next !== null) centerRef.current?.opened(next.hostId, next.sessionId);
  }, []);

  const dismiss = useCallback((id: string) => {
    centerRef.current?.dismiss(id);
  }, []);

  const followed = useCallback(
    (hostId: string, sessionId: string) => isFollowed(followedRef.current, hostId, sessionId),
    [],
  );

  const setFollowed = useCallback(
    async (hostId: string, sessionId: string, next: boolean) => {
      setFailureKey(null);
      try {
        await account.setFollowedSession(hostId, sessionId, next);
      } catch {
        // Native storage errors can carry details; keep the last saved value.
        setFailureKey("settings.account.errors.generic");
      }
    },
    [account],
  );

  const save = useCallback(
    async (next: NotificationPreferences) => {
      setBusy(true);
      setFailureKey(null);
      try {
        await account.setNotificationPreferences(next);
      } catch {
        // Native storage errors can carry details; keep the last saved value.
        setFailureKey("settings.account.errors.generic");
      } finally {
        setBusy(false);
      }
    },
    [account],
  );

  const setKeepConnected = useCallback(
    (enabled: boolean) => save({ ...preferences, keepConnected: enabled }),
    [preferences, save],
  );
  const setApprovalScope = useCallback(
    (scope: ApprovalNotificationScope) => save({ ...preferences, approvalScope: scope }),
    [preferences, save],
  );
  const setShowOnLockScreen = useCallback(
    (enabled: boolean) => save({ ...preferences, showOnLockScreen: enabled }),
    [preferences, save],
  );

  const openSystemSettings = useCallback(async () => {
    await port.openSystemSettings();
  }, [port]);

  const fixNotifications = useCallback(async () => {
    if (await port.requestPermission()) {
      await refresh();
      return;
    }
    await port.openSystemSettings();
    await refresh();
  }, [port, refresh]);

  const hostSupport = hosts.hosts.map((host) => {
    const capabilities = hosts.link(host.target.deviceId)?.capabilities ?? null;
    return {
      deviceId: host.target.deviceId,
      hostId: host.target.hostId,
      label: host.target.label,
      online: host.target.online,
      // An unanswered handshake is not "unsupported": only a Host that answered
      // without `eventKindFilter` is marked (§6.3).
      supportsBackgroundNotifications:
        capabilities === null ? true : hostSupportsBackgroundNotifications(capabilities),
    };
  });

  const view = useMemo(
    () =>
      notificationsViewModel({
        signedIn: conditions.signedIn,
        trusted: conditions.trusted,
        preferences,
        permission,
        service,
        hosts: hostSupport,
      }),
    // hostSupport derives from the render's hosts and links; hostFingerprint tracks them.
    [account.view.ownDeviceId, conditions.signedIn, conditions.trusted, hostFingerprint, permission, preferences, service],
  );

  // §6.1: banners exist only in the foreground and never for the conversation
  // on screen; the pure model also caps how many are drawn at once.
  const banners = useMemo(() => visibleBanners({ banners: active, app, viewing }), [active, app, viewing]);

  return {
    view,
    available: port.available,
    busy,
    failureKey,
    banners,
    viewing,
    followed,
    setFollowed,
    dismiss,
    setViewing,
    setKeepConnected,
    setApprovalScope,
    setShowOnLockScreen,
    fixNotifications,
    openSystemSettings,
    refresh,
  };
}
