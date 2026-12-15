import { useFocusEffect } from "@react-navigation/native";
import { useCallback } from "react";
import { Pressable, StyleSheet, Switch, Text, View } from "react-native";
import { Bell, Clock, Monitor, ShieldCheck } from "../app/icons";
import { radii, spacing, typography } from "../app/theme";
import { Button, Caption, GroupHeading, Heading, ListRow, Notice, Screen } from "../app/ui";
import type { ApprovalNotificationScope } from "../features/notifications/preferences";
import type { ChecklistItem } from "../features/notifications/view-model";
import type { NotificationsController } from "../features/notifications/use-notifications";
import type { ScreenProps } from "./types";

/*
 * A-12 (android app design §7.1): the background connection switch, the
 * permission checklist, the reminder switches and whether each computer
 * supports background notifications (§6.3).
 *
 * The screen only picks components: every state it draws comes from
 * `features/notifications/view-model.ts`, so the rules (what starts the
 * service, what counts as missing, when a computer is marked unsupported) are
 * tested in Node rather than here.
 */

export type NotificationsScreenProps = ScreenProps & {
  readonly notifications: NotificationsController;
  /** §3: the local switches work while signed out; the account row offers sign-in. */
  readonly onOpenSignIn?: () => void;
};

const SCOPE_OPTIONS: readonly { readonly value: ApprovalNotificationScope; readonly key: string }[] = [
  { value: "all", key: "mobile.notifications.approvalsAll" },
  { value: "mine", key: "mobile.notifications.approvalsMine" },
];

function checklistIcon(id: ChecklistItem["id"]) {
  switch (id) {
    case "account":
      return ShieldCheck;
    case "keepConnected":
      return Bell;
    case "notifications":
      return Bell;
    case "battery":
      return Clock;
  }
}

export function NotificationsScreen({ notifications, t, theme, onOpenSignIn }: NotificationsScreenProps) {
  const { view, busy, failureKey } = notifications;
  const p = theme.palette;
  const disabled = busy;
  const divider = [styles.section, { borderColor: p.border }];
  useFocusEffect(useCallback(() => {
    // The user may have changed the permission in system settings.
    void notifications.refresh();
  }, [notifications]));

  function act(item: ChecklistItem) {
    if (item.action === "fixNotifications") void notifications.fixNotifications();
    else if (item.action === "openSettings") void notifications.openSystemSettings();
  }

  return (
    <Screen theme={theme}>
      <Heading theme={theme}>{t("mobile.nav.notifications")}</Heading>

      {/* §3: the switches below are local and work while signed out. */}
      {!view.service.conditions.signedIn && onOpenSignIn !== undefined && (
        <Button theme={theme} label={t("mobile.account.signInAction")} onPress={onOpenSignIn} />
      )}

      <View style={divider}>
        <View style={styles.switchRow}>
          <Text style={[typography.subtitle, { flex: 1, color: p.textPrimary }]}>
            {t("mobile.notifications.backgroundConnection")}
          </Text>
          <Switch
            accessibilityLabel={t("mobile.notifications.backgroundConnection")}
            style={{ minHeight: spacing.touchTarget }}
            disabled={disabled}
            value={view.service.keepConnected}
            onValueChange={(next) => void notifications.setKeepConnected(next)}
            trackColor={{ true: p.success, false: p.border }}
            thumbColor={p.surface}
          />
        </View>
        <Caption theme={theme}>{t("mobile.notifications.backgroundConnectionDetail")}</Caption>
        <ListRow
          theme={theme}
          icon={Bell}
          title={t(view.service.status.titleKey, view.service.status.titleVars)}
          detail={t("mobile.notifications.backgroundConnection")}
          tone={view.service.state === "connected" ? "success" : undefined}
        />
        {view.service.state !== "off" && (
          <Button theme={theme} variant="secondary" label={t("mobile.notifications.pauseBackground")}
            disabled={disabled} onPress={() => void notifications.setKeepConnected(false)} />
        )}
      </View>

      <View style={divider}>
        <GroupHeading theme={theme}>{t("mobile.notifications.checklist")}</GroupHeading>
        {view.checklist.map((item) => (
          <View key={item.id} style={styles.check}>
            <ListRow
              theme={theme}
              icon={checklistIcon(item.id)}
              title={t(item.titleKey)}
              detail={t(item.detailKey)}
              tone={item.ok ? "success" : "warning"}
            />
            {item.action !== null && (
              <Button theme={theme} variant="secondary" label={t("mobile.notifications.openSettings")}
                disabled={disabled} onPress={() => act(item)} />
            )}
          </View>
        ))}
      </View>

      <View style={divider}>
        <GroupHeading theme={theme}>{t("mobile.notifications.reminders")}</GroupHeading>
        <Text style={[typography.label, { color: p.textPrimary }]}>{t("mobile.notifications.approvalScope")}</Text>
        <View style={[styles.choices, { backgroundColor: p.surfaceRaised }]}>
          {SCOPE_OPTIONS.map((option) => {
            const selected = view.preferences.approvalScope === option.value;
            return (
              <Pressable
                key={option.value}
                accessibilityRole="radio"
                accessibilityState={{ checked: selected, disabled }}
                accessibilityLabel={t(option.key)}
                disabled={disabled || selected}
                style={({ pressed }) => [styles.choice, {
                  backgroundColor: selected ? p.accent : pressed ? p.border : "transparent",
                }]}
                onPress={() => void notifications.setApprovalScope(option.value)}
              >
                <Text style={[typography.label, { color: selected ? p.accentText : p.textSecondary, textAlign: "center" }]}>
                  {t(option.key)}
                </Text>
              </Pressable>
            );
          })}
        </View>
        <View style={styles.switchRow}>
          <Text style={[typography.subtitle, { flex: 1, color: p.textPrimary }]}>
            {t("mobile.notifications.lockScreenContent")}
          </Text>
          <Switch
            accessibilityLabel={t("mobile.notifications.lockScreenContent")}
            style={{ minHeight: spacing.touchTarget }}
            disabled={disabled}
            value={view.preferences.showOnLockScreen}
            onValueChange={(next) => void notifications.setShowOnLockScreen(next)}
            trackColor={{ true: p.success, false: p.border }}
            thumbColor={p.surface}
          />
        </View>
        <Caption theme={theme}>{t("mobile.notifications.lockScreenDetail")}</Caption>
      </View>

      <View style={divider}>
        <GroupHeading theme={theme}>{t("mobile.home.hosts")}</GroupHeading>
        {view.hosts.length === 0 && <Caption theme={theme}>{t("mobile.hosts.none")}</Caption>}
        {view.hosts.map((host) => (
          <ListRow
            key={host.deviceId}
            theme={theme}
            icon={Monitor}
            title={host.label}
            detail={t(host.online ? "mobile.account.online" : "mobile.account.offline")}
            tone={host.online ? "success" : undefined}
            meta={host.supportsBackgroundNotifications ? undefined : t("mobile.notifications.hostUnsupported")}
          />
        ))}
      </View>

      {failureKey !== null && (
        <Notice theme={theme} tone="danger">{t(failureKey)}</Notice>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  section: { borderTopWidth: StyleSheet.hairlineWidth, gap: spacing.sm, paddingVertical: spacing.md },
  switchRow: { flexDirection: "row", alignItems: "center", gap: spacing.md },
  check: { gap: spacing.xs },
  choices: { flexDirection: "row", flexWrap: "wrap", padding: spacing.xs, gap: spacing.xs, borderRadius: radii.md },
  choice: {
    flexGrow: 1, flexBasis: "auto", justifyContent: "center", minHeight: spacing.touchTarget,
    maxWidth: "100%", padding: spacing.sm, borderRadius: radii.sm,
  },
});
