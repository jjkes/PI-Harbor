import type { RacpSession } from "@pi-harbor/shared";
import { useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import { ChevronDown, ChevronRight, CloudOff, Inbox, Messages, Monitor, Refresh } from "../app/icons";
import { radii, spacing, type Theme } from "../app/theme";
import { Caption, EmptyState, Heading, IconButton, Notice, Screen } from "../app/ui";
import type { HostSessions } from "../features/hosts/connections";
import { SessionTree } from "./SessionTree";
import type { ScreenProps } from "./types";

export type TaskViewScreenProps = ScreenProps & {
  readonly hosts: readonly HostSessions[];
  readonly refreshing?: boolean;
  readonly isManageable: (deviceId: string) => boolean;
  readonly onBackToSessions: () => void;
  readonly onRefresh: () => Promise<void>;
  readonly onOpenSession: (deviceId: string, sessionId: string) => void;
  readonly onNewSession?: (deviceId: string, projectId: string, workspaceId?: string) => void;
  readonly onNewWorkspace?: (deviceId: string, projectId: string) => void;
  readonly onArchiveSession?: (deviceId: string, session: RacpSession) => void;
};

function HostSection({
  host, managementAvailable, onOpenSession, onNewSession, onNewWorkspace, onArchiveSession, theme, t,
}: {
  readonly host: HostSessions;
  readonly managementAvailable: boolean;
  readonly onOpenSession: (sessionId: string) => void;
  readonly onNewSession?: (projectId: string, workspaceId?: string) => void;
  readonly onNewWorkspace?: (projectId: string) => void;
  readonly onArchiveSession?: (session: RacpSession) => void;
  readonly theme: Theme;
  readonly t: ScreenProps["t"];
}) {
  const [folded, setFolded] = useState(false);
  const p = theme.palette;
  const online = host.target.online && host.state !== "error";
  const problem = host.failureKey ?? (host.state === "error" ? "mobile.hosts.unreachable" : null);
  const loading = !problem && host.state !== "connected";
  const hasTree = host.sessions.some((session) => session.archived !== true) ||
    (host.projects?.length ?? 0) > 0;
  return (
    <View style={{ gap: spacing.xs }}>
      <Pressable accessibilityRole="button" accessibilityLabel={host.target.label}
        accessibilityState={{ expanded: !folded }} onPress={() => setFolded((value) => !value)}
        style={styles.hostHeader}>
        {folded ? <ChevronRight size={15} color={p.textMuted} /> : <ChevronDown size={15} color={p.textMuted} />}
        {online ? <Monitor size={17} color={p.textSecondary} strokeWidth={1.8} />
          : <CloudOff size={17} color={p.textMuted} strokeWidth={1.8} />}
        <Text numberOfLines={1} style={[styles.hostLabel, { color: p.textPrimary }]}>{host.target.label}</Text>
        <Text style={[styles.hostMeta, { color: p.textMuted }]}>
          {t(problem ?? (!online ? "mobile.hosts.offline" : loading ? "common.loading" : "mobile.account.online"))}
        </Text>
      </Pressable>
      {!folded ? (
        <View style={{ gap: spacing.sm }}>
          {problem ? <Notice theme={theme} tone="danger">{t(problem)}</Notice> : null}
          {loading && !hasTree ? <ActivityIndicator color={p.accent} accessibilityLabel={t("common.loading")} /> : null}
          {online && !problem && !hasTree && !loading ? (
            <Caption theme={theme}>{t("mobile.sessions.empty")}</Caption>
          ) : null}
          {hasTree ? (
            <SessionTree host={host} managementAvailable={managementAvailable && online && !problem}
              onOpenSession={onOpenSession} onNewSession={onNewSession} onNewWorkspace={onNewWorkspace}
              onArchiveSession={onArchiveSession} theme={theme} t={t} />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

/**
 * The top-left toggle's "task view": every Host and its project/workspace tree
 * on one screen. It is hidden by default; the sessions view opens it from the
 * header toggle and this screen switches back the same way.
 */
export function TaskViewScreen({
  hosts, refreshing = false, isManageable, onBackToSessions, onRefresh, onOpenSession,
  onNewSession, onNewWorkspace, onArchiveSession, theme, t,
}: TaskViewScreenProps) {
  return (
    <Screen theme={theme}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: spacing.sm }}>
        <IconButton theme={theme} icon={Messages} label={t("mobile.nav.sessions")} onPress={onBackToSessions} />
        <View style={{ flex: 1 }}><Heading theme={theme}>{t("mobile.taskView.title")}</Heading></View>
        {hosts.length > 0 ? <IconButton theme={theme} icon={Refresh} label={t("mobile.refresh")}
          loading={refreshing} onPress={() => void onRefresh()} /> : null}
      </View>
      {!hosts.length && <EmptyState theme={theme} icon={Inbox} title={t("mobile.hosts.none")} />}
      {hosts.map((host) => (
        <HostSection key={host.target.deviceId} host={host}
          managementAvailable={isManageable(host.target.deviceId)}
          onOpenSession={(sessionId) => onOpenSession(host.target.deviceId, sessionId)}
          onNewSession={onNewSession ? (projectId, workspaceId) =>
            onNewSession(host.target.deviceId, projectId, workspaceId) : undefined}
          onNewWorkspace={onNewWorkspace ? (projectId) =>
            onNewWorkspace(host.target.deviceId, projectId) : undefined}
          onArchiveSession={onArchiveSession ? (session) =>
            onArchiveSession(host.target.deviceId, session) : undefined}
          theme={theme} t={t} />
      ))}
    </Screen>
  );
}

const styles = StyleSheet.create({
  hostHeader: {
    flexDirection: "row", alignItems: "center", gap: spacing.sm,
    minHeight: 42, paddingHorizontal: 4, borderRadius: radii.sm,
  },
  hostLabel: { flex: 1, fontSize: 14, lineHeight: 19, fontWeight: "700" },
  hostMeta: { fontSize: 11, lineHeight: 14, flexShrink: 0, maxWidth: "45%" },
});
