import type { RacpProjectSummary, RacpSessionMode } from "@pi-harbor/shared";
import { useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";
import { ArrowLeft } from "../app/icons";
import { spacing } from "../app/theme";
import { Button, Caption, Heading, IconButton, ListRow, Notice, Paragraph, Screen } from "../app/ui";
import {
  permissionForNewSession,
  permissionLabelKey,
  projectOptions,
  SESSION_MODE_LABEL_KEYS,
} from "../features/hosts/home-model";
import type { HostLink } from "../features/hosts/host-link";
import { workspaceErrorKey } from "../features/hosts/workspace-form";
import type { ScreenProps } from "./types";

/*
 * A-06, a new session on one Host (android app design §5.2).
 *
 * Project, then mode. The permission level is not a choice: the phone asks for
 * the Host's `remoteMaxPermissionMode` and says so. Creation only exists when
 * the Host negotiated `relayManage`; the Host still validates the project,
 * ceiling and mode.
 */

export type NewSessionScreenProps = ScreenProps & {
  readonly link: Pick<HostLink, "policy" | "management"> | null;
  readonly projectId?: string | null;
  readonly projectLabel?: string | null;
  readonly workspaceId?: string | null;
  readonly workspaceLabel?: string | null;
  readonly onBack: () => void;
  /** Called with the created session's id; A-05 refreshes its list. */
  readonly onCreated: (sessionId: string) => void;
};

const MODES: readonly RacpSessionMode[] = ["agent", "plan", "goal"];

export function NewSessionScreen({
  link, projectId: fixedProjectId, projectLabel, workspaceId, workspaceLabel,
  onBack, onCreated, t, theme,
}: NewSessionScreenProps) {
  const management = link?.management ?? null;
  const [projects, setProjects] = useState<readonly RacpProjectSummary[] | null>(
    fixedProjectId ? [{ id: fixedProjectId, label: projectLabel ?? fixedProjectId, archived: false }] : null,
  );
  const [projectId, setProjectId] = useState<string | null>(fixedProjectId ?? null);
  const [mode, setMode] = useState<RacpSessionMode>("agent");
  const [busy, setBusy] = useState(false);
  const [failureKey, setFailureKey] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (management === null) {
      setProjects([]);
      return;
    }
    if (fixedProjectId) {
      setProjects([{ id: fixedProjectId, label: projectLabel ?? fixedProjectId, archived: false }]);
      setProjectId(fixedProjectId);
      return;
    }
    void (async () => {
      try {
        const listed = projectOptions(await management.listProjects());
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
  }, [fixedProjectId, management, projectLabel]);

  const permission = permissionForNewSession(link?.policy ?? null);
  const canStart = management !== null && projectId !== null && !busy;

  async function start(): Promise<void> {
    if (management === null || projectId === null) return;
    setBusy(true);
    setFailureKey(null);
    try {
      const trimmedWorkspace = workspaceId?.trim();
      const session = await management.createSession({
        projectId,
        ...(trimmedWorkspace ? { workspaceId: trimmedWorkspace } : {}),
        mode,
        permissionMode: permission,
      });
      onCreated(session.id);
    } catch (error) {
      setFailureKey(workspaceErrorKey(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Screen theme={theme}>
      <View style={styles.header}>
        <IconButton theme={theme} icon={ArrowLeft} label={t("mobile.sessions.back")} onPress={onBack} />
        <View style={{ flex: 1 }}><Heading theme={theme}>{t("mobile.sessions.new")}</Heading></View>
      </View>
      {projectLabel ? (
        <Caption theme={theme}>{[projectLabel, workspaceLabel].filter(Boolean).join(" · ")}</Caption>
      ) : null}

      {management === null ? <Notice theme={theme}>{t("mobile.manage.unavailable")}</Notice> : null}
      {failureKey === null ? null : (
        <Notice theme={theme} tone="danger">
          {t(failureKey)}
        </Notice>
      )}

      {!fixedProjectId && (
        <>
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
        </>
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
  header: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
  modes: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm },
  labelRow: { paddingTop: spacing.sm },
});
