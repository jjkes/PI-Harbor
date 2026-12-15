import { act, type ReactElement } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTranslator } from "../app/i18n";
import { themeFor } from "../app/theme";
import type { HostRow } from "../features/account/account-view-model";
import { defaultSettings } from "../features/account/settings";
import type { AccountController } from "../features/account/use-account";
import type { HostLinkFactory } from "../features/hosts/connections";
import type { ReaderLink } from "../features/hosts/relay-link";
import { useHosts } from "../features/hosts/use-hosts";
import { DevicesScreen } from "./DevicesScreen";

/*
 * The Devices user path (pairing design 2026-12-15 §3, §5): a signed-out phone
 * gets sign-in and recovery instead of an account, a signed-in phone answers an
 * invitation, and asking a computer for access spells out the direction first.
 * Nothing on this screen may issue a code by itself.
 */

const native = vi.hoisted(() => ({ alert: vi.fn(), focus: [] as Array<() => (() => void) | void> }));
vi.mock("react-native", () => ({
  View: "View", Text: "Text", Switch: "Switch", Pressable: "Pressable", TextInput: "TextInput",
  ScrollView: "ScrollView", FlatList: "FlatList", ActivityIndicator: "ActivityIndicator", Modal: "Modal", Image: "Image",
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1, absoluteFill: {} },
  Alert: { alert: native.alert }, Keyboard: { dismiss: vi.fn() }, NativeModules: {},
  AppState: { currentState: "active", addEventListener: () => ({ remove: () => {} }) },
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("react-native-svg", () => ({
  Svg: "Svg", Path: "Path", Circle: "Circle", Rect: "Rect", Line: "Line", Polyline: "Polyline", Polygon: "Polygon",
}));
vi.mock("@react-navigation/native", () => ({
  useFocusEffect: (effect: () => (() => void) | void) => { native.focus.push(effect); },
}));

const t = createTranslator("zh-CN");
const base = { theme: themeFor("light"), t };
const SELF = "k3m9x2pq7tvdaaaaaaaaaaaaaa";
const HOST = "h0st0000000000000000000000";
const HOST_B = "h0st1111111111111111111111";
const EXPIRES = "2099-01-01T00:05:00.000Z";

let screen: ReactTestRenderer;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  native.alert.mockClear();
  native.focus.length = 0;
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

function controller(overrides: Partial<AccountController> = {}): AccountController {
  return {
    view: {
      gate: { kind: "waitingForDesktop" },
      accountState: "pendingPairing",
      signedIn: true,
      email: "phone@example.com",
      relayAddress: "Example relay",
      ownFingerprint: "k3m9-x2pq-7tvd",
      ownDeviceId: SELF,
      deviceLabel: "Pixel",
      devices: [
        { deviceId: SELF, label: "Pixel", platform: "android", fingerprint: "k3m9-x2pq-7tvd", isSelf: true, host: false, vaultAccess: false, status: "unknown" },
        { deviceId: HOST, label: "Work Mac", platform: "darwin", fingerprint: "h0st-0000-0000", isSelf: false, host: true, vaultAccess: false, status: "unknown" },
      ],
      hosts: [],
      sharing: { enabled: false, available: false, needsConfirmation: true },
    },
    createHostLink: () => null,
    settings: defaultSettings,
    busy: false, failureKey: null, noticeKey: null, signInEmail: null, storageUsable: true,
    capabilities: { directedPairing: true, passwordReset: true },
    controlCode: { kind: "idle" },
    directed: { requests: [], code: null, busy: false, failureKey: null, stale: false, loaded: true, granted: null },
    signIn: vi.fn(async () => {}), generateControlCode: vi.fn(), leaveCodeSurface: vi.fn(),
    signOut: vi.fn(async () => {}), setSharing: vi.fn(async () => {}), setTheme: vi.fn(async () => {}),
    setLanguage: vi.fn(async () => {}), setNotificationPreferences: vi.fn(async () => {}),
    setFollowedSession: vi.fn(async () => {}), refreshDirected: vi.fn(async () => {}),
    startDirectedPairing: vi.fn(async () => {}), respondDirectedPairing: vi.fn(async () => {}),
    refreshTrust: vi.fn(async () => {}),
    resetPassword: vi.fn(async () => {}),
    ...overrides,
  };
}

function directedWith(overrides: Partial<AccountController["directed"]> = {}): AccountController["directed"] {
  return { requests: [], code: null, busy: false, failureKey: null, stale: false, loaded: true, granted: null, ...overrides };
}

const granted = { id: "req-1", hostDeviceId: HOST, controllerDeviceId: SELF, initiator: "host" as const, phase: "granted" as const, expiresAt: EXPIRES };

/** The transport is the only external boundary; the registry itself is real. */
function fakeLink(target: HostRow, connect: () => Promise<void>) {
  return {
    deviceId: target.deviceId,
    hostId: target.hostId,
    state: "connecting",
    connect: vi.fn(connect),
    close: vi.fn(async () => {}),
    listSessions: vi.fn(async () => []),
    listProjects: vi.fn(async () => []),
  };
}

function Connected({ account, rows, create }: {
  readonly account: AccountController;
  readonly rows: readonly HostRow[];
  readonly create: HostLinkFactory<ReaderLink>;
}) {
  const hosts = useHosts(rows, create);
  return <DevicesScreen {...base} account={account} onOpenSignIn={vi.fn()} onOpenRecovery={vi.fn()}
    onCheckConnection={() => hosts.refresh()} />;
}

it("offers sign-in and recovery, and no account view, while the phone is signed out", async () => {
  const signedOut = controller();
  const account = controller({
    view: { ...signedOut.view, gate: { kind: "signIn" }, signedIn: false, email: null, devices: [] },
  });
  const openSignIn = vi.fn();
  const openRecovery = vi.fn();
  await show(<DevicesScreen {...base} account={account} onOpenSignIn={openSignIn} onOpenRecovery={openRecovery} />);
  await press(t("mobile.account.signInAction"));
  expect(openSignIn).toHaveBeenCalledOnce();
  await press(t("mobile.recovery.title"));
  expect(openRecovery).toHaveBeenCalledOnce();
  expect(account.generateControlCode).not.toHaveBeenCalled();
  expect(content()).not.toContain(t("mobile.devices.requests"));
});

it("answers a waiting invitation with accept or decline and never issues a code on its own", async () => {
  const account = controller({
    directed: directedWith({
      requests: [{ id: "req-1", hostDeviceId: HOST, controllerDeviceId: SELF, initiator: "host", phase: "waiting", expiresAt: EXPIRES }],
    }),
  });
  await show(<DevicesScreen {...base} account={account} onOpenSignIn={vi.fn()} onOpenRecovery={vi.fn()} />);
  expect(content()).toContain("Work Mac");
  await press(t("mobile.devices.acceptShowCode"));
  expect(account.respondDirectedPairing).toHaveBeenCalledWith("req-1", "accept");
  await press(t("mobile.devices.decline"));
  expect(account.respondDirectedPairing).toHaveBeenCalledWith("req-1", "decline");
  expect(control(t("mobile.devices.cancel"))).toBeUndefined();
  expect(account.generateControlCode).not.toHaveBeenCalled();
});

it("offers decline only for an invitation this phone already accepted", async () => {
  const account = controller({
    directed: directedWith({
      // The background hid the code; the relay's phase is all that is left.
      requests: [{ id: "req-1", hostDeviceId: HOST, controllerDeviceId: SELF, initiator: "host", phase: "ready", expiresAt: EXPIRES }],
    }),
  });
  await show(<DevicesScreen {...base} account={account} onOpenSignIn={vi.fn()} onOpenRecovery={vi.fn()} />);
  expect(control(t("mobile.devices.acceptShowCode"))).toBeUndefined();
  expect(control(t("mobile.devices.cancel"))).toBeUndefined();
  await press(t("mobile.devices.decline"));
  expect(account.respondDirectedPairing).toHaveBeenCalledWith("req-1", "decline");
});

it("offers cancel for a request this phone started", async () => {
  const account = controller({
    directed: directedWith({
      requests: [{ id: "req-1", hostDeviceId: HOST, controllerDeviceId: SELF, initiator: "controller", phase: "ready", expiresAt: EXPIRES }],
      code: { requestId: "req-1", code: "012345", expiresAt: EXPIRES },
    }),
  });
  await show(<DevicesScreen {...base} account={account} onOpenSignIn={vi.fn()} onOpenRecovery={vi.fn()} />);
  expect(content()).toContain("012345");
  expect(control(t("mobile.devices.acceptShowCode"))).toBeUndefined();
  expect(control(t("mobile.devices.decline"))).toBeUndefined();
  await press(t("mobile.devices.cancel"));
  expect(account.respondDirectedPairing).toHaveBeenCalledWith("req-1", "cancel");
});

it("shows neither a code nor an action on a redeemed confirming row", async () => {
  const account = controller({
    directed: directedWith({
      requests: [{ id: "req-1", hostDeviceId: HOST, controllerDeviceId: SELF, initiator: "host", phase: "confirming", expiresAt: EXPIRES }],
      code: { requestId: "req-1", code: "012345", expiresAt: EXPIRES },
    }),
  });
  await show(<DevicesScreen {...base} account={account} onOpenSignIn={vi.fn()} onOpenRecovery={vi.fn()} />);
  expect(content()).not.toContain("012345");
  expect(control(t("mobile.devices.acceptShowCode"))).toBeUndefined();
  expect(control(t("mobile.devices.decline"))).toBeUndefined();
  expect(control(t("mobile.devices.cancel"))).toBeUndefined();
  expect(account.respondDirectedPairing).not.toHaveBeenCalled();
});

it("spells out the direction before this phone asks a computer for access", async () => {
  const account = controller();
  await show(<DevicesScreen {...base} account={account} onOpenSignIn={vi.fn()} onOpenRecovery={vi.fn()} />);
  await press("Work Mac");
  expect(native.alert).toHaveBeenCalledOnce();
  expect(account.startDirectedPairing).not.toHaveBeenCalled();
  await act(async () => { native.alert.mock.calls[0]?.[2][1].onPress(); });
  expect(account.startDirectedPairing).toHaveBeenCalledWith(HOST);
});

it("keeps one focus effect across renders, so a refresh never loops into the code", async () => {
  const account = controller();
  const props = { ...base, onOpenSignIn: vi.fn(), onOpenRecovery: vi.fn() };
  await show(<DevicesScreen {...props} account={account} />);
  const first = native.focus.at(-1);
  expect(first).toBeDefined();
  // The controller object is new on every render; the effect must not be.
  await act(() => { screen.update(<DevicesScreen {...props} account={{ ...account, view: { ...account.view } }} />); });
  expect(native.focus.at(-1)).toBe(first);
  await act(async () => { native.focus[0]?.(); });
  expect(account.refreshDirected).toHaveBeenCalledOnce();
  expect(native.focus[0]?.()).toBe(account.leaveCodeSurface);
});

it("really reconnects a second Host whose row never changed after a grant", async () => {
  const rows: readonly HostRow[] = [
    { deviceId: HOST, hostId: "host-a", label: "Work Mac", online: true },
    { deviceId: HOST_B, hostId: "host-b", label: "Studio Mac", online: true },
  ];
  let authorized = false;
  const links = new Map<string, ReturnType<typeof fakeLink>>();
  const create: HostLinkFactory<ReaderLink> = (target) => {
    const built = fakeLink(target, async () => {
      if (target.deviceId === HOST_B && !authorized) throw new Error("not authorized");
    });
    links.set(target.deviceId, built);
    return built as unknown as ReaderLink;
  };
  const ready = controller();
  const account = controller({
    view: { ...ready.view, gate: { kind: "ready" }, sharing: { enabled: true, available: true, needsConfirmation: false } },
    directed: directedWith({ granted }),
  });

  await show(<Connected account={account} rows={rows} create={create} />);
  const second = links.get(HOST_B);
  expect(second?.connect).toHaveBeenCalledTimes(1);
  expect(second?.listSessions).not.toHaveBeenCalled();

  // The grant arrives; the Host rows are byte-for-byte the same.
  authorized = true;
  await press(t("mobile.devices.checkConnection"));
  expect(second?.connect).toHaveBeenCalledTimes(2);
  expect(second?.listSessions).toHaveBeenCalledOnce();
  expect(account.refreshDirected).toHaveBeenCalled();
  expect(account.refreshTrust).toHaveBeenCalledOnce();
  expect(account.startDirectedPairing).not.toHaveBeenCalled();
  expect(account.setSharing).not.toHaveBeenCalled();
});

it("reconnects nothing while sharing is off, and shows no success of its own", async () => {
  const rows: readonly HostRow[] = [{ deviceId: HOST_B, hostId: "host-b", label: "Studio Mac", online: true }];
  const links = new Map<string, ReturnType<typeof fakeLink>>();
  const create: HostLinkFactory<ReaderLink> = (target) => {
    const built = fakeLink(target, async () => {});
    links.set(target.deviceId, built);
    return built as unknown as ReaderLink;
  };
  const ready = controller();
  const account = controller({
    view: { ...ready.view, gate: { kind: "ready" }, sharing: { enabled: false, available: true, needsConfirmation: true } },
    directed: directedWith({ granted }),
  });

  await show(<Connected account={account} rows={rows} create={create} />);
  await press(t("mobile.devices.checkConnection"));
  expect(links.get(HOST_B)?.connect).toHaveBeenCalledTimes(1);
  expect(account.refreshTrust).not.toHaveBeenCalled();
  expect(account.refreshDirected).toHaveBeenCalled();
});
