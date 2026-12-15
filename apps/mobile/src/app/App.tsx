import { createBottomTabNavigator } from "@react-navigation/bottom-tabs";
import {
  createNavigationContainerRef,
  DarkTheme,
  DefaultTheme,
  NavigationContainer,
  type NavigatorScreenParams,
  type Theme as NavigationTheme,
} from "@react-navigation/native";
import { useCallback, useMemo } from "react";
import { StatusBar, useColorScheme, useWindowDimensions, View } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { useAccount } from "../features/account/use-account";
import { useHosts } from "../features/hosts/use-hosts";
import { bannerAction } from "../features/notifications/banners";
import type { ActiveNotification } from "../features/notifications/center";
import { useNotifications } from "../features/notifications/use-notifications";
import { AccountGateScreen } from "../screens/AccountGateScreen";
import { NotificationsScreen } from "../screens/NotificationsScreen";
import { SettingsScreen } from "../screens/SettingsScreen";
import { createTranslator, deviceLocale } from "./i18n";
import { Bell, Messages, Settings } from "./icons";
import { NotificationBanners } from "./NotificationBanners";
import { SessionsNavigator, type SessionsStackParams } from "./SessionsNavigator";
import { themeFor } from "./theme";

const tabIcons = { sessions: Messages, notifications: Bell, settings: Settings };

/** The Sessions tab nests its own stack, so a banner can open a session in it. */
type TabsParams = {
  sessions: NavigatorScreenParams<SessionsStackParams> | undefined;
  notifications: undefined;
  settings: undefined;
};

const Tabs = createBottomTabNavigator<TabsParams>();

export function App() {
  const t = useMemo(() => createTranslator(deviceLocale()), []);
  const account = useAccount();
  const hosts = useHosts(account.view.hosts, account.createHostLink);
  const notifications = useNotifications(account, hosts, t);
  const navigationRef = useMemo(() => createNavigationContainerRef<TabsParams>(), []);
  const system = useColorScheme();
  const { fontScale } = useWindowDimensions();
  const mode = account.settings.theme === "system" ? (system === "light" ? "light" : "dark") : account.settings.theme;
  const theme = useMemo(() => themeFor(mode), [mode]);
  const p = theme.palette;
  const navigationTheme = useMemo<NavigationTheme>(() => {
    const base = mode === "light" ? DefaultTheme : DarkTheme;
    return {
      ...base,
      colors: {
        ...base.colors, primary: p.accent, background: p.background, card: p.surface,
        text: p.textPrimary, border: p.border, notification: p.danger,
      },
    };
  }, [mode, p]);
  const ready = account.view.gate.kind === "ready";

  // §6.1/§6.5: a tap on a banner is “查看”. There is no deep link (§8), so the
  // session opens through the Sessions stack when its Host is still listed;
  // otherwise the banner only goes away.
  const openBanner = useCallback((banner: ActiveNotification) => {
    notifications.dismiss(banner.id);
    const action = bannerAction(banner.target, hosts.hosts);
    if (action.kind === "open" && navigationRef.isReady()) {
      navigationRef.navigate("sessions", {
        screen: "conversation",
        params: { deviceId: action.deviceId, sessionId: action.sessionId },
      });
    }
  }, [hosts.hosts, navigationRef, notifications]);

  return (
    <SafeAreaProvider>
      <StatusBar barStyle={mode === "light" ? "dark-content" : "light-content"} />
      <SafeAreaView style={{ flex: 1, backgroundColor: p.background }}
        edges={ready ? ["top", "left", "right"] : ["top", "left", "right", "bottom"]}>
        {!ready ? <AccountGateScreen account={account} t={t} theme={theme} /> : (
          <>
            <NotificationBanners banners={notifications.banners} onOpen={openBanner}
              onDismiss={notifications.dismiss} t={t} theme={theme} />
            <View style={{ flex: 1 }}>
              <NavigationContainer ref={navigationRef} theme={navigationTheme}>
                <Tabs.Navigator screenOptions={({ route }) => ({
                  headerShown: false,
                  title: t(`mobile.nav.${route.name}`),
                  tabBarHideOnKeyboard: true,
                  tabBarActiveTintColor: p.accent,
                  tabBarInactiveTintColor: p.textMuted,
                  tabBarLabelStyle: { fontWeight: "600", fontSize: 12 },
                  tabBarItemStyle: { paddingVertical: 5 },
                  tabBarStyle: { minHeight: 64 + Math.max(0, fontScale - 1) * 16 },
                  tabBarIcon: ({ focused, color }) => {
                    const Icon = tabIcons[route.name];
                    return <Icon color={color} size={23} strokeWidth={focused ? 2.5 : 1.8} />;
                  },
                })}>
                  <Tabs.Screen name="sessions">
                    {({ navigation }) => <SessionsNavigator hosts={hosts} sharingEnabled={account.view.sharing.enabled}
                      onOpenSettings={() => navigation.navigate("settings")} onViewingChange={notifications.setViewing}
                      isFollowed={notifications.followed} onSetFollowed={notifications.setFollowed}
                      t={t} theme={theme} />}
                  </Tabs.Screen>
                  <Tabs.Screen name="notifications">
                    {() => <NotificationsScreen notifications={notifications} t={t} theme={theme} />}
                  </Tabs.Screen>
                  <Tabs.Screen name="settings">
                    {() => <SettingsScreen account={account} t={t} theme={theme} />}
                  </Tabs.Screen>
                </Tabs.Navigator>
              </NavigationContainer>
            </View>
          </>
        )}
      </SafeAreaView>
    </SafeAreaProvider>
  );
}
