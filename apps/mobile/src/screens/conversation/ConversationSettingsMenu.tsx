import { useRef, useState } from "react";
import { ActivityIndicator, Modal, PanResponder, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import type { Translate } from "../../app/i18n";
import {
  ArrowLeft, Bot, Check, ChevronRight, ListTree, type LucideIcon, ShieldCheck, Sparkles, X,
} from "../../app/icons";
import { radii, spacing, type Theme, typography } from "../../app/theme";
import { Button, Caption, IconButton, Notice } from "../../app/ui";
import type { AgentGraph } from "../../features/conversation/agent-graph";
import type { ConversationControls } from "../../features/conversation/controls";
import {
  type ConversationModel, currentModelOption, type ModelOption, modelDisplayName, modelPillLabel,
  thinkingLevelForSwitch, thinkingLevelLabelKey, thinkingMenuLevels,
} from "../../features/conversation/models";
import {
  type ConversationPermission, PERMISSION_LABEL_KEYS, PERMISSION_MODE_ORDER,
} from "../../features/conversation/permissions";
import type { ConversationTeam } from "../../features/conversation/team";
import type { ModelSelectionInput } from "../../features/hosts/host-link";
import { AgentGraphPanel } from "./AgentGraphPanel";
import { TeamPanel } from "./TeamPanel";

function groupsOf(options: readonly ModelOption[]): { id: string; name: string; models: ModelOption[] }[] {
  const groups: { id: string; name: string; models: ModelOption[] }[] = [];
  for (const option of options) {
    const existing = groups.find((group) => group.id === option.providerId);
    if (existing) existing.models.push(option);
    else groups.push({ id: option.providerId, name: option.providerName, models: [option] });
  }
  return groups;
}

function SectionTitle({ children, theme }: { readonly children: string; readonly theme: Theme }) {
  return (
    <Text style={[typography.caption, { color: theme.palette.textMuted, fontWeight: "600", letterSpacing: 0.2 }]}>
      {children}
    </Text>
  );
}

function SelectRow({
  label, selected, disabled, icon: Icon, onPress, theme,
}: {
  readonly label: string;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly icon?: LucideIcon;
  readonly onPress: () => void;
  readonly theme: Theme;
}) {
  const p = theme.palette;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label}
      accessibilityState={{ selected, disabled }} disabled={disabled} onPress={onPress}
      style={({ pressed }) => [styles.row, {
        backgroundColor: selected ? p.surfaceRaised : pressed ? p.surfaceRaised : "transparent",
        opacity: disabled ? 0.5 : 1,
      }]}>
      {Icon ? <Icon size={16} color={selected ? p.accent : p.textMuted} strokeWidth={1.8} /> : null}
      <Text numberOfLines={1} style={[typography.body, { color: p.textPrimary, flex: 1 }]}>{label}</Text>
      {selected ? <Check size={16} color={p.accent} /> : null}
    </Pressable>
  );
}

type MenuPanel = "menu" | "model" | "team" | "graph";

function ConversationSettingsPanel({
  onClose, model, permission, controls, team, graph, title, t, theme,
}: {
  readonly onClose: () => void;
  readonly model: ConversationModel;
  readonly permission: ConversationPermission;
  readonly controls: ConversationControls;
  readonly team: ConversationTeam | null;
  readonly graph: AgentGraph;
  readonly title: string;
  readonly t: Translate;
  readonly theme: Theme;
}) {
  const insets = useSafeAreaInsets();
  const [panel, setPanel] = useState<MenuPanel>("menu");
  const [providerId, setProviderId] = useState<string | null>(null);
  const panelRef = useRef(panel);
  panelRef.current = panel;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  // A right swipe mirrors the left swipe that opened the drawer: from the
  // model panel it folds back to the menu first, then the next one closes.
  const panResponder = useRef(PanResponder.create({
    onMoveShouldSetPanResponder: (_, gesture) =>
      gesture.dx > 30 && Math.abs(gesture.dx) > Math.abs(gesture.dy) * 1.5,
    onPanResponderRelease: (_, gesture) => {
      if (gesture.dx < 48) return;
      if (panelRef.current !== "menu") setPanel("menu");
      else onCloseRef.current();
    },
  })).current;

  const p = theme.palette;
  const currentOption = currentModelOption(model);
  const levels = thinkingMenuLevels(currentOption, model.current);
  const groups = groupsOf(model.options ?? []);
  const modelBlocked = !model.configurable || model.pending || controls.busy;
  const thinkingBlocked = modelBlocked;
  const permissionBlocked = !permission.configurable || permission.pending;
  const permissionCaption = permission.ceiling
    ? t("mobile.chat.permissionCeiling", { mode: t(PERMISSION_LABEL_KEYS[permission.ceiling]) })
    : undefined;
  const currentLabel = modelPillLabel(model);
  const modelRowLabel = currentLabel ?? (model.loading ? t("common.loading") : t("chat.model"));
  const currentProvider = model.current?.providerId ?? null;
  const knownProvider = providerId !== null && groups.some((group) => group.id === providerId);
  const shownProviderId = knownProvider
    ? providerId
    : currentProvider !== null && groups.some((group) => group.id === currentProvider)
      ? currentProvider
      : groups[0]?.id ?? null;
  const shownGroup = groups.find((group) => group.id === shownProviderId) ?? null;

  function dismiss(): void {
    if (panelRef.current !== "menu") setPanel("menu");
    else onClose();
  }

  const panelTitle = panel === "model"
    ? t("chat.model")
    : panel === "team"
      ? t("mobile.chat.teamMode")
      : panel === "graph"
        ? t("mobile.chat.agentGraph")
        : t("mobile.chat.settingsTitle");

  async function pickModel(option: ModelOption): Promise<void> {
    if (modelBlocked) return;
    const level = thinkingLevelForSwitch(option, model.current);
    const input: ModelSelectionInput = {
      providerId: option.providerId,
      modelId: option.modelId,
      ...(level === undefined ? {} : { thinkingLevel: level }),
    };
    await model.select(input);
  }

  function pickLevel(level: string): void {
    const current = model.current;
    if (thinkingBlocked || !current) return;
    void model.select({ providerId: current.providerId, modelId: current.modelId, thinkingLevel: level });
  }

  function openModelPanel(): void {
    setProviderId(null);
    setPanel("model");
  }

  return (
    <Modal visible transparent animationType="fade" onRequestClose={dismiss}>
      <View style={styles.backdrop}>
        <Pressable style={styles.fill}
          accessibilityLabel={panel !== "menu" ? t("mobile.sessions.back") : t("common.close")}
          onPress={dismiss} />
        <View style={[styles.panel, { backgroundColor: p.surface, borderColor: p.border }]} {...panResponder.panHandlers}>
          <View style={[styles.header, { borderColor: p.border, paddingTop: insets.top + spacing.xs }]}>
            {panel !== "menu" ? (
              <IconButton theme={theme} icon={ArrowLeft} label={t("mobile.sessions.back")}
                onPress={() => setPanel("menu")} />
            ) : null}
            <Text accessibilityRole="header" style={[typography.subtitle, { color: p.textPrimary, flex: 1 }]}>
              {panelTitle}
            </Text>
            <IconButton theme={theme} icon={X} label={t("common.close")} onPress={onClose} />
          </View>
          {panel === "menu" ? (
            <ScrollView style={{ flexGrow: 0 }} contentContainerStyle={[styles.body, { paddingBottom: insets.bottom + spacing.xl }]}
              keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
              <View style={styles.section}>
                <SectionTitle theme={theme}>{t("mobile.chat.agentSection")}</SectionTitle>
                <Pressable accessibilityRole="button" accessibilityLabel={t("mobile.chat.agentGraph")}
                  onPress={() => setPanel("graph")}
                  style={({ pressed }) => [styles.row, { backgroundColor: pressed ? p.surfaceRaised : "transparent" }]}>
                  <ListTree size={16} color={p.textMuted} strokeWidth={1.8} />
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text numberOfLines={1} style={[typography.body, { color: p.textPrimary }]}>
                      {t("mobile.chat.agentGraph")}
                    </Text>
                    <Text numberOfLines={1} style={[typography.caption, { color: p.textMuted }]}>
                      {graph.total > 0
                        ? t("mobile.chat.agentGraphSummary", { total: graph.total, running: graph.running })
                        : t("mobile.chat.agentGraphEmptyShort")}
                    </Text>
                  </View>
                  <ChevronRight size={16} color={p.textMuted} />
                </Pressable>
                {team !== null ? (
                  <Pressable accessibilityRole="button" accessibilityLabel={t("mobile.chat.teamMode")}
                    onPress={() => setPanel("team")}
                    style={({ pressed }) => [styles.row, { backgroundColor: pressed ? p.surfaceRaised : "transparent" }]}>
                    <Bot size={16} color={p.textMuted} strokeWidth={1.8} />
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text numberOfLines={1} style={[typography.body, { color: p.textPrimary }]}>
                        {t("mobile.chat.teamMode")}
                      </Text>
                      <Text numberOfLines={1} style={[typography.caption, { color: p.textMuted }]}>
                        {team.loading
                          ? t("common.loading")
                          : team.failed
                            ? t("mobile.chat.teamLoadFailed")
                            : team.enabled
                              ? t("mobile.chat.teamOnWithCount", { count: team.members.length })
                              : t("mobile.chat.teamOffWithCount", { count: team.members.length })}
                      </Text>
                    </View>
                    {team.pending ? <ActivityIndicator size="small" color={p.textMuted} /> : null}
                    <ChevronRight size={16} color={p.textMuted} />
                  </Pressable>
                ) : null}
              </View>

              <View style={styles.section}>
                <SectionTitle theme={theme}>{t("chat.model")}</SectionTitle>
                {model.configurable ? (
                  <Pressable accessibilityRole="button" accessibilityLabel={`${t("chat.model")}: ${modelRowLabel}`}
                    onPress={openModelPanel}
                    style={({ pressed }) => [styles.row, {
                      backgroundColor: pressed ? p.surfaceRaised : "transparent",
                    }]}>
                    <Text numberOfLines={1} style={[typography.body, { color: p.textPrimary, flex: 1 }]}>
                      {modelRowLabel}
                    </Text>
                    {model.pending ? <ActivityIndicator size="small" color={p.textMuted} /> : null}
                    <ChevronRight size={16} color={p.textMuted} />
                  </Pressable>
                ) : model.current !== null ? (
                  <Caption theme={theme}>
                    {modelDisplayName(currentOption ?? { label: null, modelId: model.current.modelId })}
                  </Caption>
                ) : null}
                {model.failed === "configure" ? (
                  <Notice theme={theme} tone="danger">{t("mobile.chat.modelChangeFailed")}</Notice>
                ) : null}
              </View>

              <View style={styles.section}>
                <SectionTitle theme={theme}>{t("chat.permissionMode")}</SectionTitle>
                {PERMISSION_MODE_ORDER.map((mode) => {
                  const allowed = permission.allowedModes.includes(mode);
                  return (
                    <SelectRow key={mode} theme={theme} icon={ShieldCheck}
                      label={t(PERMISSION_LABEL_KEYS[mode])} selected={permission.current === mode}
                      disabled={permissionBlocked || !allowed}
                      onPress={() => { void permission.select(mode); }} />
                  );
                })}
                {permissionCaption ? <Caption theme={theme}>{permissionCaption}</Caption> : null}
                {permission.failed ? (
                  <Notice theme={theme} tone="danger">{t("mobile.chat.permissionChangeFailed")}</Notice>
                ) : null}
              </View>
            </ScrollView>
          ) : panel === "team" && team !== null ? (
            <ScrollView style={{ flexGrow: 0 }} contentContainerStyle={[styles.body, { paddingBottom: insets.bottom + spacing.xl }]}
              keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
              <TeamPanel team={team} theme={theme} t={t} />
            </ScrollView>
          ) : panel === "graph" ? (
            <ScrollView style={{ flexGrow: 0 }} contentContainerStyle={[styles.body, { paddingBottom: insets.bottom + spacing.xl }]}
              keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
              <AgentGraphPanel graph={graph} teamEnabled={team?.enabled === true} sessionTitle={title}
                theme={theme} t={t} />
            </ScrollView>
          ) : (
            <ScrollView style={{ flexGrow: 0 }} contentContainerStyle={[styles.body, { paddingBottom: insets.bottom + spacing.xl }]}
              keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
              <View style={styles.section}>
                <SectionTitle theme={theme}>{t("chat.model")}</SectionTitle>
                {model.loading && model.options === null ? (
                  <View style={styles.loadingRow}>
                    <ActivityIndicator size="small" color={p.textSecondary} />
                    <Caption theme={theme}>{t("common.loading")}</Caption>
                  </View>
                ) : null}
                {model.failed === "load" && model.options === null ? (
                  <>
                    <Notice theme={theme} tone="danger">{t("mobile.chat.modelLoadFailed")}</Notice>
                    <Button theme={theme} variant="secondary" label={t("mobile.hosts.retry")}
                      onPress={() => { void model.load(); }} />
                  </>
                ) : null}
                {model.failed === "configure" ? (
                  <Notice theme={theme} tone="danger">{t("mobile.chat.modelChangeFailed")}</Notice>
                ) : null}
                {!model.configurable && model.current !== null ? (
                  <Caption theme={theme}>
                    {modelDisplayName(currentOption ?? { label: null, modelId: model.current.modelId })}
                  </Caption>
                ) : null}
                {model.options !== null && model.options.length === 0 ? (
                  <Caption theme={theme}>{t("chat.noModelResults")}</Caption>
                ) : null}
                {groups.length > 0 && shownGroup !== null ? (
                  <>
                    {groups.length > 1 ? (
                      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.providers}>
                        {groups.map((group) => {
                          const selected = group.id === shownGroup.id;
                          return (
                            <Pressable key={group.id} accessibilityRole="button" accessibilityLabel={group.name}
                              accessibilityState={{ selected }} onPress={() => setProviderId(group.id)}
                              style={({ pressed }) => [styles.providerChip, {
                                backgroundColor: selected ? p.accent : p.surfaceRaised,
                                opacity: pressed ? 0.8 : 1,
                              }]}>
                              <Text numberOfLines={1} style={[typography.label, {
                                color: selected ? p.accentText : p.textSecondary, fontWeight: "500",
                              }]}>{group.name}</Text>
                            </Pressable>
                          );
                        })}
                      </ScrollView>
                    ) : (
                      <Caption theme={theme}>{shownGroup.name}</Caption>
                    )}
                    {shownGroup.models.map((option) => {
                      const active = model.current?.providerId === option.providerId &&
                        model.current.modelId === option.modelId;
                      const name = modelDisplayName(option);
                      return (
                        <Pressable key={`${option.providerId}:${option.modelId}`} accessibilityRole="button"
                          accessibilityState={{ selected: active, disabled: modelBlocked }}
                          accessibilityLabel={name} disabled={modelBlocked}
                          onPress={() => { void pickModel(option); }}
                          style={({ pressed }) => [styles.row, {
                            backgroundColor: active ? p.surfaceRaised : pressed ? p.surfaceRaised : "transparent",
                            opacity: modelBlocked ? 0.5 : 1,
                          }]}>
                          <Text numberOfLines={1} style={[typography.body, { color: p.textPrimary, flex: 1 }]}>{name}</Text>
                          {option.reasoning ? <Sparkles size={13} color={p.textMuted} /> : null}
                          {active ? <Check size={16} color={p.accent} /> : null}
                        </Pressable>
                      );
                    })}
                  </>
                ) : null}
              </View>

              {currentOption !== null && levels.length > 0 ? (
                <View style={styles.section}>
                  <SectionTitle theme={theme}>{t("chat.reasoningLevel")}</SectionTitle>
                  <View style={styles.levels}>
                    {levels.map((level) => {
                      const selected = model.current?.thinkingLevel === level;
                      const labelKey = thinkingLevelLabelKey(level);
                      const levelLabel = labelKey ? t(labelKey) : level;
                      return (
                        <Pressable key={level} accessibilityRole="button"
                          accessibilityState={{ selected, disabled: thinkingBlocked }}
                          accessibilityLabel={`${t("chat.reasoningLevel")}: ${levelLabel}`}
                          disabled={thinkingBlocked} onPress={() => pickLevel(level)}
                          style={({ pressed }) => [styles.levelChip, {
                            backgroundColor: selected ? p.accent : p.surfaceRaised,
                            opacity: thinkingBlocked ? 0.5 : pressed ? 0.8 : 1,
                          }]}>
                          <Text style={[typography.label, {
                            color: selected ? p.accentText : p.textPrimary, fontWeight: "500",
                          }]}>{levelLabel}</Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              ) : null}
            </ScrollView>
          )}
        </View>
      </View>
    </Modal>
  );
}

/**
 * Half-screen conversation settings drawer. Everything that configures the
 * current session (model, thinking strength, permission mode) lives here
 * instead of crowding the composer; the Host still owns validation and the
 * relay ceiling. Model selection is a second-level panel like DSH Go's model
 * sheet: a provider is chosen first, only its models are listed below, and the
 * model's thinking ladder follows; dismissing the panel folds back to the menu.
 */
export function ConversationSettingsMenu({
  visible, onClose, model, permission, controls, team, graph, title, t, theme,
}: {
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly model: ConversationModel;
  readonly permission: ConversationPermission;
  readonly controls: ConversationControls;
  readonly team: ConversationTeam | null;
  readonly graph: AgentGraph;
  readonly title: string;
  readonly t: Translate;
  readonly theme: Theme;
}) {
  if (!visible) return null;
  return <ConversationSettingsPanel onClose={onClose} model={model} permission={permission}
    controls={controls} team={team} graph={graph} title={title} t={t} theme={theme} />;
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: "rgba(10, 12, 14, 0.38)" },
  fill: { position: "absolute", top: 0, left: 0, right: 0, bottom: 0 },
  panel: {
    position: "absolute", top: 0, right: 0, bottom: 0, width: "78%", maxWidth: 380,
    borderLeftWidth: StyleSheet.hairlineWidth,
    borderTopLeftRadius: 22, borderBottomLeftRadius: 22,
    overflow: "hidden",
  },
  header: {
    flexDirection: "row", alignItems: "center", gap: spacing.xs,
    paddingLeft: spacing.sm, paddingRight: spacing.xs, paddingBottom: spacing.xs,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  body: { padding: spacing.lg, paddingBottom: spacing.xl, gap: spacing.lg },
  section: { gap: spacing.xs },
  loadingRow: { flexDirection: "row", alignItems: "center", gap: spacing.sm, paddingVertical: spacing.sm },
  row: {
    flexDirection: "row", alignItems: "center", gap: spacing.sm, borderRadius: radii.md,
    minHeight: 44, paddingHorizontal: spacing.sm,
  },
  providers: { flexDirection: "row", gap: spacing.sm, paddingVertical: spacing.xs },
  providerChip: {
    borderRadius: 999, paddingHorizontal: spacing.md, minHeight: 34,
    alignItems: "center", justifyContent: "center",
  },
  levels: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm },
  levelChip: {
    borderRadius: 999, paddingHorizontal: spacing.md, minHeight: 34,
    alignItems: "center", justifyContent: "center",
  },
});
