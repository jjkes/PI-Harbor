import { useFocusEffect } from "@react-navigation/native";
import { useCallback, useState } from "react";
import { Alert, Pressable, StyleSheet, Switch, Text, View } from "react-native";
import { CircleUserRound, Monitor, Server, Smartphone } from "../app/icons";
import { radii, spacing, typography } from "../app/theme";
import { Caption, GroupHeading, Heading, ListRow, Notice, ReadOnlyRow, Screen } from "../app/ui";
import type { ThemePreference } from "../features/account/settings";
import type { AccountController } from "../features/account/use-account";
import { ControlCodePanel } from "./AccountGateScreen";
import { SignOutAction } from "./SignOutAction";
import type { ScreenProps } from "./types";

export type SettingsScreenProps = ScreenProps & { readonly account: AccountController };
const choices = ["system", "light", "dark"] as const;
const labels: Record<ThemePreference, string> = {
  system: "settings.themeSystem", light: "settings.themeLight", dark: "settings.themeDark",
};
type Preference = "sharing" | "theme";

export function SettingsScreen({ account, t, theme }: SettingsScreenProps) {
  const { view, leaveSettings } = account;
  const p = theme.palette;
  const [saving, setSaving] = useState<Preference | null>(null);
  const [failed, setFailed] = useState<Preference | null>(null);
  const disabled = account.busy || saving !== null;
  const divider = [styles.section, { borderColor: p.border }];
  useFocusEffect(useCallback(() => leaveSettings, [leaveSettings]));

  async function save(key: Preference, action: () => Promise<void>) {
    if (disabled) return;
    setSaving(key);
    setFailed(null);
    try {
      await action();
    } catch {
      // The native error can contain storage details. Keep the last saved value.
      setFailed(key);
    } finally {
      setSaving(null);
    }
  }

  function toggleSharing(next: boolean) {
    const apply = () => void save("sharing", () => account.setSharing(next));
    if (!next || !view.sharing.needsConfirmation) return apply();
    Alert.alert(t("mobile.account.sharingConfirmTitle"), t("mobile.account.sharingConfirmBody"), [
      { text: t("mobile.account.sharingConfirmLater"), style: "cancel" },
      { text: t("mobile.account.sharingConfirmAllow"), onPress: apply },
    ], { cancelable: true });
  }

  return (
    <Screen theme={theme}>
      <Heading theme={theme}>{t("mobile.nav.settings")}</Heading>
      <View style={styles.identity}>
        <CircleUserRound size={44} color={p.textSecondary} strokeWidth={1.5} />
        <View style={styles.copy}>
          <Text style={[typography.subtitle, { color: p.textPrimary }]} selectable>{view.email ?? view.deviceLabel}</Text>
          {view.ownFingerprint && <Caption theme={theme}>{t("mobile.account.fingerprint")} · {view.ownFingerprint}</Caption>}
        </View>
      </View>
      <View style={divider}>
        <View style={styles.switchRow}>
          <Text style={[typography.subtitle, { flex: 1, color: p.textPrimary }]}>{t("mobile.account.sharing")}</Text>
          <Switch accessibilityLabel={t("mobile.account.sharing")} style={{ minHeight: spacing.touchTarget }}
            disabled={!view.sharing.available || disabled} value={view.sharing.enabled} onValueChange={toggleSharing}
            trackColor={{ true: p.success, false: p.border }} thumbColor={p.surface} />
        </View>
        <Caption theme={theme}>{t("mobile.account.sharingDetail")}</Caption>
        {failed === "sharing" && <Notice theme={theme} tone="danger">{t("settings.account.errors.generic")}</Notice>}
        {view.gate.kind === "ready" && <ControlCodePanel account={account} t={t} theme={theme} />}
      </View>
      <View style={divider}>
        <GroupHeading theme={theme}>{t("mobile.account.devices")} · {view.devices.length}</GroupHeading>
        {!view.devices.length && <Caption theme={theme}>{t("mobile.account.noDevices")}</Caption>}
        {view.devices.map(device => {
          const presence = view.hosts.find(host => host.deviceId === device.deviceId);
          return <ListRow key={device.deviceId} theme={theme} icon={device.host ? Monitor : Smartphone}
            title={device.isSelf ? `${device.label} · ${t("mobile.account.deviceSelf")}` : device.label}
            detail={[
              device.host ? t("mobile.account.deviceHost") : device.platform,
              device.fingerprint,
              presence && t(presence.online ? "mobile.account.online" : "mobile.account.offline"),
            ].filter(Boolean).join(" · ")} />;
        })}
        <ReadOnlyRow theme={theme} icon={Server} label={t("mobile.settings.relayAddress")}
          value={view.relayAddress ?? t("mobile.relayNotConfigured")} hint={t("mobile.settings.relayFixed")} />
      </View>
      <View style={divider}>
        <GroupHeading theme={theme}>{t("settings.appearance")}</GroupHeading>
        <View style={[styles.themes, { backgroundColor: p.surfaceRaised }]}>
          {choices.map(choice => {
            const selected = account.settings.theme === choice;
            return (
              <Pressable key={choice} accessibilityRole="radio" accessibilityState={{ checked: selected, disabled }}
                accessibilityLabel={t(labels[choice])} disabled={disabled || selected}
                style={({ pressed }) => [styles.choice, { backgroundColor: selected ? p.accent : pressed ? p.border : "transparent" }]}
                onPress={() => void save("theme", () => account.setTheme(choice))}>
                <Text style={[typography.label, { color: selected ? p.accentText : p.textSecondary, textAlign: "center" }]}>
                  {t(labels[choice])}
                </Text>
              </Pressable>
            );
          })}
        </View>
        {failed === "theme" && <Notice theme={theme} tone="danger">{t("settings.account.errors.generic")}</Notice>}
      </View>
      {account.failureKey && <Notice theme={theme} tone="danger">{t(account.failureKey)}</Notice>}
      {view.sharing.available && <SignOutAction account={account} theme={theme} t={t} disabled={disabled} />}
    </Screen>
  );
}

const styles = StyleSheet.create({
  identity: { flexDirection: "row", alignItems: "center", gap: spacing.md, paddingVertical: spacing.md },
  copy: { flex: 1, gap: spacing.xs },
  section: { borderTopWidth: StyleSheet.hairlineWidth, gap: spacing.sm, paddingVertical: spacing.md },
  switchRow: { flexDirection: "row", alignItems: "center", gap: spacing.md },
  themes: { flexDirection: "row", flexWrap: "wrap", padding: spacing.xs, gap: spacing.xs, borderRadius: radii.md },
  choice: { flexGrow: 1, flexBasis: "auto", justifyContent: "center", minHeight: spacing.touchTarget,
    maxWidth: "100%", padding: spacing.sm, borderRadius: radii.sm },
});
