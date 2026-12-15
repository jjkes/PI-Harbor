import { Alert, Linking, ScrollView, StyleSheet, Text, View } from "react-native";
import { useMemo } from "react";

import { spacing, type Theme, typography } from "../../app/theme";
import type { Translate } from "../../app/i18n";
import { parseMarkdown, type InlineNode, type MarkdownBlock } from "../../features/conversation/markdown";
import { ImagePreview } from "./ImageViewer";

function linkLabel(t: Translate): string {
  return t("chat.linkContextMenuOpenExternal");
}

function confirmOpen(t: Translate, url: string): void {
  Alert.alert(t("mobile.chat.openLinkTitle"), url, [
    { text: t("common.cancel"), style: "cancel" },
    { text: linkLabel(t), onPress: () => { void Linking.openURL(url).catch(() => undefined); } },
  ]);
}

function InlineText({ nodes, theme, t, muted, selectable = true }: {
  readonly nodes: readonly InlineNode[];
  readonly theme: Theme;
  readonly t: Translate;
  readonly muted?: boolean;
  readonly selectable?: boolean;
}) {
  const p = theme.palette;
  return (
    <>
      {nodes.map((node, index) => {
        if (node.kind === "image") return null;
        if (node.kind === "strong") {
          return <Text key={index} style={[typography.body, { color: muted ? p.textSecondary : p.textPrimary, fontWeight: "700" }]}>{node.text}</Text>;
        }
        if (node.kind === "em") {
          return <Text key={index} style={[typography.body, { color: muted ? p.textSecondary : p.textPrimary, fontStyle: "italic" }]}>{node.text}</Text>;
        }
        if (node.kind === "code") {
          return <Text key={index} style={styles.inlineCode}>{node.text}</Text>;
        }
        if (node.kind === "link") {
          return (
            <Text key={index} accessibilityRole="link" selectable={selectable}
              onPress={() => confirmOpen(t, node.url)}
              style={[typography.body, { color: p.accent, textDecorationLine: "underline" }]}>
              {node.text}
            </Text>
          );
        }
        return (
          <Text key={index} selectable={selectable}
            style={[typography.body, { color: muted ? p.textSecondary : p.textPrimary }]}>
            {node.text}
          </Text>
        );
      })}
    </>
  );
}

function InlineImages({ nodes, theme, t }: { readonly nodes: readonly InlineNode[]; readonly theme: Theme; readonly t: Translate }) {
  const images = nodes.filter((node): node is Extract<InlineNode, { kind: "image" }> => node.kind === "image");
  if (!images.length) return null;
  return (
    <View style={styles.images}>
      {images.map((image, index) => (
        <ImagePreview key={index} uri={image.url} label={image.alt || t("chat.imagePreview.title")} theme={theme} t={t} />
      ))}
    </View>
  );
}

function Block({ block, theme, t, muted }: {
  readonly block: MarkdownBlock;
  readonly theme: Theme;
  readonly t: Translate;
  readonly muted?: boolean;
}) {
  const p = theme.palette;
  if (block.kind === "code") {
    return (
      <View style={[styles.codeBlock, { backgroundColor: p.surfaceRaised, borderColor: p.border }]}>
        {block.language ? <Text style={[typography.caption, { color: p.textMuted }]}>{block.language}</Text> : null}
        <ScrollView horizontal showsHorizontalScrollIndicator={false}>
          <Text selectable style={[styles.codeText, { color: p.textPrimary }]}>{block.text}</Text>
        </ScrollView>
      </View>
    );
  }
  if (block.kind === "bullets") {
    return (
      <View style={styles.bullets}>
        {block.items.map((item, index) => (
          <View key={index} style={styles.bulletRow}>
            <Text style={[typography.body, { color: muted ? p.textSecondary : p.textPrimary }]}>•</Text>
            <View style={{ flex: 1, gap: spacing.xs }}>
              <Text selectable style={[typography.body, { color: muted ? p.textSecondary : p.textPrimary }]}>
                <InlineText nodes={item} theme={theme} t={t} muted={muted} />
              </Text>
              <InlineImages nodes={item} theme={theme} t={t} />
            </View>
          </View>
        ))}
      </View>
    );
  }
  if (block.kind === "quote") {
    return (
      <View style={[styles.quote, { borderColor: p.border }]}>
        <Text selectable style={[typography.body, { color: p.textSecondary }]}>
          <InlineText nodes={block.inlines} theme={theme} t={t} muted />
        </Text>
        <InlineImages nodes={block.inlines} theme={theme} t={t} />
      </View>
    );
  }
  if (block.kind === "heading") {
    const size = block.level === 1 ? { fontSize: 20, lineHeight: 28 } : block.level === 2 ? { fontSize: 18, lineHeight: 26 } : typography.subtitle;
    return (
      <View style={{ gap: spacing.xs }}>
        <Text selectable accessibilityRole="header" style={[{ color: muted ? p.textSecondary : p.textPrimary, fontWeight: "700" }, size]}>
          <InlineText nodes={block.inlines} theme={theme} t={t} muted={muted} />
        </Text>
        <InlineImages nodes={block.inlines} theme={theme} t={t} />
      </View>
    );
  }
  return (
    <View style={{ gap: spacing.xs }}>
      <Text selectable style={[typography.body, { color: muted ? p.textSecondary : p.textPrimary }]}>
        <InlineText nodes={block.inlines} theme={theme} t={t} muted={muted} />
      </Text>
      <InlineImages nodes={block.inlines} theme={theme} t={t} />
    </View>
  );
}

/** Markdown for message bodies and expanded thinking; bounded to plain text blocks. */
export function MarkdownBody({ text, theme, t, muted }: {
  readonly text: string;
  readonly theme: Theme;
  readonly t: Translate;
  readonly muted?: boolean;
}) {
  const blocks = useMemo(() => parseMarkdown(text), [text]);
  if (!blocks.length) return null;
  return (
    <View style={styles.body}>
      {blocks.map((block, index) => (
        <Block key={index} block={block} theme={theme} t={t} muted={muted} />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  body: { gap: spacing.sm },
  codeBlock: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, padding: spacing.sm, gap: spacing.xs },
  codeText: { fontFamily: "monospace", fontSize: 12, lineHeight: 18 },
  inlineCode: { fontFamily: "monospace", fontSize: 13 },
  bullets: { gap: spacing.xs },
  bulletRow: { flexDirection: "row", gap: spacing.sm },
  quote: { borderLeftWidth: 2, paddingLeft: spacing.md },
  images: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm },
});
