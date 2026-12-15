import type { RacpSession } from "@pi-harbor/shared";
import { useState } from "react";
import { View } from "react-native";
import { CircleAlert, Clock, CloudOff, Message, Monitor, Refresh, Settings } from "../app/icons";
import { spacing } from "../app/theme";
import { Button, Caption, EmptyState, GroupHeading, Heading, IconButton, ListRow, type ListRowProps, Screen } from "../app/ui";
import type { SessionRow } from "../features/hosts/home-model";
import type { HostsController } from "../features/hosts/use-hosts";
import type { ScreenProps } from "./types";

export type HomeScreenProps = ScreenProps & {
  readonly hosts: HostsController;
  readonly sharingEnabled: boolean;
  readonly onOpenSettings: () => void;
  readonly onOpenHost: (deviceId: string) => void;
  readonly onOpenSession: (deviceId: string, sessionId: string) => void;
};

const statusRows: Record<RacpSession["status"], Pick<ListRowProps, "icon" | "tone"> & { label: string }> = {
  waiting_permission: { icon: Clock, tone: "warning", label: "mobile.sessions.waiting" },
  running: { icon: Message, tone: "success", label: "mobile.sessions.running" },
  idle: { icon: Message, label: "mobile.sessions.idle" },
  aborted: { icon: Message, label: "mobile.sessions.ended" },
  error: { icon: CircleAlert, tone: "danger", label: "sessionCollaboration.statusFailed" },
};

export function SessionItem({ session, subtitle, onPress, theme, t }: ScreenProps & {
  session: RacpSession; subtitle: string; onPress: () => void;
}) {
  const status = statusRows[session.status];
  const updated = new Date(session.updatedAt);
  const time = Number.isFinite(updated.getTime()) ? updated.toLocaleString(undefined, {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  }) : null;
  return <ListRow theme={theme} title={session.title || t("nav.conversation")} onPress={onPress}
    icon={status.icon} tone={status.tone} detail={t(status.label)} meta={[subtitle, time].filter(Boolean).join(" · ")} />;
}

export function HomeScreen({ hosts, sharingEnabled, onOpenSettings, onOpenHost, onOpenSession, t, theme }: HomeScreenProps) {
  const { model } = hosts;
  const [refreshing, setRefreshing] = useState(false);
  const failed = model.hosts.some(host => host.failureKey !== null);
  async function refresh() {
    if (refreshing) return;
    setRefreshing(true);
    try {
      // HostConnections retains the last list and publishes failures per computer.
      await hosts.refresh();
    } finally {
      setRefreshing(false);
    }
  }
  const sessionRow = (row: SessionRow) => (
    <SessionItem key={`${row.hostDeviceId}:${row.session.id}`} session={row.session} subtitle={row.hostLabel}
      theme={theme} t={t} onPress={() => onOpenSession(row.hostDeviceId, row.session.id)} />
  );
  return (
    <Screen theme={theme}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: spacing.sm }}>
        <View style={{ flex: 1 }}><Heading theme={theme}>{t("mobile.nav.sessions")}</Heading></View>
        {model.hasHosts && <IconButton theme={theme} icon={Refresh} label={t("mobile.refresh")}
          loading={refreshing} onPress={refresh} />}
      </View>
      {!model.hasHosts && (
        <EmptyState theme={theme} icon={Monitor} title={t(sharingEnabled ? "mobile.hosts.none" : "mobile.sharingOff")}>
          <Caption theme={theme}>{t(sharingEnabled ? "mobile.hostHelp" : "mobile.account.sharingDetail")}</Caption>
          <Button theme={theme} icon={Settings} label={t("mobile.nav.settings")} onPress={onOpenSettings} />
        </EmptyState>
      )}
      {model.attention.length > 0 && (
        <>
          <GroupHeading theme={theme}>{t("mobile.home.attention")} · {model.attention.length}</GroupHeading>
          {model.attention.map(sessionRow)}
        </>
      )}
      {model.recent.length > 0 && (
        <>
          <GroupHeading theme={theme}>{t("mobile.home.recent")}</GroupHeading>
          {model.recent.map(sessionRow)}
        </>
      )}
      {model.hasHosts && <GroupHeading theme={theme}>{t("mobile.home.hosts")}</GroupHeading>}
      {model.hosts.map(host => {
        const connected = hosts.hosts.find(entry => entry.target.deviceId === host.deviceId)?.state === "connected";
        const detail = host.failureKey ? t(host.failureKey) : !host.online ? t("mobile.hosts.offline")
          : !connected ? t("common.loading") : `${t("mobile.account.online")} · ${t("mobile.nav.sessions")} ${host.sessionCount}`;
        return <ListRow key={host.deviceId} theme={theme} title={host.label} detail={detail}
          icon={host.failureKey || !host.online ? CloudOff : Monitor}
          tone={host.failureKey ? "danger" : connected && host.online ? "success" : undefined}
          onPress={() => onOpenHost(host.deviceId)} />;
      })}
      {failed && (
        <>
          <Caption theme={theme}>{t("mobile.hostHelp")}</Caption>
          <Button theme={theme} icon={Refresh} label={t("mobile.hosts.retry")} variant="secondary"
            loading={refreshing} onPress={refresh} />
        </>
      )}
    </Screen>
  );
}
