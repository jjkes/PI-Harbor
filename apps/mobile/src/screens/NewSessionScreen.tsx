import type { RacpProjectSummary, RacpSessionMode } from "@pi-harbor/shared";
import { useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";
import { spacing } from "../app/theme";
import { Button, Caption, Heading, ListRow, Notice, Paragraph, Screen } from "../app/ui";
import {
  permissionForNewSession,
  permissionLabelKey,
  projectOptions,
  SESSION_MODE_LABEL_KEYS,
} from "../features/hosts/home-model";
import type { HostLink as FullLink } from "../features/hosts/host-link";
import type { ScreenProps } from "./types";

/*
 * A-06, a new session on one Host (android app design §5.2).
 *
 * Project, then mode. The permission level is not a choice: the phone asks for the
 * Host's `remoteMaxPermissionMode` and says so, because offering a level the Host
 * would clamp is how a user comes to believe they approved something they did not.
 * The first message is not here either — sending it is A-07's composer (MC-12), so
 * this screen creates an idle session and returns to A-05.
 */

export type NewSessionScreenProps = ScreenProps & {
  readonly link: FullLink | null;
  readonly onBack: () => void;
  /** Called with the created session's id; A-05 refreshes its list. */
  readonly onCreated: (sessionId: string) => void;
};

const MODES: readonly RacpSessionMode[] = ["agent", "plan", "goal"];
export function NewSessionScreen({ link, onBack, onCreated, t, theme }: NewSessionScreenProps) {
  const [projects, setProjects] = useState<readonly RacpProjectSummary[] | null>(null);
  const [projectId, setProjectId] = useState<string | null>(null);
  const [mode, setMode] = useState<RacpSessionMode>("agent");
  const [busy, setBusy] = useState(false);
  const [failureKey, setFailureKey] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (link === null) {
      setProjects([]);
      return;
    }
    void (async () => {
      try {
        const listed = projectOptions(await link.listProjects());
        if (cancelled) return;
        setProjects(listed);
        // A single project is the common case, so preselect it instead of making
        // the user tap a one-row list (§5.2).
        if (listed.length === 1 && listed[0] !== undefined) setProjectId(listed[0].id);
      } catch {
        if (cancelled) return;
        setProjects([]);
        setFailureKey("mobile.hosts.unreachable");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [link]);

  const permission = permissionForNewSession(link?.policy ?? null);
  const canStart = link !== null && projectId !== null && !busy;

  async function start(): Promise<void> {
    if (link === null || projectId === null) return;
    setBusy(true);
    setFailureKey(null);
    try {
      const session = await link.createSession({ projectId, mode, permissionMode: permission });
      onCreated(session.id);
    } catch {
      setFailureKey("mobile.hosts.unreachable");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Screen theme={theme}>
      <Heading theme={theme}>{t("mobile.sessions.new")}</Heading>

      {link === null ? <Notice theme={theme}>{t("mobile.hosts.unreachable")}</Notice> : null}
      {failureKey === null ? null : (
        <Notice theme={theme} tone="danger">
          {t(failureKey)}
        </Notice>
      )}

      <SectionLabel theme={theme} label={t("mobile.sessions.project")} />
      {projects === null ? (
        <Paragraph theme={theme}>{t("mobile.account.working")}</Paragraph>
      ) : projects.length === 0 ? (
        <Paragraph theme={theme}>{t("mobile.sessions.noProjects")}</Paragraph>
      ) : (
        projects.map((project) => (
          <ListRow
            key={project.id}
            theme={theme}
            title={project.label}
            detail={project.id === projectId ? "✓" : undefined}
            onPress={() => setProjectId(project.id)}
          />
        ))
      )}

      <SectionLabel theme={theme} label={t("mobile.sessions.mode")} />
      <View style={styles.modes}>
        {MODES.map((candidate) => (
          <Button
            key={candidate}
            theme={theme}
            label={t(SESSION_MODE_LABEL_KEYS[candidate])}
            variant={candidate === mode ? "primary" : "secondary"}
            onPress={() => setMode(candidate)}
          />
        ))}
      </View>

      <Caption theme={theme}>{`${t("mobile.sessions.permission")}: ${t(permissionLabelKey(permission))}`}</Caption>

      <Button
        theme={theme}
        label={busy ? t("mobile.account.working") : t("mobile.sessions.start")}
        onPress={() => void start()}
        disabled={!canStart}
      />
      <Button theme={theme} label={t("mobile.sessions.back")} variant="secondary" onPress={onBack} />
    </Screen>
  );
}

/** A section label above a picker; the UI kit's Field is for inputs only. */
function SectionLabel({ theme, label }: { readonly theme: ScreenProps["theme"]; readonly label: string }) {
  return (
    <View style={styles.labelRow}>
      <Paragraph theme={theme}>{label}</Paragraph>
    </View>
  );
}

const styles = StyleSheet.create({
  modes: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm },
  labelRow: { paddingTop: spacing.sm },
});
