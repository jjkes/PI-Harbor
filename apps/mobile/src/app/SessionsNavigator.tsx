import { createNativeStackNavigator } from "@react-navigation/native-stack";
import type { RacpSession } from "@pi-harbor/shared";
import { useState } from "react";
import { Alert } from "react-native";

import type { HostsController } from "../features/hosts/use-hosts";
import { ConversationScreen } from "../screens/ConversationScreen";
import { HomeScreen } from "../screens/HomeScreen";
import { HostSessionsScreen } from "../screens/HostSessionsScreen";
import { NewSessionScreen } from "../screens/NewSessionScreen";
import { NewWorkspaceScreen } from "../screens/NewWorkspaceScreen";
import { TaskViewScreen } from "../screens/TaskViewScreen";
import type { Translate } from "./i18n";
import type { Theme } from "./theme";

/*
 * The Sessions tab's stack (android app design §7.2). The screens take callbacks
 * rather than a navigation object, so this file is the only place that knows the routes.
 */

export type SessionsStackParams = {
  home: undefined;
  host: { readonly deviceId: string };
  conversation: { readonly deviceId: string; readonly sessionId: string };
  newSession: {
    readonly deviceId: string;
    readonly projectId?: string;
    readonly workspaceId?: string;
    readonly projectLabel?: string;
    readonly workspaceLabel?: string;
  };
  newWorkspace: { readonly deviceId: string; readonly projectId: string; readonly projectLabel: string };
};

const Stack = createNativeStackNavigator<SessionsStackParams>();

export type SessionsNavigatorProps = {
  readonly hosts: HostsController;
  readonly sharingEnabled: boolean;
  readonly onOpenSettings: () => void;
  readonly t: Translate;
  readonly theme: Theme;
  /** The conversation on screen, so background notifications stay quiet for it (§6.1). */
  readonly onViewingChange?: (viewing: { readonly hostId: string; readonly sessionId: string } | null) => void;
  /** §6.1: whether this phone's “关注” bell is on for a session. */
  readonly isFollowed?: (hostId: string, sessionId: string) => boolean;
  /** Turns that bell on or off; the notifications controller persists it. */
  readonly onSetFollowed?: (hostId: string, sessionId: string, followed: boolean) => void;
};

export function SessionsNavigator({
  hosts, sharingEnabled, onOpenSettings, onViewingChange, isFollowed, onSetFollowed, t, theme,
}: SessionsNavigatorProps) {
  // Default is the sessions view; the top-left toggle opens the all-Hosts task tree.
  const [view, setView] = useState<"sessions" | "tasks">("sessions");
  const [refreshing, setRefreshing] = useState(false);

  const isManageable = (deviceId: string) => hosts.link(deviceId)?.management != null;
  const projectLabel = (deviceId: string, projectId: string): string => {
    const host = hosts.hosts.find((entry) => entry.target.deviceId === deviceId);
    return host?.projects?.find((entry) => entry.project.id === projectId)?.project.label
      ?? host?.sessions.find((session) => session.projectId === projectId)?.workspaceLabel
      ?? projectId;
  };
  const workspaceLabel = (deviceId: string, projectId: string, workspaceId: string): string => {
    const host = hosts.hosts.find((entry) => entry.target.deviceId === deviceId);
    return host?.projects?.find((entry) => entry.project.id === projectId)?.workspaces
      .find((workspace) => workspace.id === workspaceId)?.name
      ?? host?.sessions.find((session) => session.workspaceId === workspaceId)?.workspaceName
      ?? workspaceId;
  };
  async function refreshAll() {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await hosts.refresh();
    } finally {
      setRefreshing(false);
    }
  }
  function archive(deviceId: string, session: RacpSession) {
    const management = hosts.link(deviceId)?.management ?? null;
    if (management === null) {
      Alert.alert(t("nav.archiveTask"), t("mobile.manage.unavailable"));
      return;
    }
    Alert.alert(t("nav.archiveTask"), session.title || t("nav.conversation"), [
      { text: t("common.cancel"), style: "cancel" },
      {
        text: t("nav.archiveTask"),
        onPress: () => {
          void (async () => {
            try {
              await management.archiveSession(session.id);
              await hosts.refresh();
            } catch {
              Alert.alert(t("nav.archiveTask"), t("mobile.taskView.archiveFailed"));
            }
          })();
        },
      },
    ]);
  }

  return (
    <Stack.Navigator screenOptions={{ headerShown: false }}>
      <Stack.Screen name="home">
        {({ navigation }) => view === "tasks" ? (
          <TaskViewScreen hosts={hosts.hosts} refreshing={refreshing} isManageable={isManageable}
            t={t} theme={theme} onBackToSessions={() => setView("sessions")} onRefresh={refreshAll}
            onOpenSession={(deviceId, sessionId) => navigation.navigate("conversation", { deviceId, sessionId })}
            onNewSession={(deviceId, projectId, workspaceId) => navigation.navigate("newSession", {
              deviceId, projectId,
              ...(workspaceId ? { workspaceId } : {}),
              projectLabel: projectLabel(deviceId, projectId),
              ...(workspaceId ? { workspaceLabel: workspaceLabel(deviceId, projectId, workspaceId) } : {}),
            })}
            onNewWorkspace={(deviceId, projectId) => navigation.navigate("newWorkspace", {
              deviceId, projectId, projectLabel: projectLabel(deviceId, projectId),
            })}
            onArchiveSession={archive} />
        ) : (
          <HomeScreen hosts={hosts} sharingEnabled={sharingEnabled} onOpenSettings={onOpenSettings}
            t={t} theme={theme} onOpenTaskView={() => setView("tasks")}
            isManageable={isManageable} onArchiveSession={archive}
            onOpenHost={(deviceId) => navigation.navigate("host", { deviceId })}
            onOpenSession={(deviceId, sessionId) => navigation.navigate("conversation", { deviceId, sessionId })} />
        )}
      </Stack.Screen>

      <Stack.Screen name="host">
        {({ navigation, route }) => {
          const host = hosts.hosts.find((entry) => entry.target.deviceId === route.params.deviceId) ?? null;
          return (
            <HostSessionsScreen
              host={host}
              t={t}
              theme={theme}
              managementAvailable={hosts.link(route.params.deviceId)?.management != null}
              onBack={() => navigation.goBack()}
              onOpenSession={(sessionId) => navigation.navigate("conversation", { deviceId: route.params.deviceId, sessionId })}
              onNewSession={(projectId, workspaceId) => navigation.navigate("newSession", {
                deviceId: route.params.deviceId,
                projectId,
                ...(workspaceId ? { workspaceId } : {}),
                projectLabel: projectLabel(route.params.deviceId, projectId),
                ...(workspaceId ? { workspaceLabel: workspaceLabel(route.params.deviceId, projectId, workspaceId) } : {}),
              })}
              onNewWorkspace={(projectId) => navigation.navigate("newWorkspace", {
                deviceId: route.params.deviceId, projectId,
                projectLabel: projectLabel(route.params.deviceId, projectId),
              })}
              onArchiveSession={(session) => archive(route.params.deviceId, session)}
              onRetry={hosts.refresh}
            />
          );
        }}
      </Stack.Screen>

      <Stack.Screen name="newSession">
        {({ navigation, route }) => {
          const { deviceId } = route.params;
          const link = hosts.link(deviceId);
          return (
            <NewSessionScreen
              link={link}
              projectId={route.params.projectId ?? null}
              projectLabel={route.params.projectLabel ?? null}
              workspaceId={route.params.workspaceId ?? null}
              workspaceLabel={route.params.workspaceLabel ?? null}
              t={t}
              theme={theme}
              onBack={() => navigation.goBack()}
              onCreated={(sessionId) => {
                void hosts.refresh();
                navigation.replace("conversation", { deviceId, sessionId });
              }}
            />
          );
        }}
      </Stack.Screen>

      <Stack.Screen name="newWorkspace">
        {({ navigation, route }) => {
          const { deviceId, projectId, projectLabel } = route.params;
          const link = hosts.link(deviceId);
          return (
            <NewWorkspaceScreen
              link={link}
              projectId={projectId}
              projectLabel={projectLabel}
              t={t}
              theme={theme}
              onBack={() => navigation.goBack()}
              onCreated={() => {
                void hosts.refresh();
                navigation.goBack();
              }}
            />
          );
        }}
      </Stack.Screen>

      <Stack.Screen name="conversation">
        {({ navigation, route }) => {
          const { deviceId, sessionId } = route.params;
          const target = hosts.hosts.find((entry) => entry.target.deviceId === deviceId)?.target;
          const link = hosts.link(deviceId);
          const hostId = target?.hostId;
          // Without a Host id there is nothing to key the bell by, so A-07 draws none.
          const on = hostId !== undefined && isFollowed !== undefined ? isFollowed(hostId, sessionId) : false;
          return (
            <ConversationScreen
              key={JSON.stringify([deviceId, sessionId])}
              link={target?.online && target.hostId === link?.hostId ? link : null}
              sessionId={sessionId}
              hostId={hostId}
              hostLabel={target?.label}
              onRefresh={hosts.refresh}
              onBack={() => navigation.goBack()}
              onViewingChange={onViewingChange}
              followed={on}
              onToggleFollowed={hostId === undefined || onSetFollowed === undefined
                ? undefined
                : () => { void onSetFollowed(hostId, sessionId, !on); }}
              t={t}
              theme={theme}
            />
          );
        }}
      </Stack.Screen>
    </Stack.Navigator>
  );
}
