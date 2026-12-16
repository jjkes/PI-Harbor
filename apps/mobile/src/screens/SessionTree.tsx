import type { RacpSession } from "@pi-harbor/shared";
import { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { ChevronDown, ChevronRight, FolderOpen, FolderPlus, GitBranch, MessageSquarePlus } from "../app/icons";
import { radii, spacing, type Theme, typography } from "../app/theme";
import type { SessionTreeProps } from "./types";
import {
  PERMISSION_LABEL_KEYS, SESSION_MODE_LABEL_KEYS, taskProjectNodes, visibleProjectSessions,
} from "../features/hosts/home-model";
import { CompactSessionRow } from "./SessionRow";

/*
 * The desktop-style project → workspace → session tree. Shared by A-05 (one
 * Host) and the task view (all Hosts). Project folders default open, are
 * collapsible, show at most the recent 10 sessions per group, and expose
 * "new session"/"new workspace" actions when the Host negotiated `relayManage`.
 */

function SmallAction({ icon: Icon, label, onPress, theme }: {
  readonly icon: typeof FolderPlus;
  readonly label: string;
  readonly onPress: () => void;
  readonly theme: Theme;
}) {
  const p = theme.palette;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} hitSlop={7} onPress={onPress}
      style={({ pressed }) => [styles.action, { backgroundColor: pressed ? p.surfaceRaised : "transparent" }]}>
      <Icon size={16} color={p.textSecondary} strokeWidth={1.8} />
    </Pressable>
  );
}

export function SessionTree({
  host, managementAvailable, onOpenSession, onNewSession, onNewWorkspace, onArchiveSession, theme, t,
}: SessionTreeProps) {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const p = theme.palette;
  const nodes = taskProjectNodes(host.sessions, host.projects);
  const toggleCollapsed = (key: string) => setCollapsed((current) => {
    const next = new Set(current);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });
  const showAll = (key: string) => setExpanded((current) => new Set(current).add(key));

  function sessionRow(session: RacpSession) {
    const title = session.title || t("nav.conversation");
    const meta = `${t(SESSION_MODE_LABEL_KEYS[session.mode] ?? "mobile.sessions.modeAgent")} · ${
      t(PERMISSION_LABEL_KEYS[session.permissionMode] ?? "mobile.sessions.permissionAsk")}`;
    return (
      <CompactSessionRow key={session.id} session={session} meta={meta} theme={theme} t={t}
        onPress={() => onOpenSession(session.id)}
        onArchive={managementAvailable && onArchiveSession ? () => onArchiveSession(session) : undefined}
        archiveLabel={`${t("nav.archiveTask")}: ${title}`} />
    );
  }

  function sessionBatch(node: { readonly key: string; readonly sessions: readonly RacpSession[] }, indent = 0) {
    if (!node.sessions.length) return null;
    const { visible, hidden } = visibleProjectSessions(node, expanded.has(node.key));
    return (
      <View style={{ marginLeft: indent, gap: 0 }}>
        {visible.map(sessionRow)}
        {hidden > 0 ? (
          <Pressable accessibilityRole="button" accessibilityLabel={t("nav.loadMoreCount", { count: hidden })}
            hitSlop={8} onPress={() => showAll(node.key)}
            style={({ pressed }) => [styles.loadMore, { backgroundColor: pressed ? p.surfaceRaised : "transparent" }]}>
            <Text style={[typography.caption, { color: p.accent, fontWeight: "600" }]}>
              {t("nav.loadMoreCount", { count: hidden })}
            </Text>
          </Pressable>
        ) : null}
      </View>
    );
  }

  if (!nodes.length) return null;
  return (
    <View style={{ gap: spacing.xs }}>
      {nodes.map((project) => {
        const title = project.label ?? t("nav.hoverCardTemporarySpace");
        const folded = collapsed.has(project.key);
        const count = project.sessions.length + project.workspaces.reduce((sum, ws) => sum + ws.sessions.length, 0);
        const canCreate = managementAvailable && project.projectId !== null;
        return (
          <View key={project.key} style={{ gap: 2 }}>
            <View style={styles.projectHeader}>
              <Pressable accessibilityRole="button" accessibilityLabel={title}
                accessibilityState={{ expanded: !folded }} hitSlop={4}
                onPress={() => toggleCollapsed(project.key)} style={styles.projectTitle}>
                {folded ? <ChevronRight size={14} color={p.textMuted} /> : <ChevronDown size={14} color={p.textMuted} />}
                <FolderOpen size={16} color={p.textSecondary} strokeWidth={1.8} />
                <Text numberOfLines={1} style={[styles.projectLabel, { color: p.textPrimary }]}>{title}</Text>
                <Text style={[styles.count, { color: p.textMuted }]}>{count}</Text>
              </Pressable>
              {canCreate ? (
                <>
                  <SmallAction theme={theme} icon={MessageSquarePlus} label={`${t("projectWorkspace.newSession")}: ${title}`}
                    onPress={() => onNewSession?.(project.projectId!, undefined)} />
                  <SmallAction theme={theme} icon={FolderPlus} label={`${t("projectWorkspace.newWorkspace")}: ${title}`}
                    onPress={() => onNewWorkspace?.(project.projectId!)} />
                </>
              ) : null}
            </View>
            {!folded ? (
              <View style={{ marginLeft: spacing.sm, gap: 2 }}>
                {sessionBatch(project, 0)}
                {project.workspaces.map((workspace) => {
                  const workspaceFolded = collapsed.has(workspace.key);
                  const workspaceTitle = workspace.name;
                  return (
                    <View key={workspace.key} style={{ gap: 2 }}>
                      <View style={styles.workspaceHeader}>
                        <Pressable accessibilityRole="button" accessibilityLabel={workspaceTitle}
                          accessibilityState={{ expanded: !workspaceFolded }} hitSlop={6}
                          onPress={() => toggleCollapsed(workspace.key)} style={styles.workspaceTitle}>
                          {workspaceFolded ? <ChevronRight size={13} color={p.textMuted} /> : <ChevronDown size={13} color={p.textMuted} />}
                          <GitBranch size={14} color={p.textSecondary} strokeWidth={1.8} />
                          <Text numberOfLines={1} style={[styles.workspaceLabel, { color: p.textPrimary }]}>{workspaceTitle}</Text>
                          {workspace.branch ? (
                            <Text numberOfLines={1} style={[styles.branch, { color: p.textMuted }]}>{workspace.branch}</Text>
                          ) : null}
                        </Pressable>
                        {managementAvailable && project.projectId && workspace.workspaceId && workspace.status === "active" ? (
                          <SmallAction theme={theme} icon={MessageSquarePlus}
                            label={t("projectWorkspace.newSessionHere", { name: workspace.name })}
                            onPress={() => onNewSession?.(project.projectId!, workspace.workspaceId!)} />
                        ) : null}
                      </View>
                      {!workspaceFolded ? (
                        workspace.sessions.length ? sessionBatch(workspace, spacing.sm) : (
                          <Text style={[styles.emptyWorkspace, { color: p.textMuted, marginLeft: spacing.lg }]}>
                            {t("projectWorkspace.noSessions")}
                          </Text>
                        )
                      ) : null}
                    </View>
                  );
                })}
              </View>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  projectHeader: { flexDirection: "row", alignItems: "center", gap: 2, minHeight: 40 },
  projectTitle: {
    flex: 1, flexDirection: "row", alignItems: "center", gap: spacing.sm,
    minHeight: 40, paddingHorizontal: 4, borderRadius: radii.sm,
  },
  projectLabel: { flex: 1, fontSize: 14, lineHeight: 19, fontWeight: "600" },
  count: { fontSize: 11, lineHeight: 14, fontWeight: "600" },
  workspaceHeader: { flexDirection: "row", alignItems: "center", gap: 2, minHeight: 36 },
  workspaceTitle: {
    flex: 1, flexDirection: "row", alignItems: "center", gap: spacing.sm,
    minHeight: 36, paddingHorizontal: 4, borderRadius: radii.sm,
  },
  workspaceLabel: { flexShrink: 1, fontSize: 13, lineHeight: 18, fontWeight: "600" },
  branch: { flexShrink: 1, fontSize: 10, lineHeight: 13 },
  action: { width: 34, height: 34, alignItems: "center", justifyContent: "center", borderRadius: radii.sm },
  loadMore: { alignSelf: "flex-start", minHeight: 34, justifyContent: "center", paddingHorizontal: 6, borderRadius: radii.sm },
  emptyWorkspace: { fontSize: 11, lineHeight: 15 },
});
