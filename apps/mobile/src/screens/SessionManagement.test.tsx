import type { RacpProjectWorkspace, RacpSession } from "@pi-harbor/shared";
import { act, type ReactElement } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTranslator } from "../app/i18n";
import { themeFor } from "../app/theme";
import type { HostSessions } from "../features/hosts/connections";
import { homeModel } from "../features/hosts/home-model";
import type { HostManagement } from "../features/hosts/host-management";
import { HomeScreen } from "./HomeScreen";
import { HostSessionsScreen } from "./HostSessionsScreen";
import { NewSessionScreen } from "./NewSessionScreen";
import { NewWorkspaceScreen } from "./NewWorkspaceScreen";
import { TaskViewScreen } from "./TaskViewScreen";

vi.mock("react-native", () => ({
  View: "View", Text: "Text", Switch: "Switch", Pressable: "Pressable", TextInput: "TextInput",
  ScrollView: "ScrollView", FlatList: "FlatList", ActivityIndicator: "ActivityIndicator", Modal: "Modal", Image: "Image",
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1, absoluteFill: {} },
  Alert: { alert: vi.fn() }, Keyboard: { dismiss: vi.fn() }, NativeModules: {},
  PanResponder: { create: () => ({ panHandlers: {} }) },
  Linking: { openURL: vi.fn(async () => {}) },
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("react-native-svg", () => ({
  Svg: "Svg", Path: "Path", Circle: "Circle", Rect: "Rect", Line: "Line", Polyline: "Polyline", Polygon: "Polygon",
}));
vi.mock("@react-navigation/native", () => ({ useFocusEffect: () => {} }));

const t = createTranslator("en");
const base = { theme: themeFor("light"), t };
let screen: ReactTestRenderer;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
afterEach(async () => {
  await act(() => screen?.unmount());
  vi.unstubAllGlobals();
});
async function show(element: ReactElement) {
  await act(async () => { screen = create(element); });
}
async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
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
  const input = control(label);
  expect(input, label).toBeDefined();
  await act(() => input?.props.onChangeText(value));
}
function session(overrides: Partial<RacpSession> & { id: string; title: string }): RacpSession {
  return {
    mode: "agent", status: "idle", planningState: "inactive", permissionMode: "ask",
    queuedTurnIds: [], revision: 1, createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T12:00:00.000Z", ...overrides,
  };
}
function workspace(id: string, name: string, branch: string): RacpProjectWorkspace {
  return {
    id, name, relativePath: `.pi/worktree/${name}`, branch, status: "active",
    createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
  };
}
function management(overrides: Partial<HostManagement> = {}): HostManagement {
  return {
    listProjects: vi.fn(async () => []),
    createSession: vi.fn(async () => session({ id: "new-session", title: "New" })),
    archiveSession: vi.fn(async () => session({ id: "archived", title: "Archived", archived: true })),
    listProjectWorkspaces: vi.fn(async () => []),
    probeProjectWorkspace: vi.fn(async () => ({ available: true as const, remotes: ["origin"], defaultRemote: "origin" })),
    listProjectWorkspaceBranches: vi.fn(async () => ({
      remote: "origin", remotes: ["origin"], branches: ["main", "feature/x"], defaultBranch: "main",
      lastUsedBranch: null, fetched: false, lastFetchedAt: null, warning: null,
    })),
    createProjectWorkspace: vi.fn(async () => workspace("w-new", "my-feature", "main")),
    ...overrides,
  };
}

it("switches between the default sessions view and the task view from the top-left control", async () => {
  const onOpenTaskView = vi.fn();
  const host: HostSessions = {
    target: { deviceId: "pc", hostId: "host", online: true, label: "Desk" },
    state: "connected", failureKey: null,
    sessions: [
      session({
        id: "live", title: "Live session", projectId: "p1", status: "running",
        updatedAt: "2026-12-02T12:00:00.000Z",
      }),
      session({ id: "gone", title: "Archived session", archived: true }),
    ],
  };
  const hosts = { hosts: [host], model: homeModel([host]), refresh: vi.fn(), link: () => null };
  const onArchive = vi.fn();
  await show(<HomeScreen {...base} hosts={hosts} sharingEnabled onOpenSettings={vi.fn()}
    onOpenTaskView={onOpenTaskView} isManageable={() => true} onArchiveSession={onArchive}
    onOpenHost={vi.fn()} onOpenSession={vi.fn()} />);

  expect(content()).toContain("Live session");
  expect(content()).not.toContain("Archived session");
  expect(content()).toContain(t("mobile.sessions.running"));
  await press(t("mobile.taskView.title"));
  expect(onOpenTaskView).toHaveBeenCalledOnce();
  await press(`${t("nav.archiveTask")}: Live session`);
  expect(onArchive).toHaveBeenCalledWith("pc", expect.objectContaining({ id: "live" }));
});

it("shows the project tree with workspace actions and session archival", async () => {
  const feature = workspace("w1", "feature", "feature/x");
  const empty = workspace("w2", "empty", "main");
  const host: HostSessions = {
    target: { deviceId: "pc", hostId: "host", online: true, label: "Desk" },
    state: "connected", failureKey: null,
    projects: [{ project: { id: "p1", label: "Alpha", archived: false }, workspaces: [feature, empty] }],
    sessions: [
      session({ id: "root", title: "Project session", projectId: "p1", workspaceLabel: "Alpha",
        updatedAt: "2026-12-03T12:00:00.000Z" }),
      session({ id: "ws", title: "Workspace session", projectId: "p1", workspaceId: "w1",
        workspaceName: "feature", workspaceLabel: "Alpha", updatedAt: "2026-12-02T12:00:00.000Z" }),
    ],
  };
  const onNewSession = vi.fn();
  const onNewWorkspace = vi.fn();
  const onArchive = vi.fn();
  await show(<HostSessionsScreen {...base} host={host} managementAvailable
    onOpenSession={vi.fn()} onNewSession={onNewSession} onNewWorkspace={onNewWorkspace}
    onArchiveSession={onArchive} onRetry={async () => {}} onBack={vi.fn()} />);

  expect(content()).toContain("Alpha");
  expect(content()).toContain("feature");
  expect(content()).toContain("empty");
  expect(content()).toContain(t("projectWorkspace.noSessions"));
  expect(content()).toContain("Project session");
  expect(content()).toContain("Workspace session");

  await press(`${t("projectWorkspace.newSession")}: Alpha`);
  expect(onNewSession).toHaveBeenLastCalledWith("p1", undefined);
  await press(t("projectWorkspace.newSessionHere", { name: "feature" }));
  expect(onNewSession).toHaveBeenLastCalledWith("p1", "w1");
  await press(`${t("projectWorkspace.newWorkspace")}: Alpha`);
  expect(onNewWorkspace).toHaveBeenCalledWith("p1");
  await press(`${t("nav.archiveTask")}: Workspace session`);
  expect(onArchive).toHaveBeenCalledWith(expect.objectContaining({ id: "ws" }));

  await press("Alpha");
  expect(content()).not.toContain("Workspace session");
  expect(content()).not.toContain("feature");
  await press("Alpha");
  expect(content()).toContain("Workspace session");
  await press("feature");
  expect(content()).not.toContain("Workspace session");
  expect(content()).toContain("empty");
});

it("shows every Host in the task view and switches back to sessions", async () => {
  const onBack = vi.fn();
  const onNewSession = vi.fn();
  const hosts: HostSessions[] = [
    {
      target: { deviceId: "mac", hostId: "h1", online: true, label: "MacBook" },
      state: "connected", failureKey: null,
      projects: [{ project: { id: "p1", label: "Alpha", archived: false }, workspaces: [] }],
      sessions: [session({ id: "a", title: "Mac session", projectId: "p1", workspaceLabel: "Alpha" })],
    },
    {
      target: { deviceId: "studio", hostId: "h2", online: true, label: "Studio" },
      state: "connected", failureKey: null,
      sessions: [session({ id: "b", title: "Studio session" })],
    },
  ];
  await show(<TaskViewScreen {...base} hosts={hosts} isManageable={(deviceId) => deviceId === "mac"}
    onBackToSessions={onBack} onRefresh={async () => {}} onOpenSession={vi.fn()}
    onNewSession={onNewSession} onNewWorkspace={vi.fn()} onArchiveSession={vi.fn()} />);

  expect(content()).toContain("MacBook");
  expect(content()).toContain("Studio");
  expect(content()).toContain("Mac session");
  expect(content()).toContain("Studio session");
  await press(`${t("projectWorkspace.newSession")}: Alpha`);
  expect(onNewSession).toHaveBeenCalledWith("mac", "p1", undefined);
  // Older Hosts without relayManage keep the tree but lose archive and create affordances.
  expect(control(`${t("nav.archiveTask")}: Studio session`)).toBeUndefined();
  expect(control(`${t("nav.archiveTask")}: Mac session`)).toBeDefined();
  await press("Studio");
  expect(content()).not.toContain("Studio session");
  await press("Studio");
  expect(content()).toContain("Studio session");
  await press(t("mobile.nav.sessions"));
  expect(onBack).toHaveBeenCalledOnce();
});

it("creates a session in the selected project workspace with the Host ceiling", async () => {
  const api = management();
  const onCreated = vi.fn();
  const link = {
    policy: { remoteMaxPermissionMode: "accept-edits" as const, applyCeilingToPairedDevices: false, approvalLifetimeMs: 1_800_000 },
    management: api,
  };
  await show(<NewSessionScreen {...base} link={link} projectId="p1" projectLabel="Alpha"
    workspaceId="w1" workspaceLabel="feature" onBack={vi.fn()} onCreated={onCreated} />);

  expect(content()).toContain("Alpha · feature");
  expect(content()).toContain(`${t("mobile.sessions.permission")}: ${t("mobile.sessions.permissionAcceptEdits")}`);
  await press(t("mobile.sessions.modePlan"));
  await press(t("mobile.sessions.start"));
  expect(api.createSession).toHaveBeenCalledWith({
    projectId: "p1", workspaceId: "w1", mode: "plan", permissionMode: "accept-edits",
  });
  expect(onCreated).toHaveBeenCalledWith("new-session");
});

it("records a failed session creation and offers no create without management", async () => {
  const failing = management({
    createSession: vi.fn(async () => {
      throw Object.assign(new Error("workspace not ready"), { details: { code: "WORKSPACE_NOT_READY" } });
    }),
  });
  await show(<NewSessionScreen {...base} link={{ policy: null, management: failing }} projectId="p1"
    onBack={vi.fn()} onCreated={vi.fn()} />);
  await press(t("mobile.sessions.start"));
  expect(content()).toContain(t("projectWorkspace.errors.notReady"));

  await act(() => screen.update(<NewSessionScreen {...base} link={null} projectId="p1"
    onBack={vi.fn()} onCreated={vi.fn()} />));
  expect(content()).toContain(t("mobile.manage.unavailable"));
  expect(control(t("mobile.sessions.start"))?.props.disabled).toBe(true);
});

it("loads only active projects when no project was preselected", async () => {
  const api = management({
    listProjects: vi.fn(async () => [
      { id: "p1", label: "Alpha", archived: false },
      { id: "old", label: "Old", archived: true },
    ]),
  });
  const onCreated = vi.fn();
  await show(<NewSessionScreen {...base} link={{ policy: null, management: api }}
    onBack={vi.fn()} onCreated={onCreated} />);
  await flush();
  expect(content()).toContain("Alpha");
  expect(content()).not.toContain("Old");
  await press("Alpha");
  await press(t("mobile.sessions.start"));
  expect(api.createSession).toHaveBeenCalledWith({
    projectId: "p1", mode: "agent", permissionMode: "ask",
  });
  expect(onCreated).toHaveBeenCalledWith("new-session");
});

it("probes branches, selects a branch and creates a project workspace", async () => {
  const api = management();
  const onCreated = vi.fn();
  await show(<NewWorkspaceScreen {...base} link={{ management: api }} projectId="p1" projectLabel="Alpha"
    onBack={vi.fn()} onCreated={onCreated} />);
  await flush();
  expect(api.probeProjectWorkspace).toHaveBeenCalledWith("p1");
  expect(api.listProjectWorkspaceBranches).toHaveBeenCalledWith("p1", { remote: "origin" });
  expect(content()).toContain(t("projectWorkspace.create.title"));
  await type(t("projectWorkspace.create.nameLabel"), "my-feature");
  await press(t("projectWorkspace.create.branchLabel"));
  await press("feature/x");
  await press(t("projectWorkspace.create.submit"));
  expect(api.createProjectWorkspace).toHaveBeenCalledWith({
    projectId: "p1", name: "my-feature", remote: "origin", sourceBranch: "feature/x",
  });
  expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ id: "w-new" }));
});

it("creates a new branch from the workspace form and reports unavailable management", async () => {
  const api = management();
  await show(<NewWorkspaceScreen {...base} link={{ management: api }} projectId="p1" projectLabel="Alpha"
    onBack={vi.fn()} onCreated={vi.fn()} />);
  await flush();
  await type(t("projectWorkspace.create.nameLabel"), "feature-work");
  await press(t("projectWorkspace.create.createBranch"));
  await press(t("projectWorkspace.create.submit"));
  expect(api.createProjectWorkspace).toHaveBeenCalledWith({
    projectId: "p1", name: "feature-work", remote: "origin", sourceBranch: "main",
    createBranch: true, newBranch: "feature-work",
  });

  await act(() => screen.update(<NewWorkspaceScreen {...base} link={null} projectId="p1" projectLabel="Alpha"
    onBack={vi.fn()} onCreated={vi.fn()} />));
  expect(content()).toContain(t("mobile.manage.unavailable"));
  expect(control(t("projectWorkspace.create.submit"))).toBeUndefined();
});

it("shows a probe error instead of the workspace form", async () => {
  const api = management({
    probeProjectWorkspace: vi.fn(async () => ({ available: false as const, errorCode: "WORKTREE_NOT_GIT" })),
  });
  await show(<NewWorkspaceScreen {...base} link={{ management: api }} projectId="p1" projectLabel="Alpha"
    onBack={vi.fn()} onCreated={vi.fn()} />);
  await flush();
  expect(content()).toContain(t("projectWorkspace.probe.notGit"));
  expect(control(t("projectWorkspace.create.submit"))).toBeUndefined();
});
