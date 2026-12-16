import { Alert, Linking, ScrollView, StyleSheet, Text, View } from "react-native";
import { useMemo, type ReactNode } from "react";

import { spacing, type Theme, typography } from "../../app/theme";
import type { Translate } from "../../app/i18n";
import { Check } from "../../app/icons";
import {
  inlinePlainText,
  parseMarkdown,
  type InlineNode,
  type MarkdownBlock,
  type MarkdownTableAlign,
} from "../../features/conversation/markdown";
import { ImagePreview } from "./ImageViewer";

type ImageNode = Extract<InlineNode, { readonly kind: "image" }>;

function linkLabel(t: Translate): string {
  return t("chat.linkContextMenuOpenExternal");
}

function confirmOpen(t: Translate, url: string): void {
  Alert.alert(t("mobile.chat.openLinkTitle"), url, [
    { text: t("common.cancel"), style: "cancel" },
    { text: linkLabel(t), onPress: () => { void Linking.openURL(url).catch(() => undefined); } },
  ]);
}

function collectImages(nodes: readonly InlineNode[], out: ImageNode[] = []): readonly ImageNode[] {
  for (const node of nodes) {
    if (node.kind === "image") out.push(node);
    else if ("children" in node) collectImages(node.children, out);
  }
  return out;
}

function InlineImages({ nodes, theme, t }: {
  readonly nodes: readonly InlineNode[];
  readonly theme: Theme;
  readonly t: Translate;
}) {
  const images = collectImages(nodes);
  if (!images.length) return null;
  return (
    <View style={styles.images}>
      {images.map((image, index) => (
        <ImagePreview key={index} uri={image.url} label={image.alt || t("chat.imagePreview.title")} theme={theme} t={t} />
      ))}
    </View>
  );
}

/**
 * Inline spans inherit size/weight/color from the enclosing block Text; nested
 * Text nodes only add the difference (bold, italic, link, code, strike).
 */
function inlineNodes(
  nodes: readonly InlineNode[],
  theme: Theme,
  t: Translate,
  imagesAsAlt: boolean,
): ReactNode[] {
  const p = theme.palette;
  return nodes.map((node, index) => {
    switch (node.kind) {
      case "text":
        return <Text key={index}>{node.text}</Text>;
      case "strong":
        return <Text key={index} style={{ fontWeight: "700" }}>{inlineNodes(node.children, theme, t, imagesAsAlt)}</Text>;
      case "em":
        return <Text key={index} style={{ fontStyle: "italic" }}>{inlineNodes(node.children, theme, t, imagesAsAlt)}</Text>;
      case "del":
        return (
          <Text key={index} style={{ textDecorationLine: "line-through" }}>
            {inlineNodes(node.children, theme, t, imagesAsAlt)}
          </Text>
        );
      case "code":
        return <Text key={index} style={styles.inlineCode}>{node.text}</Text>;
      case "link":
        return (
          <Text key={index} accessibilityRole="link" onPress={() => confirmOpen(t, node.url)}
            style={{ color: p.accent, textDecorationLine: "underline" }}>
            {inlineNodes(node.children, theme, t, imagesAsAlt)}
          </Text>
        );
      case "image":
        if (!imagesAsAlt || !node.alt) return null;
        return <Text key={index} style={{ color: p.textMuted }}>{node.alt}</Text>;
    }
  });
}

function headingStyle(level: 1 | 2 | 3 | 4 | 5 | 6): { fontSize: number; lineHeight: number } {
  if (level === 1) return { fontSize: 20, lineHeight: 28 };
  if (level === 2) return { fontSize: 18, lineHeight: 26 };
  if (level === 3) return typography.subtitle;
  if (level === 4) return { fontSize: 16, lineHeight: 24 };
  if (level === 5) return { fontSize: 15, lineHeight: 22 };
  return { fontSize: 14, lineHeight: 20 };
}

function textWidth(text: string): number {
  let width = 0;
  for (const char of text) width += (char.codePointAt(0) ?? 0) >= 0x2e80 ? 2 : 1;
  return width;
}

function tableWidths(block: Extract<MarkdownBlock, { readonly kind: "table" }>): readonly number[] {
  const widths = block.align.map(() => 4);
  const measure = (cells: readonly (readonly InlineNode[])[]) => {
    cells.forEach((cell, index) => {
      if (index >= widths.length) return;
      const length = textWidth(inlinePlainText(cell));
      if (length > (widths[index] ?? 0)) widths[index] = length;
    });
  };
  measure(block.header);
  for (const row of block.rows) measure(row);
  return widths.map((value) => Math.round(Math.min(280, Math.max(88, value * 8 + 28))));
}

function TableBlock({ block, theme, t, muted }: {
  readonly block: Extract<MarkdownBlock, { readonly kind: "table" }>;
  readonly theme: Theme;
  readonly t: Translate;
  readonly muted?: boolean;
}) {
  const p = theme.palette;
  const color = muted ? p.textSecondary : p.textPrimary;
  const widths = useMemo(() => tableWidths(block), [block]);
  const renderRow = (cells: readonly (readonly InlineNode[])[], rowIndex: number) => (
    <View
      key={rowIndex}
      style={[
        styles.tableRow,
        rowIndex > 0 ? { borderTopWidth: StyleSheet.hairlineWidth, borderColor: p.border } : null,
        rowIndex === 0 ? { backgroundColor: p.surfaceRaised } : null,
      ]}
    >
      {block.align.map((align: MarkdownTableAlign, columnIndex) => (
        <View
          key={columnIndex}
          style={[
            styles.tableCell,
            { width: widths[columnIndex] ?? 120, borderColor: p.border },
            columnIndex > 0 ? styles.tableCellDivider : null,
          ]}
        >
          <Text
            selectable
            style={[
              styles.tableText,
              { color, textAlign: align ?? "left", fontWeight: rowIndex === 0 ? "700" : "400" },
            ]}
          >
            {inlineNodes(cells[columnIndex] ?? [], theme, t, true)}
          </Text>
        </View>
      ))}
    </View>
  );
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.tableScroll}>
      <View style={[styles.table, { borderColor: p.border }]}>
        {renderRow(block.header, 0)}
        {block.rows.map((row, index) => renderRow(row, index + 1))}
      </View>
    </ScrollView>
  );
}

function ListBlock({ block, theme, t, muted }: {
  readonly block: Extract<MarkdownBlock, { readonly kind: "list" }>;
  readonly theme: Theme;
  readonly t: Translate;
  readonly muted?: boolean;
}) {
  const p = theme.palette;
  const color = muted ? p.textSecondary : p.textPrimary;
  return (
    <View style={styles.list}>
      {block.items.map((item, index) => (
        <View key={index} style={styles.listRow}>
          <View style={styles.listMarker}>
            {item.checked === null ? (
              <Text selectable={false} style={[typography.body, { color }]}>
                {block.ordered ? `${(block.start ?? 1) + index}.` : "•"}
              </Text>
            ) : (
              <View
                accessibilityRole="checkbox"
                accessibilityState={{ checked: item.checked }}
                style={[
                  styles.checkbox,
                  { borderColor: p.border, backgroundColor: item.checked ? p.accent : "transparent" },
                ]}
              >
                {item.checked ? <Check size={12} color={p.accentText} strokeWidth={3} /> : null}
              </View>
            )}
          </View>
          <View style={styles.listContent}>
            <MarkdownBlocks blocks={item.blocks} theme={theme} t={t} muted={muted} gap={spacing.xs} />
          </View>
        </View>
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
  const color = muted ? p.textSecondary : p.textPrimary;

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
  if (block.kind === "rule") {
    return <View style={[styles.rule, { backgroundColor: p.border }]} />;
  }
  if (block.kind === "list") {
    return <ListBlock block={block} theme={theme} t={t} muted={muted} />;
  }
  if (block.kind === "table") {
    return <TableBlock block={block} theme={theme} t={t} muted={muted} />;
  }
  if (block.kind === "blockquote") {
    return (
      <View style={[styles.quote, { borderColor: p.border }]}>
        <MarkdownBlocks blocks={block.blocks} theme={theme} t={t} muted gap={spacing.xs} />
      </View>
    );
  }
  if (block.kind === "heading") {
    return (
      <View style={{ gap: spacing.xs }}>
        <Text selectable accessibilityRole="header" style={[{ color, fontWeight: "700" }, headingStyle(block.level)]}>
          {inlineNodes(block.inlines, theme, t, false)}
        </Text>
        <InlineImages nodes={block.inlines} theme={theme} t={t} />
      </View>
    );
  }
  return (
    <View style={{ gap: spacing.xs }}>
      <Text selectable style={[typography.body, { color }]}>
        {inlineNodes(block.inlines, theme, t, false)}
      </Text>
      <InlineImages nodes={block.inlines} theme={theme} t={t} />
    </View>
  );
}

function MarkdownBlocks({ blocks, theme, t, muted, gap = spacing.sm }: {
  readonly blocks: readonly MarkdownBlock[];
  readonly theme: Theme;
  readonly t: Translate;
  readonly muted?: boolean;
  readonly gap?: number;
}) {
  return (
    <View style={{ gap }}>
      {blocks.map((block, index) => (
        <Block key={index} block={block} theme={theme} t={t} muted={muted} />
      ))}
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
  return <MarkdownBlocks blocks={blocks} theme={theme} t={t} muted={muted} />;
}

const styles = StyleSheet.create({
  codeBlock: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, padding: spacing.sm, gap: spacing.xs },
  codeText: { fontFamily: "monospace", fontSize: 12, lineHeight: 18 },
  inlineCode: { fontFamily: "monospace", fontSize: 13 },
  images: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm },
  rule: { height: StyleSheet.hairlineWidth, marginVertical: spacing.xs },
  quote: { borderLeftWidth: 2, paddingLeft: spacing.md },
  list: { gap: spacing.xs },
  listRow: { flexDirection: "row", gap: spacing.sm },
  listMarker: { minWidth: 22, paddingTop: 1, alignItems: "flex-start" },
  listContent: { flex: 1, minWidth: 0 },
  checkbox: {
    width: 18,
    height: 18,
    marginTop: 3,
    borderRadius: 4,
    borderWidth: 1.5,
    alignItems: "center",
    justifyContent: "center",
  },
  tableScroll: { maxWidth: "100%" },
  table: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, overflow: "hidden" },
  tableRow: { flexDirection: "row" },
  tableCell: { paddingVertical: 6, paddingHorizontal: 10, justifyContent: "center" },
  tableCellDivider: { borderLeftWidth: StyleSheet.hairlineWidth },
  tableText: { fontSize: 14, lineHeight: 20 },
});
