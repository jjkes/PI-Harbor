import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";

import type { Translate } from "../../app/i18n";
import { Bot, Refresh } from "../../app/icons";
import { radii, spacing, type Theme, typography } from "../../app/theme";
import { Button, Caption, Notice } from "../../app/ui";
import { thinkingLevelLabelKey } from "../../features/conversation/models";
import type { ConversationTeam } from "../../features/conversation/team";

function MemberRow({ member, theme, t }: {
  readonly member: ConversationTeam["members"][number];
  readonly theme: Theme;
  readonly t: Translate;
}) {
  const p = theme.palette;
  const model = member.model ? `${member.model.providerId}/${member.model.modelId}` : null;
  const thinkingKey = member.thinkingLevel ? thinkingLevelLabelKey(member.thinkingLevel) : null;
  const thinking = thinkingKey ? t(thinkingKey) : member.thinkingLevel;
  const meta = [
    model,
    thinking,
    member.toolCount > 0 ? t("mobile.chat.teamMemberTools", { count: member.toolCount }) : null,
  ].filter(Boolean).join(" · ");
  return (
    <View style={styles.memberRow}>
      <View style={[styles.avatar, { backgroundColor: p.surfaceRaised, borderColor: p.border }]}>
        <Bot size={15} color={p.textSecondary} strokeWidth={1.8} />
      </View>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text numberOfLines={1} style={[typography.label, { color: p.textPrimary, fontWeight: "600" }]}>
          {member.agent}
        </Text>
        {meta ? (
          <Text numberOfLines={1} style={[typography.caption, { color: p.textMuted }]}>{meta}</Text>
        ) : null}
      </View>
      <View style={[styles.chip, { backgroundColor: member.enabled ? p.successSurface : p.surfaceRaised }]}>
        <Text style={[typography.caption, { color: member.enabled ? p.success : p.textMuted }]}>
          {member.enabled ? t("mobile.chat.teamOn") : t("team.memberOff")}
        </Text>
      </View>
    </View>
  );
}

function GateRow({ label, on, theme, t }: {
  readonly label: string;
  readonly on: boolean;
  readonly theme: Theme;
  readonly t: Translate;
}) {
  const p = theme.palette;
  return (
    <View style={styles.gateRow}>
      <Text style={[typography.label, { color: p.textPrimary, flex: 1 }]}>{label}</Text>
      <View style={[styles.chip, { backgroundColor: on ? p.accent : p.surfaceRaised }]}>
        <Text style={[typography.caption, { color: on ? p.accentText : p.textMuted }]}>
          {on ? t("mobile.chat.teamOn") : t("mobile.chat.teamOff")}
        </Text>
      </View>
    </View>
  );
}

/**
 * Team mode inside the conversation drawer: the roster and gates stay
 * read-only (Desktop owns member editing), while the mode itself can be
 * switched under the Host's optimistic revision.
 */
export function TeamPanel({ team, theme, t }: {
  readonly team: ConversationTeam;
  readonly theme: Theme;
  readonly t: Translate;
}) {
  const p = theme.palette;
  const loading = team.loading && team.members.length === 0;
  const loaded = !loading && !(team.failed && team.members.length === 0);
  const canToggle = loaded && !team.pending;
  return (
    <View style={styles.panel}>
      <Pressable accessibilityRole="switch" accessibilityLabel={t("mobile.chat.teamMode")}
        accessibilityState={{ checked: team.enabled, disabled: !canToggle }}
        disabled={!canToggle} onPress={() => { void team.toggle(); }}
        style={[styles.toggleRow, {
          backgroundColor: p.surfaceRaised, borderColor: p.border, opacity: canToggle ? 1 : 0.65,
        }]}>
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={[typography.label, { color: p.textPrimary, fontWeight: "600" }]}>
            {t("mobile.chat.teamMode")}
          </Text>
          <Text style={[typography.caption, { color: p.textSecondary }]}>
            {t("mobile.chat.teamModeHint")}
          </Text>
        </View>
        {team.pending ? <ActivityIndicator size="small" color={p.textMuted} /> : (
          <View style={[styles.chip, { backgroundColor: team.enabled ? p.accent : p.surface, borderColor: p.border, borderWidth: StyleSheet.hairlineWidth }]}>
            <Text style={[typography.caption, { color: team.enabled ? p.accentText : p.textSecondary, fontWeight: "600" }]}>
              {team.enabled ? t("mobile.chat.teamOn") : t("mobile.chat.teamOff")}
            </Text>
          </View>
        )}
      </Pressable>

      {loading ? (
        <View style={styles.loadingRow}>
          <ActivityIndicator size="small" color={p.textMuted} />
          <Caption theme={theme}>{t("common.loading")}</Caption>
        </View>
      ) : null}

      {team.failed && team.members.length === 0 ? (
        <>
          <Notice theme={theme} tone="danger">{t("mobile.chat.teamLoadFailed")}</Notice>
          <Button theme={theme} variant="secondary" icon={Refresh} label={t("mobile.hosts.retry")}
            onPress={() => { void team.load(); }} />
        </>
      ) : null}
      {team.failed && team.members.length > 0 ? (
        <Notice theme={theme} tone="danger">{t("mobile.chat.teamToggleFailed")}</Notice>
      ) : null}

      {team.members.length > 0 ? (
        <View style={styles.section}>
          <Text style={[typography.caption, { color: p.textMuted, fontWeight: "600" }]}>
            {t("mobile.chat.teamMembers")} · {team.members.length}
          </Text>
          <View style={[styles.card, { borderColor: p.border, backgroundColor: p.surface }]}>
            {team.members.map((member) => (
              <MemberRow key={member.agent} member={member} theme={theme} t={t} />
            ))}
          </View>
        </View>
      ) : loaded ? (
        <Caption theme={theme}>{t("mobile.chat.teamMembersEmpty")}</Caption>
      ) : null}

      {loaded ? (
        <View style={styles.section}>
          <Text style={[typography.caption, { color: p.textMuted, fontWeight: "600" }]}>
            {t("mobile.chat.teamGates")}
          </Text>
          <View style={[styles.card, { borderColor: p.border, backgroundColor: p.surface }]}>
            <GateRow label={t("team.reviewGate")} on={team.reviewGate} theme={theme} t={t} />
            <GateRow label={t("team.qaGate")} on={team.qaGate} theme={theme} t={t} />
          </View>
          <Caption theme={theme}>{t("team.gateHint")}</Caption>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  panel: { gap: spacing.md },
  toggleRow: {
    flexDirection: "row", alignItems: "center", gap: spacing.sm,
    borderWidth: StyleSheet.hairlineWidth, borderRadius: radii.md,
    padding: spacing.md, minHeight: 60,
  },
  loadingRow: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
  section: { gap: spacing.xs },
  card: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radii.md, overflow: "hidden" },
  memberRow: {
    flexDirection: "row", alignItems: "center", gap: spacing.sm,
    paddingHorizontal: spacing.md, paddingVertical: spacing.sm, minHeight: 48,
  },
  avatar: {
    width: 30, height: 30, borderRadius: 15, borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center", justifyContent: "center",
  },
  chip: { borderRadius: 999, paddingHorizontal: spacing.sm, paddingVertical: 2 },
  gateRow: {
    flexDirection: "row", alignItems: "center", gap: spacing.sm,
    paddingHorizontal: spacing.md, paddingVertical: spacing.sm, minHeight: 44,
  },
});
