import { createBottomTabNavigator } from "@react-navigation/bottom-tabs";
import {
  createNavigationContainerRef,
  DarkTheme,
  DefaultTheme,
  NavigationContainer,
  type NavigatorScreenParams,
  type Theme as NavigationTheme,
} from "@react-navigation/native";
import { useCallback, useEffect, useMemo, useState } from "react";
import { KeyboardAvoidingView, StatusBar, useColorScheme, useWindowDimensions } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { useAccount } from "../features/account/use-account";
import { useHosts } from "../features/hosts/use-hosts";
import { bannerAction } from "../features/notifications/banners";
import type { ActiveNotification } from "../features/notifications/center";
import { useNotifications } from "../features/notifications/use-notifications";
import { RecoverySheet, SessionsRequirement, SignInSheet } from "../screens/AccountSheets";
import { createTranslator, deviceLocale } from "./i18n";
import { Messages, Settings } from "./icons";
import { NotificationBanners } from "./NotificationBanners";
import { SessionsNavigator, type SessionsStackParams } from "./SessionsNavigator";
import { SettingsNavigator, type SettingsStackParams } from "./SettingsNavigator";
import { themeFor } from "./theme";

// Both tabs stay accessible while signed out. Only Sessions has a protected stack.
const tabIcons = { sessions: Messages, settings: Settings };

type TabsParams = {
  sessions: NavigatorScreenParams<SessionsStackParams> | undefined;
  settings: NavigatorScreenParams<SettingsStackParams> | undefined;
};

const Tabs = createBottomTabNavigator<TabsParams>();

export function App() {
  const account = useAccount();
  // §7.2: a pinned language wins; `auto` follows the system.
  const locale = account.settings.language === "auto" ? deviceLocale() : account.settings.language;
  const t = useMemo(() => createTranslator(locale), [locale]);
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
  // Only a trusted phone with sharing on may hold a protected session view.
  const ready = account.view.gate.kind === "ready";
  const [signInOpen, setSignInOpen] = useState(false);
  const [recoveryOpen, setRecoveryOpen] = useState(false);
  const openSignIn = useCallback(() => { setRecoveryOpen(false); setSignInOpen(true); }, []);
  const openRecovery = useCallback(() => { setSignInOpen(false); setRecoveryOpen(true); }, []);
  const closeSheets = useCallback(() => { setSignInOpen(false); setRecoveryOpen(false); }, []);
  // §4: a completed sign-in returns to the surface it came from. The sheet
  // has no other way to know the account it was waiting for has arrived, so
  // without this it stays over the new account looking like nothing happened.
  useEffect(() => {
    if (signInOpen && account.view.signedIn) setSignInOpen(false);
  }, [signInOpen, account.view.signedIn]);

  // §6.1/§6.5: a tap on a banner is “查看”. There is no deep link (§8), so the
  // session opens through the Sessions stack when its Host is still listed;
  // otherwise the banner only goes away.
  const openBanner = useCallback((banner: ActiveNotification) => {
    notifications.dismiss(banner.id);
    const action = bannerAction(banner.target, hosts.hosts);
    if (ready && action.kind === "open" && navigationRef.isReady()) {
      navigationRef.navigate("sessions", {
        screen: "conversation",
        params: { deviceId: action.deviceId, sessionId: action.sessionId },
      });
    }
  }, [hosts.hosts, navigationRef, notifications, ready]);

  return (
    <SafeAreaProvider>
      <StatusBar barStyle={mode === "light" ? "dark-content" : "light-content"} />
      <SafeAreaView style={{ flex: 1, backgroundColor: p.background }} edges={["top", "left", "right"]}>
        {ready && <NotificationBanners banners={notifications.banners} onOpen={openBanner}
          onDismiss={notifications.dismiss} t={t} theme={theme} />}
        {/* Edge-to-edge keeps the window full height even with adjustResize. */}
        <KeyboardAvoidingView style={{ flex: 1 }} behavior="padding">
          <NavigationContainer ref={navigationRef} theme={navigationTheme}>
            <Tabs.Navigator initialRouteName="sessions" screenOptions={({ route }) => ({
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
                {({ navigation }) => ready ? <SessionsNavigator hosts={hosts} sharingEnabled={account.view.sharing.enabled}
                  onOpenSettings={() => navigation.navigate("settings")} onViewingChange={notifications.setViewing}
                  isFollowed={notifications.followed} onSetFollowed={notifications.setFollowed}
                  t={t} theme={theme} /> : (
                  <SessionsRequirement account={account} t={t} theme={theme} onOpenSignIn={openSignIn}
                    onOpenDevices={() => navigation.navigate("settings", { screen: "devices", initial: false })} />
                )}
              </Tabs.Screen>
              <Tabs.Screen name="settings" options={{ popToTopOnBlur: true }}>
                {({ navigation }) => <SettingsNavigator account={account} notifications={notifications}
                  t={t} theme={theme} onOpenSignIn={openSignIn} onOpenRecovery={openRecovery}
                  onOpenSessions={() => navigation.navigate("sessions")} onCheckConnection={hosts.refresh} />}
              </Tabs.Screen>
            </Tabs.Navigator>
          </NavigationContainer>
        </KeyboardAvoidingView>
        <SignInSheet account={account} t={t} theme={theme} visible={signInOpen} onClose={closeSheets}
          onRecover={openRecovery} />
        <RecoverySheet account={account} t={t} theme={theme} visible={recoveryOpen} onClose={closeSheets}
          onReset={openSignIn} />
      </SafeAreaView>
    </SafeAreaProvider>
  );
}
