import { useFocusEffect } from "@react-navigation/native";
import { useCallback, useRef, useState } from "react";
import { ActivityIndicator, FlatList, PanResponder, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";

import { ArrowLeft, ArrowUp, Bell, BellOff, Message, Refresh, Settings, Square } from "../app/icons";
import { radii, spacing, typography } from "../app/theme";
import { Button, Caption, EmptyState, IconButton, Notice } from "../app/ui";
import { buildAgentGraph, emptyAgentGraph } from "../features/conversation/agent-graph";
import type { ConversationControls } from "../features/conversation/controls";
import { type ContextUsageView, contextUsageOf } from "../features/conversation/context-usage";
import type { ConversationModel } from "../features/conversation/models";
import type { ConversationPermission } from "../features/conversation/permissions";
import { type ConversationLink, type ConversationView, watchConversation } from "../features/conversation/reader";
import { type ConversationRow, conversationRows } from "../features/conversation/rows";
import type { ErrorEntry } from "../features/conversation/rows";
import { ChatMessageRow } from "./conversation/ChatMessage";
import { ContextUsageButton } from "./conversation/ContextUsageButton";
import { ConversationSettingsMenu } from "./conversation/ConversationSettingsMenu";
import { ProcessGroup } from "./conversation/ProcessGroup";
import { PromptCards } from "./PromptCards";
import type { ScreenProps } from "./types";

export type ConversationScreenProps = ScreenProps & {
  readonly link: ConversationLink | null;
  readonly sessionId: string;
  readonly hostId?: string;
  readonly hostLabel?: string;
  readonly onRefresh: () => Promise<void>;
  readonly onBack: () => void;
  /** Reports the conversation on screen, so a notification is suppressed while it is watched (§6.1). */
  readonly onViewingChange?: (viewing: { readonly hostId: string; readonly sessionId: string } | null) => void;
  /** §6.1: whether this phone's “关注” bell is on for this session. */
  readonly followed?: boolean;
  /** Turns that bell on or off; omitted when the Host is unknown, so no bell is drawn. */
  readonly onToggleFollowed?: () => void;
};

function ErrorRow({ entry, t, theme }: ScreenProps & { readonly entry: ErrorEntry }) {
  // Remote messages can contain operational details. Only display localized, known errors.
  const key = `errors.${entry.code}`;
  const copy = /^[A-Z0-9_]+$/.test(entry.code) ? t(key) : key;
  return <Notice theme={theme} tone="danger">{copy === key ? t("mobile.sessionError") : copy}</Notice>;
}

function Row({ row, t, theme, hostLabel }: ScreenProps & {
  readonly row: ConversationRow;
  readonly hostLabel?: string;
}) {
  if (row.kind === "body") return <ChatMessageRow entry={row.entry} theme={theme} t={t} hostLabel={hostLabel} />;
  if (row.kind === "process") return <ProcessGroup row={row} theme={theme} t={t} />;
  return <ErrorRow entry={row.entry} t={t} theme={theme} />;
}

function Composer({ controls, usage, t, theme }: ScreenProps & {
  readonly controls: ConversationControls;
  readonly usage: ContextUsageView | null;
}) {
  const [focused, setFocused] = useState(false);
  const p = theme.palette;
  const busySend = controls.busy;
  const action = t(busySend ? "chat.relayQueue" : "chat.send");
  const showStop = controls.canStop && controls.draft.trim().length === 0;
  return (
    <ScrollView style={[styles.composer, { borderColor: p.border }]} contentContainerStyle={styles.composerBody}
      keyboardShouldPersistTaps="handled">
      {controls.failed && <Notice theme={theme} tone="danger">{t("chat.relayFailed")}</Notice>}
      {controls.queuedTurnIds.length > 0 && (
        <View style={styles.queued}>
          {controls.queuedTurnIds.map((turnId, index) => (
            <View key={turnId} style={[styles.queuedRow, { backgroundColor: p.surface, borderColor: p.border }]}>
              <Text style={[typography.caption, { color: p.textSecondary, flex: 1 }]} numberOfLines={1}>
                {index === 0 ? t("chat.queuedPromptEmpty") : `${t("chat.queuedPromptEmpty")} ${index + 1}`}
              </Text>
              {controls.canPrioritize && (
                <Button theme={theme} variant="secondary" label={t("chat.sendNow")} disabled={controls.pending}
                  onPress={() => { void controls.prioritize(turnId); }} />
              )}
            </View>
          ))}
        </View>
      )}
      {controls.canResume && (
        <View style={styles.actions}>
          <Button theme={theme} variant="secondary" label={t("chat.relayResume")}
            disabled={controls.pending} onPress={controls.resume} />
        </View>
      )}
      <View style={[styles.inputBar, { borderColor: focused ? p.accent : p.border, backgroundColor: p.surface }]}>
        <TextInput accessibilityLabel={t("mobile.message")} placeholder={t("mobile.message")}
          placeholderTextColor={p.textMuted} value={controls.draft} multiline autoCorrect={false}
          onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
          editable={!controls.pending} onChangeText={controls.edit} style={[styles.input, { color: p.textPrimary }]} />
        <ContextUsageButton usage={usage} theme={theme} t={t} />
        {showStop ? (
          <IconButton theme={theme} filled icon={Square} label={t("chat.stopGenerating")}
            disabled={controls.pending} loading={controls.pending} onPress={controls.stop} />
        ) : (
          <IconButton theme={theme} filled icon={ArrowUp} label={action}
            disabled={!controls.canSend} loading={controls.pending} onPress={controls.send} />
        )}
      </View>
    </ScrollView>
  );
}

/** A-07 owns a focused conversation. Switching tabs leaves the Host link with its registry. */
export function ConversationScreen({ link, sessionId, hostId, hostLabel, onRefresh, onBack, onViewingChange, followed, onToggleFollowed, t, theme }: ConversationScreenProps) {
  const [attempt, retry] = useState(0);
  const [result, setResult] = useState<{ link: ConversationLink | null; sessionId: string; view: ConversationView }>();
  const [menuOpen, setMenuOpen] = useState(false);
  const panResponder = useRef<ReturnType<typeof PanResponder.create> | null>(null);
  if (panResponder.current === null) {
    panResponder.current = PanResponder.create({
      onMoveShouldSetPanResponder: (_, gesture) =>
        gesture.dx < -30 && Math.abs(gesture.dx) > Math.abs(gesture.dy) * 1.5,
      onMoveShouldSetPanResponderCapture: (_, gesture) =>
        gesture.dx < -30 && Math.abs(gesture.dx) > Math.abs(gesture.dy) * 1.5,
      onPanResponderRelease: (_, gesture) => {
        if (gesture.dx < -48) setMenuOpen(true);
      },
    });
  }
  useFocusEffect(useCallback(() => {
    let active = true;
    onViewingChange?.({ hostId: hostId ?? "", sessionId });
    let stop: (() => void) | undefined;
    const publish = (view: ConversationView) => {
      if (active) setResult({ link, sessionId, view });
    };
    function read() {
      if (active) stop = watchConversation(link, sessionId, publish);
    }
    if (attempt > 0 && link?.state !== "connected") {
      publish({ status: "loading" });
      void onRefresh().then(read, () => publish({ status: "offline" }));
    } else {
      read();
    }
    return () => {
      active = false;
      stop?.();
      setMenuOpen(false);
      setResult(undefined);
      onViewingChange?.(null);
    };
  }, [attempt, hostId, link, onRefresh, onViewingChange, sessionId]));

  const view: ConversationView = result?.link === link && result.sessionId === sessionId
    ? result.view : { status: "loading" };
  const title = view.status === "ready" ? view.title : null;
  const controls = view.status === "ready" ? view.controls : null;
  const model = view.status === "ready" ? view.model : null;
  const permission = view.status === "ready" ? view.permission : null;
  const usage = view.status === "ready" ? contextUsageOf(view.transcript.entries, view.model) : null;
  const status = controls ? [
    t(controls.running ? "mobile.sessions.running" : "mobile.sessions.idle"),
    controls.queued || controls.held ? `${t("chat.queuedPrompts")}: ${controls.queued}` : null,
    controls.held ? t("chat.relayHeld") : null,
  ] : view.status === "ready" ? [t("team.readOnly")] : [];
  const subtitle = [hostLabel, ...status].filter(Boolean).join(" · ");
  const p = theme.palette;
  const rows = view.status === "ready" ? conversationRows(view.transcript.entries) : [];
  const graph = view.status === "ready"
    ? buildAgentGraph(view.transcript.entries, { active: controls?.running === true })
    : emptyAgentGraph;
  const hasPrompts = view.status === "ready" && (
    view.prompts.approvals.length > 0 || view.prompts.inputs.length > 0 || view.prompts.notice !== null
  );
  return (
    <View style={[styles.screen, { backgroundColor: p.background }]} {...panResponder.current.panHandlers}>
      <View style={[styles.header, { borderColor: p.border }]}>
        <IconButton theme={theme} icon={ArrowLeft} label={t("mobile.sessions.back")} onPress={onBack} />
        <View style={{ flex: 1 }}>
          <Text accessibilityRole="header" style={[typography.subtitle, { color: p.textPrimary }]} numberOfLines={1}>
            {title || t("nav.conversation")}
          </Text>
          {subtitle ? <Caption theme={theme}>{subtitle}</Caption> : null}
        </View>
        {onToggleFollowed !== undefined && hostId !== undefined && (
          <IconButton theme={theme} role="switch" selected={followed === true} filled={followed === true}
            icon={followed === true ? Bell : BellOff} label={t("mobile.notifications.follow")}
            onPress={onToggleFollowed} />
        )}
        {controls !== null && (
          <IconButton theme={theme} icon={Settings} label={t("mobile.chat.settingsTitle")}
            onPress={() => setMenuOpen(true)} />
        )}
      </View>
      {view.status === "loading" && <ActivityIndicator style={styles.loading} accessibilityLabel={t("common.loading")} color={p.accent} />}
      {(view.status === "offline" || view.status === "failed") && (
        <ScrollView contentContainerStyle={styles.list}>
          <Notice theme={theme} tone="danger">
            {t(view.status === "offline" ? "mobile.hosts.unreachable" : "chat.sessionTranscriptEmpty")}
          </Notice>
          {view.status === "offline" && <Caption theme={theme}>{t("mobile.hostHelp")}</Caption>}
          <Button theme={theme} icon={Refresh} label={t("mobile.hosts.retry")} onPress={() => retry(value => value + 1)} />
        </ScrollView>
      )}
      {view.status === "ready" && (
        <FlatList<ConversationRow> style={{ flex: 1 }} contentContainerStyle={styles.list} data={rows}
          keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag"
          keyExtractor={row => row.id}
          renderItem={({ item }) => <Row row={item} t={t} theme={theme} hostLabel={hostLabel} />}
          ListEmptyComponent={view.prompts.approvals.length || view.prompts.inputs.length ? undefined : (
            <EmptyState theme={theme} icon={Message} title={t("activeSessions.previewEmpty")} />
          )} />
      )}
      {hasPrompts && view.status === "ready" && (
        <View style={[styles.promptDock, { backgroundColor: p.background, borderColor: p.border }]}>
          <ScrollView style={styles.promptScroll} contentContainerStyle={styles.promptDockBody}
            keyboardShouldPersistTaps="handled">
            <PromptCards prompts={view.prompts} permission={view.permission} hostLabel={hostLabel} t={t} theme={theme} />
          </ScrollView>
        </View>
      )}
      {controls && model && permission && (
        <Composer controls={controls} usage={usage} t={t} theme={theme} />
      )}
      {controls && model && permission && (
        <ConversationSettingsMenu visible={menuOpen} onClose={() => setMenuOpen(false)}
          model={model} permission={permission} controls={controls}
          team={view.status === "ready" ? view.team : null} graph={graph} title={title ?? ""}
          t={t} theme={theme} />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, alignSelf: "center", width: "100%", maxWidth: 760 },
  header: {
    flexDirection: "row", gap: spacing.sm, alignItems: "center", paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs, paddingRight: spacing.xs, borderBottomWidth: StyleSheet.hairlineWidth,
  },
  loading: { marginTop: 40 },
  list: { paddingHorizontal: spacing.lg, paddingTop: spacing.md, paddingBottom: spacing.xl, gap: spacing.lg },
  promptDock: { maxHeight: "42%", borderTopWidth: StyleSheet.hairlineWidth },
  promptScroll: { flexGrow: 0 },
  promptDockBody: { paddingHorizontal: spacing.lg, paddingTop: spacing.sm },
  composer: { flexGrow: 0, maxHeight: "42%", borderTopWidth: StyleSheet.hairlineWidth },
  composerBody: { gap: spacing.sm, paddingHorizontal: spacing.md, paddingTop: spacing.sm, paddingBottom: spacing.md },
  queued: { gap: spacing.xs },
  queuedRow: {
    flexDirection: "row", alignItems: "center", gap: spacing.sm, borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.md, paddingHorizontal: spacing.md, paddingVertical: spacing.xs,
  },
  actions: { flexDirection: "row", gap: spacing.sm, flexWrap: "wrap" },
  inputBar: {
    flexDirection: "row", gap: spacing.xs, alignItems: "flex-end", borderWidth: 1.5,
    borderRadius: 28, padding: spacing.xs, paddingLeft: spacing.lg,
  },
  input: { flex: 1, minHeight: spacing.touchTarget, maxHeight: 128, paddingVertical: spacing.md, fontSize: 16 },
});
