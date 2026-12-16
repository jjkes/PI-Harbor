import { useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";

import type { Translate } from "../../app/i18n";
import {
  Bot, ChevronDown, ChevronRight, CircleAlert, CircleCheck, Sparkles, Wrench,
} from "../../app/icons";
import { radii, spacing, type Theme, typography } from "../../app/theme";
import type { AgentGraph, AgentNode, AgentNodeStatus, AgentToolActivity } from "../../features/conversation/agent-graph";
import { thinkingLevelLabelKey } from "../../features/conversation/models";
import {
  actionOf, TOOL_LABEL_KEYS, TOOL_RUNNING_KEYS,
} from "../../features/conversation/tool-display";

function statusKey(status: AgentNodeStatus): string {
  return status === "idle" ? "mobile.chat.agentStatusIdle" : `chat.subagentStatus.${status}`;
}

function statusTone(status: AgentNodeStatus, theme: Theme): { color: string; icon: "running" | "done" | "issue" | "muted" } {
  const p = theme.palette;
  if (status === "running" || status === "queued") return { color: p.accent, icon: "running" };
  if (status === "completed") return { color: p.success, icon: "done" };
  if (status === "failed" || status === "denied" || status === "timed_out") return { color: p.danger, icon: "issue" };
  return { color: p.textMuted, icon: "muted" };
}

function StatusMark({ status, theme }: { readonly status: AgentNodeStatus; readonly theme: Theme }) {
  const tone = statusTone(status, theme);
  if (tone.icon === "running") return <ActivityIndicator size="small" color={tone.color} />;
  if (tone.icon === "done") return <CircleCheck size={15} color={tone.color} />;
  if (tone.icon === "issue") return <CircleAlert size={15} color={tone.color} />;
  return <View style={[styles.mutedDot, { backgroundColor: tone.color }]} />;
}

function ToolActivityRow({ tool, theme, t }: {
  readonly tool: AgentToolActivity;
  readonly theme: Theme;
  readonly t: Translate;
}) {
  const p = theme.palette;
  const action = actionOf(tool.name);
  const verb = t(tool.status === "running" ? TOOL_RUNNING_KEYS[action] : TOOL_LABEL_KEYS[action]);
  const failed = tool.status === "failed";
  return (
    <View style={styles.toolRow}>
      <Wrench size={12} color={failed ? p.danger : p.textMuted} />
      <Text style={[typography.caption, { color: failed ? p.danger : p.textSecondary }]} numberOfLines={1}>
        {verb}
      </Text>
      {tool.summary ? (
        <Text style={[typography.caption, { color: p.textMuted, flex: 1 }]} numberOfLines={1}>
          {tool.summary}
        </Text>
      ) : <View style={{ flex: 1 }} />}
      {tool.status === "running" ? <ActivityIndicator size="small" color={p.textMuted} /> : null}
      {failed ? <CircleAlert size={12} color={p.danger} /> : null}
    </View>
  );
}

function AgentNodeCard({ node, theme, t }: {
  readonly node: AgentNode;
  readonly theme: Theme;
  readonly t: Translate;
}) {
  const [open, setOpen] = useState(false);
  const p = theme.palette;
  const statusLabel = t(statusKey(node.status));
  const title = node.agentName ?? t("chat.subagentUnnamed");
  const detail = node.description && node.description !== title ? node.description : null;
  const thinkingKey = node.thinkingLevel ? thinkingLevelLabelKey(node.thinkingLevel) : null;
  const thinking = thinkingKey ? t(thinkingKey) : node.thinkingLevel;
  const meta = [node.modelId, thinking].filter(Boolean).join(" · ");
  const counts = [
    node.toolCount > 0 ? t("mobile.chat.agentGraphToolCalls", { count: node.toolCount }) : null,
    node.children.length > 0 ? t("mobile.chat.agentGraphChildren", { count: node.children.length }) : null,
  ].filter(Boolean).join(" · ");
  const expandable = Boolean(node.task || node.tools.length > 0 || node.children.length > 0);
  const header = (
    <>
      <StatusMark status={node.status} theme={theme} />
      <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
        <Text numberOfLines={1} style={[typography.label, { color: p.textPrimary, fontWeight: "600" }]}>
          {title}
        </Text>
        {detail ? (
          <Text numberOfLines={2} style={[typography.caption, { color: p.textSecondary }]}>{detail}</Text>
        ) : null}
        <View style={styles.metaRow}>
          <Text style={[typography.caption, { color: statusTone(node.status, theme).color }]}>{statusLabel}</Text>
          {meta ? <Text numberOfLines={1} style={[typography.caption, { color: p.textMuted, flex: 1 }]}>{meta}</Text> : null}
          {counts ? <Text numberOfLines={1} style={[typography.caption, { color: p.textMuted }]}>{counts}</Text> : null}
        </View>
      </View>
      {expandable ? (open ? <ChevronDown size={14} color={p.textMuted} /> : <ChevronRight size={14} color={p.textMuted} />) : null}
    </>
  );
  return (
    <View style={styles.branch}>
      {expandable ? (
        <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }}
          accessibilityLabel={`${title} · ${statusLabel}`} hitSlop={6}
          onPress={() => setOpen(!open)} style={styles.nodeHeader}>
          {header}
        </Pressable>
      ) : (
        <View style={styles.nodeHeader}>{header}</View>
      )}
      {open ? (
        <View style={[styles.nodeDetail, { borderColor: p.border }]}>
          {node.task ? (
            <Text selectable style={[typography.caption, { color: p.textSecondary }]} numberOfLines={8}>
              {node.task}
            </Text>
          ) : null}
          {node.tools.length > 0 ? (
            <View style={styles.toolList}>
              {node.tools.map((tool) => <ToolActivityRow key={tool.id} tool={tool} theme={theme} t={t} />)}
            </View>
          ) : null}
          {node.children.length > 0 ? (
            <View style={[styles.children, { borderColor: p.border }]}>
              {node.children.map((child) => <AgentNodeCard key={child.id} node={child} theme={theme} t={t} />)}
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function SummaryPill({ text, color, theme }: { readonly text: string; readonly color?: string; readonly theme: Theme }) {
  const p = theme.palette;
  return (
    <View style={[styles.pill, { backgroundColor: p.surfaceRaised, borderColor: p.border }]}>
      <Text style={[typography.caption, { color: color ?? p.textSecondary }]}>{text}</Text>
    </View>
  );
}

/**
 * The session's agent call graph inside the conversation drawer. It keeps the
 * Desktop topology's root-and-branches reading, but fits a phone by collapsing
 * each delegate's task brief and nested tool rows behind its own row.
 */
export function AgentGraphPanel({ graph, teamEnabled, sessionTitle, theme, t }: {
  readonly graph: AgentGraph;
  readonly teamEnabled: boolean;
  readonly sessionTitle?: string;
  readonly theme: Theme;
  readonly t: Translate;
}) {
  const p = theme.palette;
  const root = graph.root;
  const emptyHint = teamEnabled
    ? t("mobile.chat.agentGraphEmptyTeam")
    : t("mobile.chat.agentGraphEmpty");
  return (
    <View style={styles.panel}>
      {graph.total > 0 ? (
        <View style={styles.summary}>
          <SummaryPill theme={theme} text={t("mobile.chat.agentGraphTotal", { count: graph.total })} />
          {graph.running > 0 ? <SummaryPill theme={theme} color={p.accent} text={t("mobile.chat.agentGraphRunning", { count: graph.running })} /> : null}
          {graph.completed > 0 ? <SummaryPill theme={theme} color={p.success} text={t("mobile.chat.agentGraphCompleted", { count: graph.completed })} /> : null}
          {graph.issues > 0 ? <SummaryPill theme={theme} color={p.danger} text={t("mobile.chat.agentGraphIssues", { count: graph.issues })} /> : null}
        </View>
      ) : null}
      <View style={[styles.rootCard, { backgroundColor: p.surfaceRaised, borderColor: p.border }]}>
        <StatusMark status={root.status} theme={theme} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={[typography.label, { color: p.textPrimary, fontWeight: "700" }]}>
            {t("chat.subagentCoordinator")}
          </Text>
          {sessionTitle ? (
            <Text numberOfLines={1} style={[typography.caption, { color: p.textMuted }]}>{sessionTitle}</Text>
          ) : null}
        </View>
        {graph.total > 0 ? (
          <Sparkles size={14} color={p.textMuted} />
        ) : null}
      </View>
      {graph.total === 0 ? (
        <View style={[styles.empty, { borderColor: p.border }]}>
          <Bot size={22} color={p.textMuted} strokeWidth={1.6} />
          <Text style={[typography.caption, { color: p.textSecondary, textAlign: "center" }]}>
            {emptyHint}
          </Text>
        </View>
      ) : (
        <View style={[styles.rootChildren, { borderColor: p.border }]}>
          {root.children.map((child) => (
            <AgentNodeCard key={child.id} node={child} theme={theme} t={t} />
          ))}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  panel: { gap: spacing.md },
  summary: { flexDirection: "row", flexWrap: "wrap", gap: spacing.xs },
  pill: {
    borderWidth: StyleSheet.hairlineWidth, borderRadius: 999,
    paddingHorizontal: spacing.md, paddingVertical: 3,
  },
  rootCard: {
    flexDirection: "row", alignItems: "center", gap: spacing.sm,
    borderWidth: StyleSheet.hairlineWidth, borderRadius: radii.md,
    paddingHorizontal: spacing.md, paddingVertical: spacing.sm,
  },
  rootChildren: {
    borderLeftWidth: 2, marginLeft: spacing.md, paddingLeft: spacing.md, gap: spacing.sm,
  },
  branch: { gap: spacing.xs },
  nodeHeader: { flexDirection: "row", alignItems: "flex-start", gap: spacing.sm, minHeight: 44 },
  metaRow: { flexDirection: "row", alignItems: "center", gap: spacing.xs, flexWrap: "wrap" },
  nodeDetail: {
    borderLeftWidth: StyleSheet.hairlineWidth, marginLeft: spacing.sm,
    paddingLeft: spacing.md, paddingVertical: spacing.xs, gap: spacing.sm,
  },
  toolList: { gap: 2 },
  toolRow: { flexDirection: "row", alignItems: "center", gap: spacing.xs, minHeight: 24 },
  children: { borderLeftWidth: 2, marginLeft: spacing.xs, paddingLeft: spacing.md, gap: spacing.sm },
  mutedDot: { width: 7, height: 7, borderRadius: 4, marginHorizontal: 4 },
  empty: {
    borderWidth: StyleSheet.hairlineWidth, borderStyle: "dashed", borderRadius: radii.md,
    padding: spacing.lg, alignItems: "center", gap: spacing.sm,
  },
});
