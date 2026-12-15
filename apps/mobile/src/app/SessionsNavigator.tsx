import { createNativeStackNavigator } from "@react-navigation/native-stack";

import type { HostsController } from "../features/hosts/use-hosts";
import { ConversationScreen } from "../screens/ConversationScreen";
import { HomeScreen } from "../screens/HomeScreen";
import { HostSessionsScreen } from "../screens/HostSessionsScreen";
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

export function SessionsNavigator({ hosts, sharingEnabled, onOpenSettings, onViewingChange, isFollowed, onSetFollowed, t, theme }: SessionsNavigatorProps) {
  return (
    <Stack.Navigator screenOptions={{ headerShown: false }}>
      <Stack.Screen name="home">
        {({ navigation }) => (
          <HomeScreen
            hosts={hosts}
            sharingEnabled={sharingEnabled}
            onOpenSettings={onOpenSettings}
            t={t}
            theme={theme}
            onOpenHost={(deviceId) => navigation.navigate("host", { deviceId })}
            onOpenSession={(deviceId, sessionId) => navigation.navigate("conversation", { deviceId, sessionId })}
          />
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
              onBack={() => navigation.goBack()}
              onOpenSession={(sessionId) => navigation.navigate("conversation", { deviceId: route.params.deviceId, sessionId })}
              onRetry={hosts.refresh}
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
