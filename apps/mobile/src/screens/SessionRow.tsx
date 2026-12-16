import type { RacpSession } from "@pi-harbor/shared";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { Translate } from "../app/i18n";
import { Archive } from "../app/icons";
import { type Theme } from "../app/theme";

/*
 * Compact session row mirroring the desktop sidebar's proportions: a small
 * status dot, a 14px title, and a single 11px meta line with tiny status tags.
 * The row keeps a 48dp touch target without the old oversized card/list-row
 * padding so a phone screen shows many more conversations at once.
 */

export type SessionStatusPresentation = {
  readonly labelKey: string;
  readonly tone: "success" | "warning" | "danger" | "muted";
};

export const SESSION_STATUS_PRESENTATION: Readonly<Record<RacpSession["status"], SessionStatusPresentation>> = {
  waiting_permission: { labelKey: "mobile.sessions.waiting", tone: "warning" },
  running: { labelKey: "mobile.sessions.running", tone: "success" },
  idle: { labelKey: "mobile.sessions.idle", tone: "muted" },
  aborted: { labelKey: "mobile.sessions.ended", tone: "muted" },
  error: { labelKey: "sessionCollaboration.statusFailed", tone: "danger" },
};

export function sessionStatusKey(status: RacpSession["status"]): string {
  return SESSION_STATUS_PRESENTATION[status]?.labelKey ?? "mobile.sessions.idle";
}

export function sessionTimeLabel(updatedAt: string): string {
  const parsed = Date.parse(updatedAt);
  if (!Number.isFinite(parsed)) return "";
  return new Date(parsed).toLocaleString(undefined, {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  });
}

export function CompactSessionRow({
  session, meta, onPress, onArchive, archiveLabel, archiveBusy, theme, t,
}: {
  readonly session: RacpSession;
  readonly meta?: string;
  readonly onPress: () => void;
  readonly onArchive?: () => void;
  readonly archiveLabel?: string;
  readonly archiveBusy?: boolean;
  readonly theme: Theme;
  readonly t: Translate;
}) {
  const p = theme.palette;
  const status = SESSION_STATUS_PRESENTATION[session.status] ?? SESSION_STATUS_PRESENTATION.idle;
  const color = status.tone === "muted" ? p.textMuted : p[status.tone];
  const surface = status.tone === "muted" ? p.surfaceRaised : p[`${status.tone}Surface`];
  const title = session.title || t("nav.conversation");
  const time = sessionTimeLabel(session.updatedAt);
  const secondary = [meta, time].filter(Boolean).join(" · ");
  return (
    <View style={styles.container}>
      <Pressable accessibilityRole="button" accessibilityLabel={title} accessibilityHint={secondary || undefined}
        onPress={onPress} style={({ pressed }) => [styles.row, { backgroundColor: pressed ? p.surfaceRaised : "transparent" }]}>
        <View style={[styles.dot, { backgroundColor: status.tone === "muted" ? p.textMuted : color }]} />
        <View style={styles.body}>
          <Text numberOfLines={1} style={[styles.title, { color: p.textPrimary }]}>{title}</Text>
          <View style={styles.metaRow}>
            <View style={[styles.tag, { backgroundColor: surface }]}>
              <Text style={[styles.tagText, { color }]}>{t(status.labelKey)}</Text>
            </View>
            {secondary ? (
              <Text numberOfLines={1} style={[styles.meta, { color: p.textMuted }]}>{secondary}</Text>
            ) : null}
          </View>
        </View>
      </Pressable>
      {onArchive ? (
        <Pressable accessibilityRole="button" accessibilityLabel={archiveLabel ?? t("nav.archiveTask")}
          disabled={archiveBusy} onPress={onArchive} hitSlop={8}
          style={({ pressed }) => [styles.archive, { opacity: archiveBusy ? 0.38 : pressed ? 0.6 : 1 }]}>
          <Archive size={15} color={p.textMuted} />
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flexDirection: "row", alignItems: "center", minHeight: 48 },
  row: {
    flex: 1, flexDirection: "row", alignItems: "center", gap: 8,
    minHeight: 48, paddingVertical: 5, paddingHorizontal: 6, borderRadius: 6,
  },
  dot: { width: 7, height: 7, borderRadius: 4, flexShrink: 0 },
  body: { flex: 1, gap: 1 },
  title: { fontSize: 14, lineHeight: 19, fontWeight: "600" },
  metaRow: { flexDirection: "row", alignItems: "center", gap: 5, overflow: "hidden" },
  tag: { borderRadius: 4, paddingHorizontal: 4, paddingVertical: 1, flexShrink: 0 },
  tagText: { fontSize: 10, lineHeight: 12, fontWeight: "600" },
  meta: { fontSize: 11, lineHeight: 14, flexShrink: 1 },
  archive: { width: 32, height: 32, alignItems: "center", justifyContent: "center", flexShrink: 0 },
});
