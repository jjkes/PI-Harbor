import { createNativeStackNavigator } from "@react-navigation/native-stack";
import { Pressable, Text } from "react-native";
import type { AccountController } from "../features/account/use-account";
import type { NotificationsController } from "../features/notifications/use-notifications";
import { DevicesScreen } from "../screens/DevicesScreen";
import { NotificationsScreen } from "../screens/NotificationsScreen";
import { SettingsScreen } from "../screens/SettingsScreen";
import type { ScreenProps } from "../screens/types";
import { ArrowLeft } from "./icons";
import { spacing, typography } from "./theme";

export type SettingsStackParams = {
  overview: undefined;
  devices: undefined;
  notifications: undefined;
};

const Stack = createNativeStackNavigator<SettingsStackParams>();

type SettingsNavigatorProps = ScreenProps & {
  readonly account: AccountController;
  readonly notifications: NotificationsController;
  readonly onOpenSignIn: () => void;
  readonly onOpenRecovery: () => void;
  readonly onOpenSessions: () => void;
  readonly onCheckConnection: () => Promise<void>;
};

export function SettingsNavigator({
  account, notifications, t, theme, onOpenSignIn, onOpenRecovery, onOpenSessions, onCheckConnection,
}: SettingsNavigatorProps) {
  const accountProps = { account, t, theme, onOpenSignIn, onOpenRecovery };
  const { palette } = theme;
  return (
    <Stack.Navigator initialRouteName="overview" screenOptions={{
      // Detail screens already draw their own titles inside the app's safe area.
      header: ({ navigation }) => (
        <Pressable accessibilityRole="button" accessibilityLabel={t("mobile.nav.settings")}
          onPress={() => navigation.goBack()}
          style={({ pressed }) => ({
            flexDirection: "row", alignItems: "center", gap: spacing.xs, paddingHorizontal: spacing.md,
            minHeight: spacing.touchTarget, backgroundColor: pressed ? palette.surfaceRaised : palette.background,
          })}>
          <ArrowLeft size={20} color={palette.accent} />
          <Text style={[typography.label, { color: palette.accent }]}>{t("mobile.nav.settings")}</Text>
        </Pressable>
      ),
    }}>
      <Stack.Screen name="overview" options={{ headerShown: false }}>
        {({ navigation }) => <SettingsScreen {...accountProps}
          onOpenDevices={() => navigation.navigate("devices")}
          onOpenNotifications={() => navigation.navigate("notifications")} />}
      </Stack.Screen>
      <Stack.Screen name="devices">
        {({ navigation }) => <DevicesScreen {...accountProps} onOpenSessions={onOpenSessions}
          onOpenSettings={() => navigation.popToTop()} onCheckConnection={onCheckConnection} />}
      </Stack.Screen>
      <Stack.Screen name="notifications">
        {() => <NotificationsScreen notifications={notifications} t={t} theme={theme} onOpenSignIn={onOpenSignIn} />}
      </Stack.Screen>
    </Stack.Navigator>
  );
}
