import type { RacpProjectWorkspace, RacpProjectWorkspaceBranches, RacpProjectWorkspaceProbe } from "@pi-harbor/shared";
import { useEffect, useState } from "react";
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ArrowLeft, Check, Refresh, X } from "../app/icons";
import { radii, spacing, type Theme } from "../app/theme";
import { Button, Caption, Field, Heading, IconButton, Notice, Paragraph, Screen } from "../app/ui";
import type { HostLink } from "../features/hosts/host-link";
import {
  pickWorkspaceBranch, probeErrorKey, workspaceBranchProblem, workspaceErrorKey, workspaceNameProblem,
} from "../features/hosts/workspace-form";
import type { ScreenProps } from "./types";

export type NewWorkspaceScreenProps = ScreenProps & {
  readonly link: Pick<HostLink, "management"> | null;
  readonly projectId: string;
  readonly projectLabel: string;
  readonly onBack: () => void;
  readonly onCreated: (workspace: RacpProjectWorkspace) => void;
};

function CheckRow({ label, checked, onPress, theme }: {
  readonly label: string; readonly checked: boolean; readonly onPress: () => void; readonly theme: Theme;
}) {
  const p = theme.palette;
  return (
    <Pressable accessibilityRole="switch" accessibilityLabel={label} accessibilityState={{ checked }}
      onPress={onPress} style={styles.checkRow}>
      <View style={[styles.checkbox, { borderColor: checked ? p.accent : p.border, backgroundColor: checked ? p.accent : "transparent" }]}>
        {checked ? <Check size={13} color={p.accentText} /> : null}
      </View>
      <Text style={[styles.checkLabel, { color: p.textPrimary }]}>{label}</Text>
    </Pressable>
  );
}

function BranchPickerModal({ visible, branches, selected, onSelect, onClose, theme, t }: {
  readonly visible: boolean;
  readonly branches: readonly string[];
  readonly selected: string;
  readonly onSelect: (branch: string) => void;
  readonly onClose: () => void;
  readonly theme: Theme;
  readonly t: ScreenProps["t"];
}) {
  const p = theme.palette;
  const insets = useSafeAreaInsets();
  if (!visible) return null;
  return (
    <Modal visible transparent animationType="fade" onRequestClose={onClose}>
      <View style={styles.backdrop}>
        <Pressable style={styles.fill} accessibilityLabel={t("common.close")} onPress={onClose} />
        <View style={[styles.sheet, {
          backgroundColor: p.surface, borderColor: p.border,
          paddingBottom: (insets.bottom ?? 0) + spacing.lg,
        }]}>
          <View style={[styles.sheetHeader, { borderColor: p.border }]}>
            <Text style={[styles.sheetTitle, { color: p.textPrimary }]}>{t("projectWorkspace.create.branchList")}</Text>
            <IconButton theme={theme} icon={X} label={t("common.close")} onPress={onClose} />
          </View>
          <ScrollView style={{ maxHeight: 420 }} contentContainerStyle={{ padding: spacing.sm, gap: 2 }}>
            {branches.map((candidate) => {
              const active = candidate === selected;
              return (
                <Pressable key={candidate} accessibilityRole="button" accessibilityLabel={candidate}
                  accessibilityState={{ selected: active }} onPress={() => onSelect(candidate)}
                  style={({ pressed }) => [styles.branchRow, { backgroundColor: active || pressed ? p.surfaceRaised : "transparent" }]}>
                  <Text numberOfLines={1} style={[styles.branchRowText, { color: p.textPrimary }]}>{candidate}</Text>
                  {active ? <Check size={15} color={p.accent} /> : null}
                </Pressable>
              );
            })}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

/**
 * A-05 project action: create a Desktop-style project workspace (git worktree)
 * on the Host. The phone sends only project id, name and branch names; the Host
 * runs git, owns every path and validates the result.
 */
export function NewWorkspaceScreen({
  link, projectId, projectLabel, onBack, onCreated, t, theme,
}: NewWorkspaceScreenProps) {
  const p = theme.palette;
  const management = link?.management ?? null;
  const [loadingProbe, setLoadingProbe] = useState(management !== null);
  const [probe, setProbe] = useState<RacpProjectWorkspaceProbe | null>(null);
  const [failureKey, setFailureKey] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [nameTouched, setNameTouched] = useState(false);
  const [remote, setRemote] = useState("");
  const [branch, setBranch] = useState("");
  const [createBranch, setCreateBranch] = useState(false);
  const [newBranch, setNewBranch] = useState("");
  const [newBranchTouched, setNewBranchTouched] = useState(false);
  const [branches, setBranches] = useState<RacpProjectWorkspaceBranches | null>(null);
  const [loadingBranches, setLoadingBranches] = useState(false);
  const [warningKey, setWarningKey] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  async function loadBranches(remoteChoice?: string, refresh = false) {
    if (management === null) return;
    setLoadingBranches(true);
    setWarningKey(null);
    try {
      const result = await management.listProjectWorkspaceBranches(projectId, {
        ...(remoteChoice ? { remote: remoteChoice } : {}),
        ...(refresh ? { refresh: true } : {}),
      });
      setBranches(result);
      setRemote(result.remote);
      setBranch((current) => pickWorkspaceBranch(current, result));
      setWarningKey(result.warning ? workspaceErrorKey({ errorCode: result.warning.errorCode }) : null);
    } catch (error) {
      setWarningKey(workspaceErrorKey(error));
    } finally {
      setLoadingBranches(false);
    }
  }

  useEffect(() => {
    let cancelled = false;
    if (management === null) {
      setLoadingProbe(false);
      return;
    }
    void (async () => {
      setLoadingProbe(true);
      try {
        const result = await management.probeProjectWorkspace(projectId);
        if (cancelled) return;
        setProbe(result);
        setLoadingProbe(false);
        if (result.available) {
          if (result.defaultRemote) setRemote(result.defaultRemote);
          await loadBranches(result.defaultRemote ?? undefined, false);
        }
      } catch (error) {
        if (cancelled) return;
        setFailureKey(workspaceErrorKey(error));
        setLoadingProbe(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // The initial probe reads the selected project/management handle only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [management, projectId]);

  const nameProblem = workspaceNameProblem(name);
  const branchProblem = createBranch ? workspaceBranchProblem(newBranch) : null;
  const canSubmit = management !== null && probe?.available === true && !busy && !loadingProbe &&
    nameProblem === null && branch.length > 0 && branchProblem === null && branches !== null;

  async function submit(): Promise<void> {
    setNameTouched(true);
    setNewBranchTouched(true);
    if (!canSubmit || management === null) return;
    setBusy(true);
    setFailureKey(null);
    try {
      const workspace = await management.createProjectWorkspace({
        projectId,
        name: name.normalize("NFC"),
        ...(remote ? { remote } : {}),
        sourceBranch: branch,
        ...(createBranch ? { createBranch: true, newBranch: newBranch.normalize("NFC") } : {}),
      });
      onCreated(workspace);
    } catch (error) {
      setFailureKey(workspaceErrorKey(error));
    } finally {
      setBusy(false);
    }
  }

  const nameError = nameTouched && nameProblem ? t(`projectWorkspace.create.nameErrors.${nameProblem}`) : null;
  const branchError = newBranchTouched && branchProblem ? t(`projectWorkspace.create.branchErrors.${branchProblem}`) : null;

  return (
    <Screen theme={theme}>
      <View style={styles.header}>
        <IconButton theme={theme} icon={ArrowLeft} label={t("mobile.sessions.back")} onPress={onBack} />
        <View style={{ flex: 1 }}><Heading theme={theme}>{t("projectWorkspace.create.title")}</Heading></View>
      </View>
      <Caption theme={theme}>{projectLabel}</Caption>

      {management === null ? <Notice theme={theme}>{t("mobile.manage.unavailable")}</Notice> : null}
      {failureKey === null ? null : <Notice theme={theme} tone="danger">{t(failureKey)}</Notice>}

      {loadingProbe ? <Paragraph theme={theme}>{t("common.loading")}</Paragraph> : null}
      {probe !== null && !probe.available ? (
        <Notice theme={theme} tone="danger">{t(probeErrorKey(probe.errorCode))}</Notice>
      ) : null}

      {probe?.available === true && management !== null ? (
        <>
          <Field theme={theme} label={t("projectWorkspace.create.nameLabel")} value={name}
            editable={!busy} placeholder={t("projectWorkspace.create.namePlaceholder")}
            error={nameError ?? undefined} onChangeText={(value) => {
              setName(value);
              if (createBranch && !newBranch) setNewBranch(value);
            }} onBlur={() => setNameTouched(true)} />

          {branches !== null && branches.remotes.length > 1 ? (
            <View style={{ gap: spacing.sm }}>
              <Paragraph theme={theme}>{t("projectWorkspace.create.remoteLabel")}</Paragraph>
              <View style={styles.chips}>
                {branches.remotes.map((candidate) => (
                  <Button key={candidate} theme={theme} label={candidate}
                    variant={candidate === remote ? "primary" : "secondary"}
                    disabled={busy || loadingBranches} onPress={() => {
                      setRemote(candidate);
                      setBranch("");
                      void loadBranches(candidate, false);
                    }} />
                ))}
              </View>
            </View>
          ) : null}

          <View style={{ gap: spacing.sm }}>
            <Paragraph theme={theme}>{t("projectWorkspace.create.branchLabel")}</Paragraph>
            <View style={styles.branchPickerRow}>
              <Pressable accessibilityRole="button" accessibilityLabel={t("projectWorkspace.create.branchLabel")}
                accessibilityHint={branch || undefined} disabled={busy || loadingBranches || !branches?.branches.length}
                onPress={() => setPickerOpen(true)}
                style={({ pressed }) => [styles.branchField, {
                  borderColor: p.border, backgroundColor: pressed ? p.surfaceRaised : p.surface,
                  opacity: !branches?.branches.length ? 0.55 : 1,
                }]}>
                <Text numberOfLines={1} style={[styles.branchFieldText, { color: branch ? p.textPrimary : p.textMuted }]}>
                  {branch || (loadingBranches ? t("projectWorkspace.create.branchLoading")
                    : t("projectWorkspace.create.branchPlaceholder"))}
                </Text>
              </Pressable>
              <IconButton theme={theme} icon={Refresh} label={t("projectWorkspace.create.refresh")}
                loading={loadingBranches} disabled={busy}
                onPress={() => void loadBranches(remote || undefined, true)} />
            </View>
            {loadingBranches ? <Caption theme={theme}>{t("projectWorkspace.create.branchLoading")}</Caption> : null}
            {warningKey ? <Caption theme={theme}>{t(warningKey)}</Caption> : null}
            {!loadingBranches && branches !== null && branches.branches.length === 0 ? (
              <Caption theme={theme}>{t("projectWorkspace.create.branchNone")}</Caption>
            ) : null}
          </View>

          <CheckRow theme={theme} label={t("projectWorkspace.create.createBranch")} checked={createBranch}
            onPress={() => {
              const next = !createBranch;
              setCreateBranch(next);
              if (next && !newBranch) setNewBranch(name);
            }} />

          {createBranch ? (
            <Field theme={theme} label={t("projectWorkspace.create.newBranchLabel")} value={newBranch}
              editable={!busy} placeholder={t("projectWorkspace.create.newBranchPlaceholder")}
              error={branchError ?? undefined} onChangeText={setNewBranch} onBlur={() => setNewBranchTouched(true)} />
          ) : null}

          <Button theme={theme} label={busy ? t("projectWorkspace.create.submitting") : t("projectWorkspace.create.submit")}
            disabled={!canSubmit} onPress={() => void submit()} />
        </>
      ) : null}

      <Button theme={theme} label={t("mobile.sessions.back")} variant="secondary" onPress={onBack} />

      <BranchPickerModal visible={pickerOpen} branches={branches?.branches ?? []} selected={branch}
        onSelect={(candidate) => {
          setBranch(candidate);
          setPickerOpen(false);
          if (createBranch && !newBranchTouched) setNewBranch(name);
        }} onClose={() => setPickerOpen(false)} theme={theme} t={t} />
    </Screen>
  );
}

const styles = StyleSheet.create({
  header: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm },
  branchPickerRow: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
  branchField: {
    flex: 1, minHeight: 48, borderWidth: 1.5, borderRadius: radii.md,
    paddingHorizontal: spacing.md, justifyContent: "center",
  },
  branchFieldText: { fontSize: 15, lineHeight: 21, fontWeight: "500" },
  checkRow: { flexDirection: "row", alignItems: "center", gap: spacing.sm, minHeight: 44 },
  checkbox: { width: 20, height: 20, borderRadius: 5, borderWidth: 1.5, alignItems: "center", justifyContent: "center" },
  checkLabel: { fontSize: 15, lineHeight: 21, flex: 1 },
  backdrop: { flex: 1, backgroundColor: "rgba(10, 12, 14, 0.38)", justifyContent: "center", padding: spacing.lg },
  fill: { position: "absolute", top: 0, left: 0, right: 0, bottom: 0 },
  sheet: { borderRadius: radii.lg, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden", maxHeight: "76%" },
  sheetHeader: {
    flexDirection: "row", alignItems: "center", paddingLeft: spacing.lg, paddingRight: spacing.xs,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  sheetTitle: { flex: 1, fontSize: 16, lineHeight: 22, fontWeight: "600" },
  branchRow: {
    flexDirection: "row", alignItems: "center", gap: spacing.sm, minHeight: 44,
    paddingHorizontal: spacing.md, borderRadius: radii.sm,
  },
  branchRowText: { flex: 1, fontSize: 15, lineHeight: 21 },
});
