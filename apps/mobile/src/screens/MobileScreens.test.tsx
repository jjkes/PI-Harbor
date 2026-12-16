import { act, type ReactElement } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTranslator } from "../app/i18n";
import { NotificationBanners } from "../app/NotificationBanners";
import { themeFor } from "../app/theme";
import type { AccountGate } from "../features/account/account-view-model";
import { defaultSettings } from "../features/account/settings";
import { type AccountController, useAccount } from "../features/account/use-account";
import { DefaultAccountService, RelayError, RELAY_CLIENT_ERROR_CODES } from "@pi-harbor/relay-client/account";
import { memoryDocuments } from "../platform/documents";
import { homeModel } from "../features/hosts/home-model";
import type { HostSessions } from "../features/hosts/connections";
import type { ActiveNotification } from "../features/notifications/center";
import { defaultNotificationPreferences, type NotificationPreferences } from "../features/notifications/preferences";
import type { NotificationsController } from "../features/notifications/use-notifications";
import { notificationsViewModel } from "../features/notifications/view-model";
import { SessionsRequirement, SignInSheet } from "./AccountSheets";
import { ConversationScreen } from "./ConversationScreen";
import { HomeScreen } from "./HomeScreen";
import { HostSessionsScreen } from "./HostSessionsScreen";
import { NotificationsScreen } from "./NotificationsScreen";
import { SettingsScreen } from "./SettingsScreen";
import { DevicesScreen } from "./DevicesScreen";

const native = vi.hoisted(() => ({ alert: vi.fn() }));
vi.mock("../app/relay", () => ({
  buildHasRelay: true, relayBuildConfig: { relayOrigin: "https://relay.example.com" },
}));
vi.mock("../platform/keystore-native", () => ({ nativeKeystore: { available: async () => true } }));
vi.mock("react-native", () => ({
  View: "View", Text: "Text", Switch: "Switch", Pressable: "Pressable", TextInput: "TextInput",
  ScrollView: "ScrollView", FlatList: "FlatList", ActivityIndicator: "ActivityIndicator", Modal: "Modal", Image: "Image",
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1, absoluteFill: {} },
  Alert: { alert: native.alert }, Keyboard: { dismiss: vi.fn() }, KeyboardAvoidingView: "KeyboardAvoidingView", NativeModules: {},
  Platform: {}, AppState: { currentState: "active", addEventListener: () => ({ remove: vi.fn() }) },
  PanResponder: { create: () => ({ panHandlers: {} }) },
  Linking: { openURL: vi.fn(async () => {}) },
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("react-native-svg", () => ({
  Svg: "Svg", Path: "Path", Circle: "Circle", Rect: "Rect", Line: "Line", Polyline: "Polyline", Polygon: "Polygon",
}));
vi.mock("@react-navigation/native", () => ({ useFocusEffect: () => {} }));

const t = createTranslator("zh-CN");
const base = { theme: themeFor("light"), t };
const settingsBase = { ...base, onOpenDevices: vi.fn(), onOpenNotifications: vi.fn() };
let screen: ReactTestRenderer;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  native.alert.mockClear();
});
afterEach(async () => {
  await act(() => screen?.unmount());
  vi.unstubAllGlobals();
});
async function show(element: ReactElement) {
  await act(() => { screen = create(element); });
}
function content() {
  return screen.root.findAll(node => String(node.type) === "Text")
    .map(node => node.children.join("")).join(" ");
}
function control(label: string) {
  return screen.root.findAll(node => typeof node.type === "string" && node.props.accessibilityLabel === label).at(-1);
}
async function press(label: string) {
  const button = control(label);
  expect(button, label).toBeDefined();
  expect(button?.props.disabled).not.toBe(true);
  await act(async () => { await button?.props.onPress(); });
}
async function type(label: string, value: string) {
  await act(() => control(label)?.props.onChangeText(value));
}
function controller(gate: AccountGate): AccountController {
  return {
    view: {
      gate, email: gate.kind === "signIn" ? null : "phone@example.com",
      sharing: { enabled: false, available: gate.kind === "ready", needsConfirmation: true },
      signedIn: gate.kind !== "signIn" && gate.kind !== "starting",
      accountState: null, ownFingerprint: null, ownDeviceId: null, deviceLabel: null, devices: [], hosts: [],
    },
    busy: false, failureKey: null, failureDetail: null, noticeKey: null, signInEmail: null, storageUsable: true,
    capabilities: { directedPairing: true, passwordReset: true },
    settings: defaultSettings,
    controlCode: { kind: "idle" }, leaveCodeSurface: vi.fn(), generateControlCode: vi.fn(),
    directed: { requests: [], code: null, busy: false, failureKey: null, stale: false, loaded: true, granted: null },
    signIn: vi.fn(), signOut: vi.fn(), setSharing: vi.fn(), setTheme: vi.fn(), setLanguage: vi.fn(),
    setNotificationPreferences: vi.fn(),
    setFollowedSession: vi.fn(async () => {}), createHostLink: () => null,
    refreshDirected: vi.fn(async () => {}), startDirectedPairing: vi.fn(async () => {}),
    respondDirectedPairing: vi.fn(async () => {}), resetPassword: vi.fn(async () => {}),
  };
}

it("retries a failed account restore from Sessions without showing the endpoint or erasing the account", async () => {
  const documents = memoryDocuments();
  const clear = vi.spyOn(documents, "delete");
  const start = vi.spyOn(DefaultAccountService.prototype, "start").mockRejectedValueOnce(new RelayError({
    code: RELAY_CLIENT_ERROR_CODES.timeout, message: "timeout at https://relay.example.com",
  }));
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 404 })));
  function Sessions() {
    const account = useAccount({ documents });
    return <SessionsRequirement {...base} account={account} onOpenSignIn={vi.fn()} onOpenDevices={vi.fn()} />;
  }
  try {
    await show(<Sessions />);
    expect(content()).toContain(t("settings.account.errors.unavailable"));
    expect(content()).not.toContain("relay.example.com");
    expect(content()).not.toContain(t("mobile.account.signedOutAgain"));
    await press(t("mobile.hosts.retry"));
    expect(control(t("mobile.account.signInAction"))).toBeDefined();
    expect(content()).not.toContain(t("settings.account.errors.unavailable"));
    expect(clear).not.toHaveBeenCalled();
  } finally {
    start.mockRestore();
  }
});

it("keeps the relay off sign-in, catches typos, hides the password and clears stale errors on edit", async () => {
  const account = controller({ kind: "signIn" });
  const form = (failureKey: string | null, failureDetail: string | null = null) => (
    <SignInSheet {...base} visible account={{ ...account, failureKey, failureDetail }} onClose={vi.fn()} onRecover={vi.fn()} />
  );
  await show(form(null));
  expect(content()).not.toContain("Example relay");
  expect(content()).not.toContain(t("mobile.settings.relayAddress"));
  const email = t("mobile.account.email");
  const password = t("mobile.account.password");
  await type(email, "incomplete");
  await type(password, " keep spaces ");
  await press(t("mobile.account.signInAction"));
  expect(account.signIn).not.toHaveBeenCalled();
  expect(content()).toContain(t("settings.account.signIn.errorEmailFormat"));
  expect(control(password)?.props.secureTextEntry).toBe(true);
  await press(t("settings.account.showPassword"));
  expect(control(password)?.props.secureTextEntry).toBe(false);
  await type(email, " phone@example.com ");
  await press(t("mobile.account.signInAction"));
  expect(account.signIn).toHaveBeenCalledWith({ email: "phone@example.com", password: " keep spaces " });
  expect(control(password)?.props.secureTextEntry).toBe(true);
  const error = "settings.account.errors.auth";
  const detail = "RELAY_AUTH_REQUIRED · HTTP 401 · credentials are incorrect";
  await act(() => screen.update(form(error, detail)));
  expect(content()).toContain(t(error));
  expect(content()).toContain(detail);
  await type(password, "new password");
  expect(content()).not.toContain(t(error));
  expect(content()).not.toContain(detail);
});

it.each(["ready", "waitingForDesktop"] as const)("confirms sign-out for the current account from %s", async kind => {
  const account = controller({ kind });
  const signOut = t("mobile.account.signOut");
  await show(kind === "ready" ? <SettingsScreen {...settingsBase} account={account} /> : (
    <DevicesScreen {...base} account={{ ...account, controlCode: {
      kind: "showing", code: "012345", expiresAt: "2099-01-01T00:00:00Z",
    } }} onOpenSignIn={vi.fn()} onOpenRecovery={vi.fn()} />
  ));
  if (kind === "waitingForDesktop") expect(content()).toContain("012345");
  await press(signOut);
  expect(account.signOut).not.toHaveBeenCalled();
  expect(content()).toContain(t("settings.account.signOutTitle"));
  expect(content()).toContain("phone@example.com");
  await press(t("common.cancel"));
  expect(content()).not.toContain(t("settings.account.signOutTitle"));
  await press(signOut);
  await act(() => screen.root.findByProps({ transparent: true }).props.onRequestClose());
  expect(account.signOut).not.toHaveBeenCalled();
  await press(signOut);
  await press(signOut);
  expect(account.signOut).toHaveBeenCalledTimes(1);
});

it("does not treat an offline host as an empty one and exposes retry and back", async () => {
  const onRetry = vi.fn();
  const onBack = vi.fn();
  await show(<HostSessionsScreen {...base} host={{
    target: { deviceId: "pc", hostId: "host", online: false, label: "Desk" },
    state: "offline", sessions: [], failureKey: null,
  }} onOpenSession={vi.fn()} onRetry={onRetry} onBack={onBack} />);
  expect(content()).toContain(t("mobile.hosts.offline"));
  expect(content()).not.toContain(t("mobile.sessions.empty"));
  await press(t("mobile.hosts.retry"));
  await press(t("mobile.sessions.back"));
  expect(onRetry).toHaveBeenCalledOnce();
  expect(onBack).toHaveBeenCalledOnce();
});

it("keeps requests first and opens the right host and session from each listing", async () => {
  const updatedAt = "2026-10-01T12:30:00Z";
  const host: HostSessions = {
    target: { deviceId: "pc", hostId: "host", online: true, label: "Desk" }, state: "connected", failureKey: null,
    sessions: [
      {
        id: "running", title: "Test running", mode: "plan", permissionMode: "ask", status: "running",
        planningState: "inactive", queuedTurnIds: [], revision: 1, createdAt: updatedAt, updatedAt,
        projectId: "p1", workspaceLabel: "Project One",
      },
      {
        id: "waiting_permission", title: "Test waiting_permission", mode: "plan", permissionMode: "ask",
        status: "waiting_permission", planningState: "inactive", queuedTurnIds: [], revision: 1,
        createdAt: updatedAt, updatedAt, projectId: "p2", workspaceLabel: "Project Two",
      },
    ],
  };
  const hosts = { hosts: [host], model: homeModel([host]), refresh: vi.fn(), link: () => null };
  const open = vi.fn();
  const openHost = vi.fn();
  await show(<HomeScreen {...base} hosts={hosts} sharingEnabled onOpenSettings={vi.fn()}
    onOpenSession={open} onOpenHost={openHost} />);
  expect(content().indexOf("Test waiting_permission")).toBeLessThan(content().indexOf("Test running"));
  expect(content()).toContain(t("mobile.sessions.running"));
  await press("Test waiting_permission");
  expect(open).toHaveBeenCalledWith("pc", "waiting_permission");
  await press("Desk");
  expect(openHost).toHaveBeenCalledWith("pc");
  await act(() => screen.update(<HostSessionsScreen {...base} host={host} onOpenSession={open}
    onRetry={vi.fn()} onBack={vi.fn()} />));
  expect(content()).toContain("Project One");
  expect(content()).toContain("Project Two");
  expect(content()).toContain(t("mobile.sessions.permissionAsk"));
  await press("Project One");
  expect(content()).not.toContain("Test running");
  await press("Project One");
  expect(content()).toContain("Test running");
  await press("Test running");
  expect(open).toHaveBeenLastCalledWith("running");
});

it("distinguishes disabled sharing from a missing computer and offers settings", async () => {
  const hosts = { hosts: [], model: homeModel([]), refresh: vi.fn(), link: () => null };
  const go = vi.fn();
  const home = (sharingEnabled: boolean) => <HomeScreen {...base} hosts={hosts} sharingEnabled={sharingEnabled}
    onOpenSettings={go} onOpenSession={vi.fn()} onOpenHost={vi.fn()} />;
  await show(home(false));
  expect(content()).toContain(t("mobile.sharingOff"));
  await press(t("mobile.nav.settings"));
  expect(go).toHaveBeenCalledOnce();
  await act(() => screen.update(home(true)));
  expect(content()).toContain(t("mobile.hosts.none"));
  expect(content()).not.toContain(t("mobile.sharingOff"));
});

it("waits for sharing consent and shows the detail of a failed preference save", async () => {
  const account = controller({ kind: "ready" });
  vi.mocked(account.setSharing).mockRejectedValueOnce(new Error("private native error"));
  await show(<SettingsScreen {...settingsBase} account={account} />);
  const toggle = () => control(t("mobile.account.sharing"));
  await act(() => toggle()?.props.onValueChange(true));
  expect(account.setSharing).not.toHaveBeenCalled();
  await act(async () => { native.alert.mock.calls[0]?.[2][1].onPress(); });
  expect(account.setSharing).toHaveBeenCalledWith(true);
  expect(toggle()?.props.value).toBe(false);
  expect(content()).toContain(t("settings.account.errors.generic"));
  expect(content()).toContain("Error: private native error");
  await press(t("settings.themeDark"));
  expect(account.setTheme).toHaveBeenCalledWith("dark");
});

it("opens Devices and Notifications from Settings without showing the relay, even on a network error", async () => {
  const account = { ...controller({ kind: "signIn" }), failureKey: "settings.account.errors.unavailable" };
  const devices = vi.fn();
  const notifications = vi.fn();
  await show(<SettingsScreen {...base} account={account} onOpenDevices={devices} onOpenNotifications={notifications} />);
  expect(content()).toContain(t(account.failureKey));
  expect(content()).toContain(t("mobile.settings.appVersion"));
  expect(content()).not.toContain("Example relay");
  expect(content()).not.toContain(t("mobile.settings.relayAddress"));
  await press(t("mobile.nav.devices"));
  expect(devices).toHaveBeenCalledOnce();
  await press(t("mobile.nav.notifications"));
  expect(notifications).toHaveBeenCalledOnce();
});

it("pins a UI language from Settings and reports a failed save", async () => {
  const account = controller({ kind: "ready" });
  vi.mocked(account.setLanguage).mockRejectedValueOnce(new Error("private native error"));
  await show(<SettingsScreen {...settingsBase} account={account} />);
  expect(content()).toContain(t("settings.languageAuto"));
  await press("简体中文");
  expect(account.setLanguage).toHaveBeenCalledWith("zh-CN");
  expect(content()).toContain(t("settings.account.errors.generic"));
  expect(content()).toContain("Error: private native error");
});

function notificationsController(
  overrides: {
    readonly preferences?: Partial<NotificationPreferences>;
    readonly notificationsAllowed?: boolean;
    readonly ignoringBatteryOptimizations?: boolean;
    readonly service?: "off" | "starting" | "connected" | "reconnecting";
    readonly hosts?: readonly { deviceId: string; hostId: string; label: string; online: boolean; supportsBackgroundNotifications: boolean }[];
  } = {},
): NotificationsController {
  const view = notificationsViewModel({
    signedIn: true,
    trusted: true,
    preferences: { ...defaultNotificationPreferences, ...overrides.preferences },
    permission: {
      notificationsAllowed: overrides.notificationsAllowed ?? false,
      ignoringBatteryOptimizations: overrides.ignoringBatteryOptimizations ?? false,
      serviceRunning: overrides.service !== undefined && overrides.service !== "off",
    },
    service: overrides.service ?? "off",
    hosts: overrides.hosts ?? [],
  });
  return {
    view, available: true, busy: false, failureKey: null, banners: [], viewing: null,
    followed: vi.fn(() => false), setFollowed: vi.fn(async () => {}), dismiss: vi.fn(),
    setViewing: vi.fn(), setKeepConnected: vi.fn(async () => {}), setApprovalScope: vi.fn(async () => {}),
    setShowOnLockScreen: vi.fn(async () => {}), fixNotifications: vi.fn(async () => {}),
    openSystemSettings: vi.fn(async () => {}), refresh: vi.fn(async () => {}),
  };
}

it("shows A-12's background switch, permission checklist, reminder switches and per-host support", async () => {
  const notifications = notificationsController({
    hosts: [
      { deviceId: "mac", hostId: "h1", label: "MacBook-Work", online: true, supportsBackgroundNotifications: true },
      { deviceId: "old", hostId: "h2", label: "Old Studio", online: false, supportsBackgroundNotifications: false },
    ],
  });
  await show(<NotificationsScreen {...base} notifications={notifications} />);

  // The service is off and the checklist names the two missing permissions.
  expect(content()).toContain(t("mobile.notifications.serviceOff"));
  expect(content()).toContain(t("mobile.notifications.checkNotifications"));
  expect(content()).toContain(t("mobile.notifications.checkNotificationsDetail"));
  expect(content()).toContain(t("mobile.notifications.checkBattery"));
  // Each computer is listed; the one without eventKindFilter says so (§6.3).
  expect(content()).toContain("MacBook-Work");
  expect(content()).toContain(t("mobile.notifications.hostUnsupported"));
  const unsupported = screen.root.findAll(node => String(node.type) === "View" &&
    node.findAll(child => String(child.type) === "Text" && child.children.join("") === t("mobile.notifications.hostUnsupported")).length > 0);
  expect(unsupported.length).toBeGreaterThan(0);

  // “去系统设置” on the battery row opens the system settings page.
  await press(t("mobile.notifications.openSettings"));
  expect(notifications.openSystemSettings).toHaveBeenCalledOnce();
  expect(notifications.fixNotifications).not.toHaveBeenCalled();

  // Turning the background switch off persists the A-12 preference.
  const backgroundSwitch = () => control(t("mobile.notifications.backgroundConnection"));
  await act(() => backgroundSwitch()?.props.onValueChange(false));
  expect(notifications.setKeepConnected).toHaveBeenCalledWith(false);

  // Changing the approval scope and the lock-screen switch persists them too.
  await press(t("mobile.notifications.approvalsMine"));
  expect(notifications.setApprovalScope).toHaveBeenCalledWith("mine");
  await act(() => control(t("mobile.notifications.lockScreenContent"))?.props.onValueChange(true));
  expect(notifications.setShowOnLockScreen).toHaveBeenCalledWith(true);
});

it("offers the notification prompt and pause action when the background connection runs", async () => {
  const notifications = notificationsController({
    notificationsAllowed: true,
    ignoringBatteryOptimizations: true,
    service: "connected",
  });
  await show(<NotificationsScreen {...base} notifications={notifications} />);
  expect(content()).toContain(t("status.hostOk"));
  await press(t("mobile.notifications.pauseBackground"));
  expect(notifications.setKeepConnected).toHaveBeenCalledWith(false);
});

it("asks for POST_NOTIFICATIONS from the checklist when the permission is missing", async () => {
  const notifications = notificationsController();
  // Only the notification row has the fixNotifications action; the battery row opens settings.
  const view = notifications.view;
  expect(view.checklist.filter(item => item.action === "fixNotifications").map(item => item.id)).toEqual(["notifications"]);
  await show(<NotificationsScreen {...base} notifications={notifications} />);
  const buttons = screen.root.findAll(node => typeof node.type === "string" && node.props.accessibilityLabel === t("mobile.notifications.openSettings"));
  expect(buttons).toHaveLength(2);
  await act(async () => { await buttons[0]?.props.onPress(); });
  expect(notifications.fixNotifications).toHaveBeenCalledOnce();
});

it("toggles the conversation's follow bell and hides it without a Host", async () => {
  const onToggleFollowed = vi.fn();
  const bell = (followed: boolean, hostId?: string) => (
    <ConversationScreen {...base} link={null} sessionId="s1" hostId={hostId} followed={followed}
      onToggleFollowed={onToggleFollowed} onRefresh={async () => {}} onBack={vi.fn()} />
  );
  await show(bell(false, "host-1"));
  const label = t("mobile.notifications.follow");
  expect(control(label)?.props.accessibilityState).toMatchObject({ checked: false });
  await press(label);
  expect(onToggleFollowed).toHaveBeenCalledOnce();
  await act(() => screen.update(bell(true, "host-1")));
  expect(control(label)?.props.accessibilityState).toMatchObject({ checked: true });
  // Without a Host id there is nothing to key the bell by, so A-07 draws none.
  await act(() => screen.update(bell(false)));
  expect(control(label)).toBeUndefined();
});

it("draws an in-app banner, opens it on tap and closes it with its button", async () => {
  const onOpen = vi.fn();
  const onDismiss = vi.fn();
  const entry: ActiveNotification = {
    id: "approval:host-1:a1", category: "approval", channel: "reply", presentation: "banner",
    copy: {
      titleKey: "notifications.permissionTitle", titleVars: { sessionTitle: "Fix tests" },
      bodyKey: "notifications.permissionBody", bodyVars: { sessionTitle: "Fix tests", toolName: "Bash" },
    },
    target: { hostId: "host-1", sessionId: "s1", cardId: "a1" },
    postedAt: 1,
  };
  const banners = (list: readonly ActiveNotification[]) => (
    <NotificationBanners {...base} banners={list} onOpen={onOpen} onDismiss={onDismiss} />
  );
  await show(banners([entry]));
  const title = t("notifications.permissionTitle", { sessionTitle: "Fix tests" });
  const body = t("notifications.permissionBody", { sessionTitle: "Fix tests", toolName: "Bash" });
  expect(content()).toContain(title);
  expect(content()).toContain(body);
  // §6.5: a banner offers “查看” and a close button only, never allow or deny.
  expect(content()).not.toContain(t("permission.allowOnce"));
  expect(content()).not.toContain(t("permission.deny"));
  // The accessible name carries the body, so two questions never read the same.
  await press(`${title}. ${body}`);
  expect(onOpen).toHaveBeenCalledWith(entry);
  await press(`${t("mobile.notifications.bannerDismiss")}: ${title}`);
  expect(onDismiss).toHaveBeenCalledWith("approval:host-1:a1");
  await act(() => screen.update(banners([])));
  expect(content()).toBe("");
});

it("offers sign-in in notification settings while signed out and keeps the local switches", async () => {
  const openSignIn = vi.fn();
  const view = notificationsViewModel({
    signedIn: false,
    trusted: false,
    preferences: defaultNotificationPreferences,
    permission: { notificationsAllowed: false, ignoringBatteryOptimizations: false, serviceRunning: false },
    service: "off",
    hosts: [],
  });
  const notifications = { ...notificationsController(), view };
  await show(<NotificationsScreen {...base} notifications={notifications} onOpenSignIn={openSignIn} />);
  await press(t("mobile.account.signInAction"));
  expect(openSignIn).toHaveBeenCalledOnce();
});
