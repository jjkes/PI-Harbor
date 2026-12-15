import { useState } from "react";
import { ActivityIndicator, View } from "react-native";
import { ArrowLeft, Inbox, Refresh } from "../app/icons";
import { spacing } from "../app/theme";
import { Button, Caption, EmptyState, GroupHeading, Heading, IconButton, Notice, Screen } from "../app/ui";
import type { HostSessions } from "../features/hosts/connections";
import { PERMISSION_LABEL_KEYS, SESSION_MODE_LABEL_KEYS, sessionGroups } from "../features/hosts/home-model";
import { SessionItem } from "./HomeScreen";
import type { ScreenProps } from "./types";

export type HostSessionsScreenProps = ScreenProps & {
  readonly host: HostSessions | null;
  readonly onBack: () => void;
  readonly onOpenSession: (sessionId: string) => void;
  readonly onRetry: () => Promise<void>;
};

export function HostSessionsScreen({ host, onBack, onOpenSession, onRetry, t, theme }: HostSessionsScreenProps) {
  const [refreshing, setRefreshing] = useState(false);
  const groups = sessionGroups(host?.sessions ?? []);
  const problem = !host?.target.online ? "mobile.hosts.offline"
    : host.failureKey ?? (host.state === "error" ? "mobile.hosts.unreachable" : null);
  const loading = !problem && (refreshing || host?.state !== "connected");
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
      {!groups.length && !problem && (loading ? <ActivityIndicator color={theme.palette.accent}
        accessibilityLabel={t("common.loading")} /> : <EmptyState theme={theme} icon={Inbox} title={t("mobile.sessions.empty")} />)}
      {groups.map(group => (
        <View key={group.key} style={{ gap: spacing.sm }}>
          <GroupHeading theme={theme}>{t(group.labelKey)} · {group.sessions.length}</GroupHeading>
          {group.sessions.map(session => (
            <SessionItem key={session.id} theme={theme} t={t} session={session} onPress={() => onOpenSession(session.id)}
              subtitle={`${t(SESSION_MODE_LABEL_KEYS[session.mode])} · ${t(PERMISSION_LABEL_KEYS[session.permissionMode])}`} />
          ))}
        </View>
      ))}
    </Screen>
  );
}
