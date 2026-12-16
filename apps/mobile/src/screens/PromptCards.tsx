import { View } from "react-native";
import { spacing } from "../app/theme";
import { Button, Caption, Field, GroupHeading, Notice, Paragraph, ReadOnlyRow } from "../app/ui";
import type { ConversationPrompts } from "../features/conversation/prompts";
import type { ScreenProps } from "./types";

const labels = {
  "allow-once": "permission.allowOnce",
  approve: "settings.configSync.approve",
  deny: "permission.deny",
  reject: "settings.configSync.reject",
};

export function PromptCards({ prompts, hostLabel, t, theme }: ScreenProps & {
  readonly prompts: ConversationPrompts;
  readonly hostLabel?: string;
}) {
  const { approvals, inputs, workspace, notice, pending } = prompts;
  if (!approvals.length && !inputs.length && !notice) return null;
  const host = hostLabel || t("mobile.account.deviceHost");
  const elsewhere = `${host} · ${t("chat.relayOnHost")}`;
  return (
    <View style={{ gap: spacing.md, paddingBottom: spacing.md }}>
      {notice === "device-unavailable" ? <Notice theme={theme} tone="danger">{t("mobile.chat.deviceAuthUnavailable")}</Notice> : null}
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
          {card.readOnly ? <Notice theme={theme}>{elsewhere}</Notice> : (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.sm }}>
              {card.decisions.map(decision => (
                <Button key={decision} theme={theme} label={t(labels[decision])} disabled={pending}
                  variant={decision === "deny" || decision === "reject" ? "secondary" : "primary"}
                  onPress={() => card.decide(decision)} />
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
