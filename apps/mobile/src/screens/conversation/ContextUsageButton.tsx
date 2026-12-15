import { useState } from "react";
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { Circle, Svg } from "react-native-svg";

import type { Translate } from "../../app/i18n";
import { X } from "../../app/icons";
import { spacing, type Theme, typography } from "../../app/theme";
import { Caption, IconButton } from "../../app/ui";
import type { ContextUsageView } from "../../features/conversation/context-usage";
import { formatCompactTokenCount } from "../../features/conversation/usage";

const RING_SIZE = 30;
const RING_STROKE = 2.5;
const RING_RADIUS = (RING_SIZE - RING_STROKE) / 2;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

function Row({ label, value, theme }: { readonly label: string; readonly value: string; readonly theme: Theme }) {
  return (
    <View style={styles.row}>
      <Text style={[typography.label, { color: theme.palette.textSecondary, fontWeight: "400" }]}>{label}</Text>
      <Text style={[typography.label, { color: theme.palette.textPrimary, fontVariant: ["tabular-nums"] }]}>{value}</Text>
    </View>
  );
}

/** Context occupancy ring (no label) plus the detail sheet behind a tap. */
export function ContextUsageButton({ usage, theme, t }: {
  readonly usage: ContextUsageView | null;
  readonly theme: Theme;
  readonly t: Translate;
}) {
  const [open, setOpen] = useState(false);
  const p = theme.palette;
  const label = usage ? `${t("chat.usageContextLabel")} ${usage.usedPercent}%` : t("chat.usageContextLabel");
  const tone = usage && usage.remainingPercent <= 10 ? p.danger : usage && usage.remainingPercent <= 25 ? p.warning : p.accent;
  const ratio = usage ? Math.min(1, Math.max(0, usage.usedPercent / 100)) : 0;
  const close = () => setOpen(false);
  return (
    <>
      <Pressable accessibilityRole="button" accessibilityLabel={label} hitSlop={8} onPress={() => setOpen(true)}
        style={({ pressed }) => [styles.ring, { opacity: pressed ? 0.7 : 1 }]}>
        <Svg width={RING_SIZE} height={RING_SIZE}>
          <Circle cx={RING_SIZE / 2} cy={RING_SIZE / 2} r={RING_RADIUS}
            stroke={p.border} strokeWidth={RING_STROKE} fill="none" />
          {usage ? (
            <Circle cx={RING_SIZE / 2} cy={RING_SIZE / 2} r={RING_RADIUS}
              stroke={tone} strokeWidth={RING_STROKE} strokeLinecap="round" fill="none"
              strokeDasharray={`${RING_CIRCUMFERENCE} ${RING_CIRCUMFERENCE}`}
              strokeDashoffset={RING_CIRCUMFERENCE * (1 - ratio)}
              transform={`rotate(-90 ${RING_SIZE / 2} ${RING_SIZE / 2})`} />
          ) : null}
        </Svg>
      </Pressable>
      {open ? (
        <Modal visible transparent animationType="slide" onRequestClose={close}>
          <View style={styles.backdrop}>
            <Pressable style={styles.fill} accessibilityLabel={t("common.close")} onPress={close} />
            <View style={[styles.sheet, { backgroundColor: p.surface, borderColor: p.border }]}>
              <View style={styles.sheetHeader}>
                <Text accessibilityRole="header" style={[typography.subtitle, { color: p.textPrimary, flex: 1 }]}>
                  {t("chat.usageContextLabel")}
                </Text>
                <IconButton theme={theme} icon={X} label={t("common.close")} onPress={close} />
              </View>
              <ScrollView style={{ flexGrow: 0 }} contentContainerStyle={styles.sheetBody}>
                {usage === null ? (
                  <View style={{ paddingVertical: spacing.lg }}>
                    <Caption theme={theme}>{t("mobile.chat.contextNoUsage")}</Caption>
                  </View>
                ) : (
                  <>
                    <View style={{ gap: spacing.xs }}>
                      <View style={styles.percentRow}>
                        <Text style={[typography.title, { color: tone, fontVariant: ["tabular-nums"] }]}>
                          {`${usage.usedPercent}%`}
                        </Text>
                        <Caption theme={theme}>
                          {t("chat.usageContextTokens", {
                            used: formatCompactTokenCount(usage.usedTokens),
                            window: formatCompactTokenCount(usage.windowTokens),
                          })}
                        </Caption>
                      </View>
                      <View style={[styles.track, { backgroundColor: p.surfaceRaised }]}>
                        <View style={[styles.fillBar, {
                          width: `${Math.max(2, usage.usedPercent)}%`, backgroundColor: tone,
                        }]} />
                      </View>
                      <View style={styles.row}>
                        <Caption theme={theme}>{t("chat.usageContextSpent", { count: formatCompactTokenCount(usage.usedTokens) })}</Caption>
                        <Caption theme={theme}>{t("chat.usageContextLeft", { count: formatCompactTokenCount(usage.remainingTokens) })}</Caption>
                      </View>
                      {usage.modelLabel ? <Caption theme={theme}>{`${t("chat.model")}: ${usage.modelLabel}`}</Caption> : null}
                    </View>
                    <View style={{ gap: spacing.sm, marginTop: spacing.md }}>
                      <Text style={[typography.caption, { color: p.textMuted, fontWeight: "600" }]}>
                        {t("chat.usageProviderUsage")}
                      </Text>
                      <Row theme={theme} label={t("chat.usageInput")} value={formatCompactTokenCount(usage.usage.inputTokens)} />
                      <Row theme={theme} label={t("chat.usageOutput")} value={formatCompactTokenCount(usage.usage.outputTokens)} />
                      <Row theme={theme} label={t("chat.usageCacheRead")} value={formatCompactTokenCount(usage.usage.cacheReadTokens)} />
                      <Row theme={theme} label={t("chat.usageCacheWrite")} value={formatCompactTokenCount(usage.usage.cacheWriteTokens)} />
                      {usage.usage.reasoningTokens > 0 ? (
                        <Row theme={theme} label={t("chat.usageReasoning")} value={formatCompactTokenCount(usage.usage.reasoningTokens)} />
                      ) : null}
                    </View>
                  </>
                )}
              </ScrollView>
            </View>
          </View>
        </Modal>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  ring: {
    width: RING_SIZE + spacing.xs, height: RING_SIZE + spacing.xs,
    alignItems: "center", justifyContent: "center",
  },
  backdrop: { flex: 1, justifyContent: "flex-end", backgroundColor: "rgba(10, 12, 14, 0.38)" },
  fill: { position: "absolute", top: 0, left: 0, right: 0, bottom: 0 },
  sheet: {
    maxHeight: "82%", borderTopLeftRadius: 22, borderTopRightRadius: 22,
    borderTopWidth: StyleSheet.hairlineWidth, paddingBottom: spacing.xl, paddingHorizontal: spacing.lg,
  },
  sheetHeader: { flexDirection: "row", alignItems: "center", paddingTop: spacing.md, gap: spacing.sm },
  sheetBody: { paddingTop: spacing.sm, paddingBottom: spacing.xl },
  percentRow: { flexDirection: "row", alignItems: "baseline", gap: spacing.md, flexWrap: "wrap" },
  track: { height: 6, borderRadius: 999, overflow: "hidden" },
  fillBar: { height: "100%", borderRadius: 999 },
  row: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: spacing.md },
});
