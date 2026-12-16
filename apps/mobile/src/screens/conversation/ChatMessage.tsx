import { StyleSheet, Text, View } from "react-native";

import type { Translate } from "../../app/i18n";
import { Bot, FileText, ImageIcon } from "../../app/icons";
import { radii, spacing, type Theme, typography } from "../../app/theme";
import { Caption, Notice } from "../../app/ui";
import type { BodyEntry } from "../../features/conversation/rows";
import type { MessageAttachmentView } from "../../features/conversation/transcript";
import { ImagePreview } from "./ImageViewer";
import { MarkdownBody } from "./MarkdownBody";

function AttachmentChip({ attachment, theme, t }: {
  readonly attachment: MessageAttachmentView;
  readonly theme: Theme;
  readonly t: Translate;
}) {
  if (attachment.kind === "image" && attachment.dataUrl !== null) {
    return <ImagePreview uri={attachment.dataUrl} label={attachment.name} theme={theme} t={t} />;
  }
  const p = theme.palette;
  const Icon = attachment.kind === "image" ? ImageIcon : FileText;
  return (
    <View accessibilityLabel={attachment.name}
      style={[styles.chip, { backgroundColor: p.surfaceRaised, borderColor: p.border }]}>
      <Icon size={16} color={p.textSecondary} />
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text numberOfLines={1} style={[typography.label, { color: p.textPrimary }]}>{attachment.name}</Text>
        {attachment.ref && attachment.ref !== attachment.name ? (
          <Text numberOfLines={1} style={[typography.caption, { color: p.textMuted }]}>{attachment.ref}</Text>
        ) : null}
      </View>
    </View>
  );
}

function Attachments({ attachments, alignEnd, theme, t }: {
  readonly attachments: readonly MessageAttachmentView[];
  readonly alignEnd?: boolean;
  readonly theme: Theme;
  readonly t: Translate;
}) {
  if (!attachments.length) return null;
  return (
    <View style={[styles.attachments, alignEnd ? styles.attachmentsEnd : null]}>
      {attachments.map((attachment, index) => (
        <AttachmentChip key={`${index}:${attachment.ref}`} attachment={attachment} theme={theme} t={t} />
      ))}
    </View>
  );
}

/** One body row: a right-aligned user bubble or a plain assistant answer. */
export function ChatMessageRow({ entry, theme, t, hostLabel }: {
  readonly entry: BodyEntry;
  readonly theme: Theme;
  readonly t: Translate;
  readonly hostLabel?: string;
}) {
  const p = theme.palette;
  if (entry.role === "system") {
    return <Notice theme={theme}>{entry.text}</Notice>;
  }
  if (entry.role === "user") {
    return (
      <View style={styles.userRow}>
        <Attachments attachments={entry.attachments} alignEnd theme={theme} t={t} />
        <View style={[styles.bubble, { backgroundColor: p.surfaceRaised }]}>
          <MarkdownBody text={entry.text} theme={theme} t={t} />
        </View>
      </View>
    );
  }
  const model = entry.modelId ? entry.modelId : null;
  const reply = (
    <View style={styles.reply}>
      {entry.origin !== null ? (
        <Caption theme={theme}>{hostLabel ? `${hostLabel} · ` : ""}{t("chat.turnOrigin", { device: entry.origin.label })}</Caption>
      ) : null}
      <Attachments attachments={entry.attachments} theme={theme} t={t} />
      {entry.text.length > 0 ? <MarkdownBody text={entry.text} theme={theme} t={t} /> : null}
      {entry.streaming && entry.text.length === 0 ? (
        <Caption theme={theme}>{t("chat.running")}</Caption>
      ) : null}
      {model !== null && !entry.streaming ? (
        <Text style={[typography.caption, { color: p.textMuted }]} numberOfLines={1}>{model}</Text>
      ) : null}
    </View>
  );
  if (entry.agentName === null) return reply;
  return (
    <View style={[styles.agentReply, { borderColor: p.border }]}>
      <View style={styles.agentLabel}>
        <Bot size={13} color={p.textSecondary} strokeWidth={1.8} />
        <Text style={[typography.caption, { color: p.textSecondary, fontWeight: "600" }]} numberOfLines={1}>
          {entry.agentName}
        </Text>
      </View>
      {reply}
    </View>
  );
}

const styles = StyleSheet.create({
  userRow: { alignItems: "flex-end", gap: spacing.sm },
  bubble: {
    maxWidth: "90%", paddingHorizontal: spacing.md, paddingVertical: spacing.md,
    borderRadius: radii.lg, borderBottomRightRadius: spacing.xs,
  },
  reply: { gap: spacing.sm },
  agentReply: { borderLeftWidth: 2, paddingLeft: spacing.md, gap: spacing.xs },
  agentLabel: { flexDirection: "row", alignItems: "center", gap: spacing.xs },
  attachments: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm, alignItems: "flex-start" },
  attachmentsEnd: { justifyContent: "flex-end" },
  chip: {
    flexDirection: "row", alignItems: "center", gap: spacing.sm, maxWidth: 260,
    borderWidth: StyleSheet.hairlineWidth, borderRadius: radii.md, paddingHorizontal: spacing.md, paddingVertical: spacing.sm,
  },
});
