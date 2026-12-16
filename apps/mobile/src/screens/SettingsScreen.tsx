import { type AppLanguageSetting, listedLocales, localeInfo } from "@pi-harbor/i18n";
import { relayErrorDetail } from "@pi-harbor/relay-client/account";
import { useState } from "react";
import { Alert, Pressable, StyleSheet, Switch, Text, View } from "react-native";
import { version } from "../../app.json";
import { deviceLocale } from "../app/i18n";
import { Bell, CircleUserRound, Smartphone } from "../app/icons";
import { radii, spacing, typography } from "../app/theme";
import { Button, Caption, GroupHeading, Heading, ListRow, Notice, ReadOnlyRow, Screen } from "../app/ui";
import type { ThemePreference } from "../features/account/settings";
import type { AccountController } from "../features/account/use-account";
import { SignOutAction } from "./SignOutAction";
import type { ScreenProps } from "./types";

/*
 * Settings is always available (pairing design 2026-12-15 §3): appearance,
 * language, the notification presentation preferences and the app version
 * information are local and survive a sign-out, an account change and a failed
 * startup. Only the sharing switch and sign-out belong to an account.
 */

export type SettingsScreenProps = ScreenProps & {
  readonly account: AccountController;
  readonly onOpenSignIn?: () => void;
  readonly onOpenRecovery?: () => void;
  readonly onOpenDevices: () => void;
  readonly onOpenNotifications: () => void;
};

const choices = ["system", "light", "dark"] as const;
const labels: Record<ThemePreference, string> = {
  system: "settings.themeSystem", light: "settings.themeLight", dark: "settings.themeDark",
};
type Preference = "sharing" | "theme" | "language";

export function SettingsScreen({
  account, t, theme, onOpenSignIn, onOpenRecovery, onOpenDevices, onOpenNotifications,
}: SettingsScreenProps) {
  const { view } = account;
  const p = theme.palette;
  const [saving, setSaving] = useState<Preference | null>(null);
  const [failed, setFailed] = useState<Preference | null>(null);
  const [failedDetail, setFailedDetail] = useState<string | null>(null);
  const disabled = account.busy || saving !== null;
  const divider = [styles.section, { borderColor: p.border }];
  // §7.2: shipped locales keep their native names; `auto` follows the phone.
  const languages: readonly { id: AppLanguageSetting; label: string }[] = [
    { id: "auto", label: t("settings.languageAuto") },
    ...listedLocales().map(locale => ({ id: locale.id, label: locale.nativeName })),
  ];

  async function save(key: Preference, action: () => Promise<void>) {
    if (disabled) return;
    setSaving(key);
    setFailed(null);
    setFailedDetail(null);
    try {
      await action();
    } catch (error) {
      // Keep the last saved value and show why the save did not complete.
      setFailed(key);
      setFailedDetail(relayErrorDetail(error));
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

      {!view.signedIn && (
        <View style={styles.actions}>
          {onOpenSignIn && <Button theme={theme} label={t("mobile.account.signInAction")} onPress={onOpenSignIn} />}
          {onOpenRecovery && <Button theme={theme} variant="secondary" label={t("mobile.recovery.title")}
            onPress={onOpenRecovery} />}
        </View>
      )}

      <View style={divider}>
        <View style={styles.switchRow}>
          <Text style={[typography.subtitle, { flex: 1, color: p.textPrimary }]}>{t("mobile.account.sharing")}</Text>
          <Switch accessibilityLabel={t("mobile.account.sharing")} style={{ minHeight: spacing.touchTarget }}
            disabled={!view.sharing.available || disabled} value={view.sharing.enabled} onValueChange={toggleSharing}
            trackColor={{ true: p.success, false: p.border }} thumbColor={p.surface} />
        </View>
        <Caption theme={theme}>{t("mobile.account.sharingDetail")}</Caption>
        {failed === "sharing" && <Notice theme={theme} tone="danger">{t("settings.account.errors.generic")}</Notice>}
      </View>

      <View style={divider}>
        <ListRow theme={theme} title={t("mobile.nav.devices")} icon={Smartphone} onPress={onOpenDevices} />
        <ListRow theme={theme} title={t("mobile.nav.notifications")} icon={Bell} onPress={onOpenNotifications} />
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

      <View style={divider}>
        <GroupHeading theme={theme}>{t("settings.language")}</GroupHeading>
        <Caption theme={theme}>{t("settings.languageAutoDesc", { state: localeInfo(deviceLocale()).nativeName })}</Caption>
        <View style={[styles.themes, { backgroundColor: p.surfaceRaised }]}>
          {languages.map(option => {
            const selected = account.settings.language === option.id;
            return (
              <Pressable key={option.id} accessibilityRole="radio" accessibilityState={{ checked: selected, disabled }}
                accessibilityLabel={option.label} disabled={disabled || selected}
                style={({ pressed }) => [styles.choice, { backgroundColor: selected ? p.accent : pressed ? p.border : "transparent" }]}
                onPress={() => void save("language", () => account.setLanguage(option.id))}>
                <Text style={[typography.label, { color: selected ? p.accentText : p.textSecondary, textAlign: "center" }]}>
                  {option.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
        {failed === "language" && <Notice theme={theme} tone="danger">{t("settings.account.errors.generic")}</Notice>}
      </View>

      {/* §3: a preference that could not be sealed says so instead of pretending it was saved. */}
      {(failed !== null || !account.storageUsable) && <Notice theme={theme}>{t("mobile.settings.notSaved")}</Notice>}
      {failed !== null && failedDetail && <Caption theme={theme}>{failedDetail}</Caption>}
      {account.failureKey && <Notice theme={theme} tone="danger">{t(account.failureKey)}</Notice>}
      {account.failureDetail && <Caption theme={theme}>{account.failureDetail}</Caption>}

      <View style={divider}>
        <ReadOnlyRow theme={theme} label={t("mobile.settings.appVersion")} value={version} />
      </View>
      {view.signedIn && <SignOutAction account={account} theme={theme} t={t} disabled={disabled} />}
    </Screen>
  );
}

const styles = StyleSheet.create({
  identity: { flexDirection: "row", alignItems: "center", gap: spacing.md, paddingVertical: spacing.md },
  copy: { flex: 1, gap: spacing.xs },
  actions: { gap: spacing.sm },
  section: { borderTopWidth: StyleSheet.hairlineWidth, gap: spacing.sm, paddingVertical: spacing.md },
  switchRow: { flexDirection: "row", alignItems: "center", gap: spacing.md },
  themes: { flexDirection: "row", flexWrap: "wrap", padding: spacing.xs, gap: spacing.xs, borderRadius: radii.md },
  choice: { flexGrow: 1, flexBasis: "auto", justifyContent: "center", minHeight: spacing.touchTarget,
    maxWidth: "100%", padding: spacing.sm, borderRadius: radii.sm },
});
