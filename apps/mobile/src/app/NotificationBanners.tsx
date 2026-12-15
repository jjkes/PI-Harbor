import { Pressable, StyleSheet, Text, View } from "react-native";

import type { ActiveNotification } from "../features/notifications/center";
import { resolveCopy } from "../features/notifications/delivery";
import type { Translate } from "./i18n";
import { Bell, X } from "./icons";
import { radii, spacing, type Theme, typography } from "./theme";
import { IconButton } from "./ui";

/*
 * §6.1 in-app banners: what the notification center decided to show while the
 * app is in the foreground on another screen. The list, its cap and the
 * watched-session rule come from `features/notifications/banners.ts`; this file
 * only draws them.
 *
 * §6.5 keeps v1 to “查看/关闭”: tapping the banner opens the session, the close
 * button revokes it. There is deliberately no allow/deny shortcut — approving
 * needs the full arguments on the card.
 */

export type NotificationBannersProps = {
  readonly banners: readonly ActiveNotification[];
  /** The user tapped a banner; the app dismisses it and opens what it can (§8: no deep link). */
  readonly onOpen: (banner: ActiveNotification) => void;
  readonly onDismiss: (id: string) => void;
  readonly t: Translate;
  readonly theme: Theme;
};

export function NotificationBanners({ banners, onOpen, onDismiss, t, theme }: NotificationBannersProps) {
  if (banners.length === 0) return null;
  const p = theme.palette;
  return (
    <View style={[styles.stack, { backgroundColor: p.background }]}>
      {banners.map((banner) => {
        const copy = resolveCopy(t, banner.copy);
        return (
          <View key={banner.id} style={[styles.banner, { backgroundColor: p.surfaceRaised, borderColor: p.border }]}>
            <Pressable accessibilityRole="button" accessibilityLabel={`${copy.title}. ${copy.body}`}
              accessibilityHint={t("mobile.notifications.bannerView")} onPress={() => onOpen(banner)}
              style={({ pressed }) => [styles.body, { opacity: pressed ? 0.75 : 1 }]}>
              <Bell size={19} color={p.textSecondary} />
              <View style={styles.text}>
                <Text numberOfLines={1} style={[typography.label, { color: p.textPrimary }]}>{copy.title}</Text>
                <Text numberOfLines={2} style={[typography.caption, { color: p.textSecondary }]}>{copy.body}</Text>
              </View>
            </Pressable>
            <IconButton theme={theme} icon={X} label={`${t("mobile.notifications.bannerDismiss")}: ${copy.title}`}
              onPress={() => onDismiss(banner.id)} />
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  stack: { gap: spacing.xs, paddingHorizontal: spacing.sm, paddingVertical: spacing.xs },
  banner: {
    flexDirection: "row", alignItems: "center", gap: spacing.xs, borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.md, paddingLeft: spacing.md, paddingRight: spacing.xs,
  },
  body: {
    flex: 1, flexDirection: "row", alignItems: "center", gap: spacing.sm,
    minHeight: spacing.touchTarget, paddingVertical: spacing.sm,
  },
  text: { flex: 1, gap: spacing.xs },
});
