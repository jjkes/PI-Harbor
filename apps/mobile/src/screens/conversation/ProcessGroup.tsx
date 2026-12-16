import { useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";

import type { Translate } from "../../app/i18n";
import {
  Bot, Check, ChevronDown, ChevronRight, CircleAlert, CircleCheck, FileText, FolderOpen, Globe,
  Pencil, Search, Sparkles, Terminal, Wrench,
} from "../../app/icons";
import { spacing, type Theme, typography } from "../../app/theme";
import {
  type ConversationRow, type ThinkingEntry, type ToolEntry, processSegments,
} from "../../features/conversation/rows";
import {
  actionOf, delegationLifecycleKind, TOOL_LABEL_KEYS, TOOL_RUNNING_KEYS, type ToolAction,
} from "../../features/conversation/tool-display";
import { parseUnifiedDiff } from "../../features/conversation/transcript";
import { ImagePreview } from "./ImageViewer";
import { MarkdownBody } from "./MarkdownBody";

type ProcessRow = Extract<ConversationRow, { readonly kind: "process" }>;

function countLabel(t: Translate, base: string, count: number): string {
  return t(count === 1 ? base : `${base}_other`, { count });
}

function ActionIcon({ action, color }: { readonly action: ToolAction; readonly color: string }) {
  const props = { size: 16, color, strokeWidth: 1.8 };
  switch (action) {
    case "read": return <FileText {...props} />;
    case "list": return <FolderOpen {...props} />;
    case "search": return <Search {...props} />;
    case "write":
    case "edit": return <Pencil {...props} />;
    case "run": return <Terminal {...props} />;
    case "fetch": return <Globe {...props} />;
    case "delegate": return <Bot {...props} />;
    case "todo": return <Check {...props} />;
    default: return <Wrench {...props} />;
  }
}

function diffCounts(diff: string | null): { additions: number; deletions: number } | null {
  if (diff === null) return null;
  let additions = 0;
  let deletions = 0;
  for (const line of parseUnifiedDiff(diff)) {
    if (line.kind === "add") additions += 1;
    else if (line.kind === "del") deletions += 1;
  }
  return additions + deletions > 0 ? { additions, deletions } : null;
}

function CodeWell({ text, theme }: { readonly text: string; readonly theme: Theme }) {
  const p = theme.palette;
  return (
    <View style={[styles.well, { backgroundColor: p.surfaceRaised, borderColor: p.border }]}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false}>
        <Text selectable style={[styles.mono, { color: p.textSecondary }]}>{text}</Text>
      </ScrollView>
    </View>
  );
}

function DiffBlock({ diff, theme, t, truncated }: {
  readonly diff: string;
  readonly theme: Theme;
  readonly t: Translate;
  readonly truncated: boolean;
}) {
  const p = theme.palette;
  const lines = parseUnifiedDiff(diff);
  const visible = lines.slice(0, 300);
  const hidden = lines.length - visible.length;
  return (
    <View style={{ gap: spacing.xs }}>
      <View style={[styles.well, { backgroundColor: p.surfaceRaised, borderColor: p.border, padding: 0 }]}>
        <ScrollView horizontal showsHorizontalScrollIndicator={false}>
          <View style={{ paddingVertical: spacing.xs, minWidth: "100%" }}>
            {visible.map((line, index) => (
              <Text key={`${index}:${line.kind}`} selectable style={[styles.diffLine, {
                color: line.kind === "add" ? p.success : line.kind === "del" ? p.danger : p.textSecondary,
                backgroundColor: line.kind === "add" ? p.successSurface : line.kind === "del" ? p.dangerSurface : "transparent",
              }]}>{line.text}</Text>
            ))}
          </View>
        </ScrollView>
      </View>
      {hidden > 0 ? (
        <Text style={[typography.caption, { color: p.textMuted }]}>{t("chat.toolBlockMore", { count: hidden })}</Text>
      ) : null}
      {truncated ? <Text style={[typography.caption, { color: p.textMuted }]}>{t("chat.toolChipTruncated")}</Text> : null}
    </View>
  );
}

function Section({ label, theme, children }: {
  readonly label: string;
  readonly theme: Theme;
  readonly children: ReactNode;
}) {
  return (
    <View style={{ gap: spacing.xs }}>
      <Text style={[typography.caption, { color: theme.palette.textMuted, fontWeight: "600" }]}>{label}</Text>
      {children}
    </View>
  );
}

function ThinkingItem({ entry, theme, t }: {
  readonly entry: ThinkingEntry;
  readonly theme: Theme;
  readonly t: Translate;
}) {
  const [open, setOpen] = useState(false);
  const p = theme.palette;
  return (
    <View style={styles.item}>
      <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }}
        accessibilityLabel={open ? t("chat.thinkingHide") : t("chat.thinkingShow")}
        hitSlop={8} onPress={() => setOpen(!open)} style={styles.header}>
        <Sparkles size={16} color={p.accent} strokeWidth={1.8} />
        <Text style={[typography.label, { color: p.textSecondary }]} numberOfLines={1}>
          {t("chat.thinking")}
        </Text>
        {entry.agentName ? (
          <Text numberOfLines={1} style={[typography.caption, { color: p.textMuted, flex: 1 }]}>{entry.agentName}</Text>
        ) : <View style={{ flex: 1 }} />}
        {entry.streaming ? <ActivityIndicator size="small" color={p.textMuted} /> : null}
        {open ? <ChevronDown size={14} color={p.textMuted} /> : <ChevronRight size={14} color={p.textMuted} />}
      </Pressable>
      {open && entry.text.length > 0 ? (
        <View style={[styles.expanded, { borderColor: p.border }]}>
          <MarkdownBody text={entry.text} theme={theme} t={t} muted />
        </View>
      ) : null}
    </View>
  );
}

function ToolItem({ entry, depth, theme, t }: {
  readonly entry: ToolEntry;
  readonly depth: number;
  readonly theme: Theme;
  readonly t: Translate;
}) {
  const [open, setOpen] = useState(false);
  const p = theme.palette;
  const lifecycle = delegationLifecycleKind(entry.name);
  const action: ToolAction = lifecycle !== null ? "delegate" : actionOf(entry.name);
  const failed = entry.status === "failed";
  const running = entry.status === "running";
  const verb = lifecycle === "wait"
    ? t(running ? "chat.subagentWaiting" : "chat.subagentWaited")
    : lifecycle === "list"
      ? t(running ? "chat.subagentListing" : "chat.subagentListed")
      : lifecycle === "stop"
        ? t(running ? "chat.subagentStopping" : "chat.subagentStopped")
        : t(running ? TOOL_RUNNING_KEYS[action] : TOOL_LABEL_KEYS[action]);
  const summary = entry.summary || entry.argsPreview;
  const counts = diffCounts(entry.diff);
  const hasDetails = Boolean(entry.args.trim() || entry.output || entry.progress || entry.diff || entry.images.length);
  const color = failed ? p.danger : p.textSecondary;
  const header = (
    <>
      <ActionIcon action={action} color={failed ? p.danger : p.textMuted} />
      {depth > 0 && entry.agentName ? (
        <Text numberOfLines={1} style={[typography.caption, { color: p.textMuted, maxWidth: 72 }]}>
          {entry.agentName}
        </Text>
      ) : null}
      <Text style={[typography.label, { color: failed ? p.danger : p.textPrimary }]} numberOfLines={1}>{verb}</Text>
      {summary ? (
        <Text numberOfLines={1} style={[
          typography.caption,
          { color, flex: 1 },
          action === "run" || entry.filePath !== null ? styles.mono : null,
        ]}>{summary}</Text>
      ) : <View style={{ flex: 1 }} />}
      {running ? <ActivityIndicator size="small" color={p.textMuted} /> : null}
      {failed ? <CircleAlert size={15} color={p.danger} /> : null}
      {!running && !failed && counts ? (
        <Text style={[styles.counts, { color: p.success }]}>+{counts.additions}</Text>
      ) : null}
      {!running && !failed && counts && counts.deletions > 0 ? (
        <Text style={[styles.counts, { color: p.danger }]}>−{counts.deletions}</Text>
      ) : null}
      {!running && !failed && !counts ? <Check size={15} color={p.textMuted} /> : null}
      {hasDetails ? (open ? <ChevronDown size={14} color={p.textMuted} /> : <ChevronRight size={14} color={p.textMuted} />) : null}
    </>
  );
  return (
    <View style={[styles.item, depth > 0 ? { marginLeft: Math.min(depth, 3) * spacing.md } : null]}>
      {hasDetails ? (
        <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }}
          accessibilityLabel={`${verb} ${summary}`.trim()} hitSlop={8}
          onPress={() => setOpen(!open)} style={styles.header}>
          {header}
        </Pressable>
      ) : (
        <View style={styles.header}>{header}</View>
      )}
      {open ? (
        <View style={[styles.expanded, { borderColor: p.border }]}>
          {entry.progress ? (
            <Text selectable style={[typography.caption, { color: p.textMuted }]}>{entry.progress}</Text>
          ) : null}
          {entry.filePath && entry.filePath !== summary ? (
            <Text selectable numberOfLines={1} style={[styles.mono, typography.caption, { color: p.textSecondary }]}>{entry.filePath}</Text>
          ) : null}
          {entry.args.trim() ? (
            <Section label={t("chat.toolInput")} theme={theme}><CodeWell text={entry.args} theme={theme} /></Section>
          ) : null}
          {entry.output ? (
            <Section label={t("chat.toolOutput")} theme={theme}>
              <CodeWell text={entry.output} theme={theme} />
              {entry.outputTruncated ? (
                <Text style={[typography.caption, { color: p.textMuted }]}>{t("chat.toolChipTruncated")}</Text>
              ) : null}
            </Section>
          ) : null}
          {entry.images.length > 0 ? (
            <View style={styles.images}>
              {entry.images.map((image, index) => (
                <ImagePreview key={index} uri={image.dataUrl} label={image.name ?? t("chat.imagePreview.title")} theme={theme} t={t} />
              ))}
            </View>
          ) : null}
          {entry.diff ? (
            <Section label={t("chat.toolBlockDiff")} theme={theme}>
              <DiffBlock diff={entry.diff} theme={theme} t={t} truncated={entry.diffTruncated} />
            </Section>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

/**
 * One turn's execution process. The whole process starts folded (even while a
 * turn is active) and tool calls stay inside their own nested disclosure, so
 * the transcript never flattens tool rows or reasoning into the answer list.
 * A user can hide a settled process again with the same header press.
 */
export function ProcessGroup({ row, theme, t }: {
  readonly row: ProcessRow;
  readonly theme: Theme;
  readonly t: Translate;
}) {
  const [open, setOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const p = theme.palette;
  const label = row.failed ? t("chat.processFailed") : row.active ? t("chat.processRunning") : t("chat.processCompleted");
  const counts = [
    row.toolCount > 0 ? countLabel(t, "chat.processTools", row.toolCount) : null,
    row.thinkingCount > 0 ? countLabel(t, "chat.activityThinking", row.thinkingCount) : null,
  ].filter(Boolean).join(" · ");
  const color = row.failed ? p.danger : p.textSecondary;
  const segments = processSegments(row.entries);
  return (
    <View style={styles.process}>
      <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }}
        accessibilityLabel={counts ? `${label} · ${counts}` : label} hitSlop={8}
        onPress={() => setOpen(!open)} style={styles.processHeader}>
        {row.failed ? <CircleAlert size={16} color={p.danger} />
          : row.active ? <ActivityIndicator size="small" color={p.textMuted} />
          : <CircleCheck size={16} color={p.textMuted} />}
        <Text style={[typography.label, { color }]}>{label}</Text>
        {counts ? <Text numberOfLines={1} style={[typography.caption, { color: p.textMuted, flex: 1 }]}>{counts}</Text>
          : <View style={{ flex: 1 }} />}
        {open ? <ChevronDown size={14} color={p.textMuted} /> : <ChevronRight size={14} color={p.textMuted} />}
      </Pressable>
      {open ? (
        <View style={[styles.rail, { borderColor: p.border }]}>
          {segments.map((segment, index) => segment.kind === "thinking" ? (
            segment.entries.map((entry) => (
              <ThinkingItem key={entry.id} entry={entry} theme={theme} t={t} />
            ))
          ) : (
            <View key={`tools:${index}`} style={styles.toolGroup}>
              <Pressable accessibilityRole="button" accessibilityState={{ expanded: toolsOpen }}
                accessibilityLabel={countLabel(t, "chat.processTools", segment.items.length)} hitSlop={8}
                onPress={() => setToolsOpen(!toolsOpen)} style={styles.header}>
                <Wrench size={16} color={p.textMuted} strokeWidth={1.8} />
                <Text style={[typography.label, { color: p.textSecondary, flex: 1 }]} numberOfLines={1}>
                  {countLabel(t, "chat.processTools", segment.items.length)}
                </Text>
                {toolsOpen ? <ChevronDown size={14} color={p.textMuted} /> : <ChevronRight size={14} color={p.textMuted} />}
              </Pressable>
              {toolsOpen ? (
                <View style={[styles.toolList, { borderColor: p.border }]}>
                  {segment.items.map(({ entry, depth }) => (
                    <ToolItem key={entry.id} entry={entry} depth={depth} theme={theme} t={t} />
                  ))}
                </View>
              ) : null}
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  process: { gap: 2 },
  processHeader: { flexDirection: "row", alignItems: "center", gap: spacing.sm, minHeight: 36 },
  rail: { borderLeftWidth: 2, marginLeft: spacing.sm, paddingLeft: spacing.md, gap: 2 },
  item: { gap: 2 },
  nested: { marginLeft: spacing.md },
  toolGroup: { gap: 2 },
  toolList: { borderLeftWidth: StyleSheet.hairlineWidth, marginLeft: spacing.sm, paddingLeft: spacing.md, gap: 2 },
  header: { flexDirection: "row", alignItems: "center", gap: spacing.sm, minHeight: 36 },
  expanded: { borderLeftWidth: 1, marginLeft: spacing.sm, paddingLeft: spacing.md, paddingVertical: spacing.xs, gap: spacing.sm },
  well: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, padding: spacing.sm },
  mono: { fontFamily: "monospace", fontSize: 12, lineHeight: 18 },
  diffLine: { fontFamily: "monospace", fontSize: 12, lineHeight: 18, paddingHorizontal: spacing.sm },
  counts: { fontSize: 12, fontWeight: "600", fontVariant: ["tabular-nums"] },
  images: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm },
});
