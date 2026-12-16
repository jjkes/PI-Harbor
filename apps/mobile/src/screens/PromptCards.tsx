import { View } from "react-native";
import type { RacpPermissionMode } from "@pi-harbor/shared";
import { spacing } from "../app/theme";
import type { Translate } from "../app/i18n";
import { Button, Caption, Field, GroupHeading, Notice, Paragraph, ReadOnlyRow } from "../app/ui";
import type { ApprovalCard, ApprovalChoice } from "../features/conversation/approvals";
import { type ConversationPermission, PERMISSION_LABEL_KEYS } from "../features/conversation/permissions";
import type { ConversationPrompts } from "../features/conversation/prompts";
import type { ScreenProps } from "./types";

/** Desktop's plan/goal approve labels, keyed by the permission mode they send. */
const APPROVE_LABELS: Record<RacpPermissionMode, string> = {
  ask: "approveAsk",
  "accept-edits": "approveAcceptEdits",
  auto: "approveAuto",
};

function choiceLabel(kind: ApprovalCard["kind"], choice: ApprovalChoice, t: Translate): string {
  switch (choice.decision) {
    case "allow-once":
      return t("permission.allowOnce");
    case "allow-session":
      return t("permission.allowSession");
    case "deny":
      return t("permission.deny");
    case "reject":
      return t(`${kind === "goal" ? "goal" : "plan"}.reject`);
    case "approve":
      return t(`${kind === "goal" ? "goal" : "plan"}.${APPROVE_LABELS[choice.permissionMode ?? "ask"]}`);
  }
}

function choiceKey(choice: ApprovalChoice): string {
  return choice.permissionMode === undefined ? choice.decision : `${choice.decision}:${choice.permissionMode}`;
}

export function PromptCards({ prompts, permission, hostLabel, t, theme }: ScreenProps & {
  readonly permission: Pick<ConversationPermission, "ceiling" | "allowedModes">;
  readonly prompts: ConversationPrompts;
  readonly hostLabel?: string;
}) {
  const { approvals, inputs, workspace, notice, pending } = prompts;
  if (!approvals.length && !inputs.length && !notice) return null;
  const host = hostLabel || t("mobile.account.deviceHost");
  const elsewhere = `${host} · ${t("chat.relayOnHost")}`;
  const aboveCeiling = ({ permissionMode }: ApprovalChoice) =>
    permissionMode !== undefined && !permission.allowedModes.includes(permissionMode);
  return (
    <View style={{ gap: spacing.md, paddingBottom: spacing.md }}>
      {notice === "failed" ? <Notice theme={theme} tone="danger">{t("chat.relayDecisionFailed")}</Notice> : null}
      {notice === "resolved" ? <Notice theme={theme}>{host} · {t("sessionCollaboration.statusCompleted")}</Notice> : null}
      {pending ? <Caption theme={theme}>{t("mobile.account.working")}</Caption> : null}
      {approvals.map(card => (
        <View key={`approval:${card.id}`} style={{ gap: spacing.sm }}>
          <GroupHeading theme={theme}>{[
            card.kind === "tool" ? t("permission.title") : t(card.kind === "plan" ? "mobile.sessions.modePlan" : "mobile.sessions.modeGoal"),
            card.risk && t(`permission.risk.${card.risk}`),
          ].filter(Boolean).join(" · ")}</GroupHeading>
          <ReadOnlyRow theme={theme} label={card.toolName || card.title}
            value={[card.summary, card.question].filter(Boolean).join("\n")}
            hint={workspace ? t("permission.workspace", { workspace }) : undefined} />
          {permission.ceiling && card.choices.some(aboveCeiling) ? (
            <Caption theme={theme}>{t("mobile.chat.permissionCeiling", { mode: t(PERMISSION_LABEL_KEYS[permission.ceiling]) })}</Caption>
          ) : null}
          {card.readOnly ? <Notice theme={theme}>{elsewhere}</Notice> : (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.sm }}>
              {card.choices.map(choice => (
                <Button key={choiceKey(choice)} theme={theme} label={choiceLabel(card.kind, choice, t)}
                  disabled={pending || aboveCeiling(choice)}
                  variant={choice.decision === "allow-once" || choice.decision === "approve" ? "primary" : "secondary"}
                  onPress={() => card.decide(choice)} />
              ))}
            </View>
          )}
        </View>
      ))}
      {inputs.map(card => (
        <View key={`input:${card.id}`} style={{ gap: spacing.md }}>
          <GroupHeading theme={theme}>{t("askTool.title")}</GroupHeading>
          {!card.readOnly ? <Caption theme={theme}>{t("chat.relaySkipBlank")}</Caption> : null}
          {card.questions.map(q => {
            const chosen = card.choices.get(q.id) ?? [];
            if (card.readOnly) return (
              <ReadOnlyRow key={q.id} theme={theme} label={q.question} value={q.options.join("\n")} />
            );
            if (!q.options.length) return (
              <Field key={q.id} theme={theme} label={q.question} value={chosen[0] ?? ""}
                editable={!pending} onChangeText={text => card.edit(q.id, text)} />
            );
            return (
              <View key={q.id} style={{ gap: spacing.sm }}>
                <Paragraph theme={theme}>{q.question}</Paragraph>
                {q.options.map(option => (
                  <Button key={option} theme={theme} label={option} disabled={pending}
                    selected={chosen.includes(option)} variant={chosen.includes(option) ? "primary" : "secondary"}
                    onPress={() => card.edit(q.id, option)} />
                ))}
              </View>
            );
          })}
          {card.readOnly ? <Notice theme={theme}>{elsewhere}</Notice> : (
            <Button theme={theme} label={t("askTool.submit")} onPress={card.submit} disabled={pending} />
          )}
        </View>
      ))}
    </View>
  );
}
