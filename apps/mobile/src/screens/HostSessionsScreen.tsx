import type { RacpSession } from "@pi-harbor/shared";
import { useState } from "react";
import { ActivityIndicator, View } from "react-native";
import { ArrowLeft, Inbox, Refresh } from "../app/icons";
import { spacing } from "../app/theme";
import { Button, Caption, EmptyState, Heading, IconButton, Notice, Screen } from "../app/ui";
import type { HostSessions } from "../features/hosts/connections";
import { SessionTree } from "./SessionTree";
import type { ScreenProps } from "./types";

export type HostSessionsScreenProps = ScreenProps & {
  readonly host: HostSessions | null;
  readonly managementAvailable?: boolean;
  readonly onBack: () => void;
  readonly onOpenSession: (sessionId: string) => void;
  readonly onNewSession?: (projectId: string, workspaceId?: string) => void;
  readonly onNewWorkspace?: (projectId: string) => void;
  readonly onArchiveSession?: (session: RacpSession) => void;
  readonly onRetry: () => Promise<void>;
};

/**
 * A-05: one Host's sessions in the desktop sidebar hierarchy:
 * project/workspace folders → sessions. Project folders are collapsible,
 * default to the recent 10 sessions and load the rest on demand.
 */
export function HostSessionsScreen({
  host, managementAvailable = false, onBack, onOpenSession, onNewSession, onNewWorkspace,
  onArchiveSession, onRetry, t, theme,
}: HostSessionsScreenProps) {
  const [refreshing, setRefreshing] = useState(false);
  const p = theme.palette;
  const problem = !host?.target.online ? "mobile.hosts.offline"
    : host.failureKey ?? (host.state === "error" ? "mobile.hosts.unreachable" : null);
  const loading = !problem && (refreshing || host?.state !== "connected");
  const hasTree = (host?.sessions.some((session) => session.archived !== true) ?? false) ||
    (host?.projects?.length ?? 0) > 0;
  async function refresh() {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await onRetry();
    } finally {
      setRefreshing(false);
    }
  }
  return (
    <Screen theme={theme}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: spacing.sm }}>
        <IconButton theme={theme} label={t("mobile.sessions.back")} icon={ArrowLeft} onPress={onBack} />
        <View style={{ flex: 1 }}><Heading theme={theme}>{host?.target.label || t("mobile.nav.sessions")}</Heading></View>
        {!problem && <IconButton theme={theme} icon={Refresh} label={t("mobile.refresh")}
          loading={loading} onPress={refresh} />}
      </View>
      {problem && (
        <>
          <Notice theme={theme} tone="danger">{t(problem)}</Notice>
          <Caption theme={theme}>{t("mobile.hostHelp")}</Caption>
          <Button theme={theme} icon={Refresh} label={t("mobile.hosts.retry")} variant="secondary"
            loading={refreshing} onPress={refresh} />
        </>
      )}
      {host !== null && !hasTree && !problem && (loading ? <ActivityIndicator color={p.accent}
        accessibilityLabel={t("common.loading")} /> : <EmptyState theme={theme} icon={Inbox} title={t("mobile.sessions.empty")} />)}
      {host !== null && hasTree && (
        <SessionTree host={host} managementAvailable={managementAvailable && !problem}
          onOpenSession={onOpenSession} onNewSession={onNewSession} onNewWorkspace={onNewWorkspace}
          onArchiveSession={onArchiveSession} theme={theme} t={t} />
      )}
    </Screen>
  );
}
