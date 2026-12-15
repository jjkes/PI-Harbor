import { useFocusEffect } from "@react-navigation/native";
import { useCallback, useState } from "react";
import { ActivityIndicator, FlatList, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { ArrowLeft, ArrowUp, Bell, BellOff, Bot, Brain, Clock, Message, Refresh, Terminal } from "../app/icons";
import { radii, spacing, typography } from "../app/theme";
import { Button, Caption, EmptyState, IconButton, Notice } from "../app/ui";
import type { ConversationControls } from "../features/conversation/controls";
import { type ConversationLink, type ConversationView, watchConversation } from "../features/conversation/reader";
import { parseUnifiedDiff, type TranscriptEntry } from "../features/conversation/transcript";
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

function Entry({ entry, t, theme }: ScreenProps & { readonly entry: TranscriptEntry }) {
  const p = theme.palette;
  if (entry.kind === "error") {
    // Remote messages can contain operational details. Only display localized, known errors.
    const key = `errors.${entry.code}`;
    const copy = /^[A-Z0-9_]+$/.test(entry.code) ? t(key) : key;
    return <Notice theme={theme} tone="danger">{copy === key ? t("mobile.sessionError") : copy}</Notice>;
  }
  if (entry.kind === "body") {
    if (entry.role === "system") return <Notice theme={theme}>{entry.text}</Notice>;
    const user = entry.role === "user";
    return (
      <View style={user ? [styles.bubble, { backgroundColor: p.surfaceRaised }] : styles.reply}>
        <View style={styles.label}>
          {!user && <Bot size={18} color={p.textMuted} />}
          <Caption theme={theme}>{t(`search.${entry.role}`)}</Caption>
          {entry.origin !== null && (
            <Caption theme={theme}>{t("chat.turnOrigin", { device: entry.origin.label })}</Caption>
          )}
        </View>
        <Text selectable style={[typography.body, { color: p.textPrimary }]}>{entry.text}</Text>
      </View>
    );
  }
  const thinking = entry.kind === "thinking";
  const Icon = thinking ? Brain : Terminal;
  const failed = !thinking && entry.status === "failed";
  const label = thinking ? t("chat.thinking") : [entry.agentName, entry.name, t(entry.status === "running"
    ? "mobile.sessions.running" : failed ? "sessionCollaboration.statusFailed" : "sessionCollaboration.statusCompleted")]
    .filter(Boolean).join(" · ");
  const value = thinking ? entry.text : [entry.argsPreview, entry.outputTruncated
    ? `${entry.output ?? ""}…` : entry.output ?? entry.progress].filter(Boolean).join("\n");
  const color = failed ? p.danger : p.textSecondary;
  return (
    <View style={[styles.process, { borderColor: failed ? p.danger : p.border, backgroundColor: p.surface }]}>
      <View style={styles.label}>
        <Icon size={17} color={color} />
        <Text style={[typography.label, { color, flex: 1 }]}>{label}</Text>
      </View>
      {value ? <Text selectable style={[typography.caption, { color: p.textSecondary }, !thinking && styles.output]}>
        {value}
      </Text> : null}
      {!thinking && entry.diff !== null && (
        <View style={[styles.diff, { borderColor: p.border }]}>
          {parseUnifiedDiff(entry.diff).map((line, index) => (
            <Text
              key={`${index}:${line.kind}`}
              selectable
              style={[typography.caption, styles.diffLine, {
                color: line.kind === "add" ? p.success : line.kind === "del" ? p.danger : p.textSecondary,
                backgroundColor: line.kind === "add" ? p.successSurface : line.kind === "del" ? p.dangerSurface : "transparent",
              }]}
            >
              {line.text}
            </Text>
          ))}
        </View>
      )}
    </View>
  );
}

function Composer({ controls, t, theme }: ScreenProps & { controls: ConversationControls }) {
  const [focused, setFocused] = useState(false);
  const p = theme.palette;
  const action = t(controls.busy ? "chat.relayQueue" : "chat.send");
  return (
    <ScrollView style={styles.composer} contentContainerStyle={styles.composerBody} keyboardShouldPersistTaps="handled">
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
      {(controls.canStop || controls.canResume) && (
        <View style={styles.actions}>
          {controls.canStop && <Button theme={theme} variant="danger" label={t("backgroundTasks.stop")}
            disabled={controls.pending} onPress={controls.stop} />}
          {controls.canResume && <Button theme={theme} variant="secondary" label={t("chat.relayResume")}
            disabled={controls.pending} onPress={controls.resume} />}
        </View>
      )}
      <View style={[styles.inputBar, { borderColor: focused ? p.accent : p.border, backgroundColor: p.surface }]}>
        <TextInput accessibilityLabel={t("mobile.message")} placeholder={t("mobile.message")}
          placeholderTextColor={p.textMuted} value={controls.draft} multiline autoCorrect={false}
          onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
          editable={!controls.pending} onChangeText={controls.edit} style={[styles.input, { color: p.textPrimary }]} />
        <IconButton theme={theme} filled icon={controls.busy ? Clock : ArrowUp} label={action}
          disabled={!controls.canSend} loading={controls.pending} onPress={controls.send} />
      </View>
    </ScrollView>
  );
}

/** A-07 owns a focused conversation. Switching tabs leaves the Host link with its registry. */
export function ConversationScreen({ link, sessionId, hostId, hostLabel, onRefresh, onBack, onViewingChange, followed, onToggleFollowed, t, theme }: ConversationScreenProps) {
  const [attempt, retry] = useState(0);
  const [result, setResult] = useState<{ link: ConversationLink | null; sessionId: string; view: ConversationView }>();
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
      setResult(undefined);
      onViewingChange?.(null);
    };
  }, [attempt, hostId, link, onRefresh, onViewingChange, sessionId]));

  const view: ConversationView = result?.link === link && result.sessionId === sessionId
    ? result.view : { status: "loading" };
  const title = view.status === "ready" ? view.title : null;
  const controls = view.status === "ready" ? view.controls : null;
  const status = controls ? [
    t(controls.running ? "mobile.sessions.running" : "mobile.sessions.idle"),
    controls.queued || controls.held ? `${t("chat.queuedPrompts")}: ${controls.queued}` : null,
    controls.held ? t("chat.relayHeld") : null,
  ] : view.status === "ready" ? [t("team.readOnly")] : [];
  const subtitle = [hostLabel, ...status].filter(Boolean).join(" · ");
  const p = theme.palette;
  return (
    <View style={[styles.screen, { backgroundColor: p.background }]}>
      <View style={[styles.header, { borderColor: p.border }]}>
        <IconButton theme={theme} icon={ArrowLeft} label={t("mobile.sessions.back")} onPress={onBack} />
        <View style={{ flex: 1 }}>
          <Text accessibilityRole="header" style={[typography.subtitle, { color: p.textPrimary }]} numberOfLines={2}>
            {title || t("nav.conversation")}
          </Text>
          {subtitle ? <Caption theme={theme}>{subtitle}</Caption> : null}
        </View>
        {onToggleFollowed !== undefined && hostId !== undefined && (
          <IconButton theme={theme} role="switch" selected={followed === true} filled={followed === true}
            icon={followed === true ? Bell : BellOff} label={t("mobile.notifications.follow")}
            onPress={onToggleFollowed} />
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
        <FlatList<TranscriptEntry> style={{ flex: 1 }} contentContainerStyle={styles.list} data={view.transcript.entries}
          keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag"
          ListHeaderComponent={<PromptCards prompts={view.prompts} hostLabel={hostLabel} t={t} theme={theme} />}
          keyExtractor={entry => entry.id} renderItem={({ item }) => <Entry entry={item} t={t} theme={theme} />}
          ListEmptyComponent={view.prompts.approvals.length || view.prompts.inputs.length ? undefined : (
            <EmptyState theme={theme} icon={Message} title={t("activeSessions.previewEmpty")} />
          )} />
      )}
      {controls && <Composer controls={controls} t={t} theme={theme} />}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, alignSelf: "center", width: "100%", maxWidth: 760 },
  header: { flexDirection: "row", gap: spacing.sm, alignItems: "center", padding: spacing.sm,
    paddingRight: spacing.lg, borderBottomWidth: StyleSheet.hairlineWidth },
  loading: { marginTop: 40 },
  list: { padding: spacing.lg, gap: spacing.lg },
  bubble: { alignSelf: "flex-end", maxWidth: "90%", padding: spacing.md, gap: spacing.xs,
    borderRadius: radii.lg, borderBottomRightRadius: spacing.xs },
  reply: { gap: spacing.sm },
  label: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
  process: { borderLeftWidth: 3, borderRadius: radii.sm, padding: spacing.md, gap: spacing.sm },
  output: { fontFamily: "monospace" },
  diff: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radii.sm, paddingVertical: spacing.xs },
  diffLine: { fontFamily: "monospace", paddingHorizontal: spacing.xs },
  queued: { gap: spacing.xs },
  queuedRow: { flexDirection: "row", alignItems: "center", gap: spacing.sm, borderWidth: 1,
    borderRadius: radii.sm, paddingHorizontal: spacing.md, paddingVertical: spacing.xs },
  composer: { flexGrow: 0, maxHeight: "48%" },
  composerBody: { gap: spacing.sm, padding: spacing.md },
  actions: { flexDirection: "row", gap: spacing.sm, flexWrap: "wrap" },
  inputBar: { flexDirection: "row", gap: spacing.xs, alignItems: "flex-end", borderWidth: 1.5,
    borderRadius: 28, padding: spacing.xs, paddingLeft: spacing.lg },
  input: { flex: 1, minHeight: spacing.touchTarget, maxHeight: 128, paddingVertical: spacing.md, fontSize: 16 },
});
