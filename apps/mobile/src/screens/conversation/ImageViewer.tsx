import { useState } from "react";
import { Image, Modal, Pressable, StyleSheet, Text, View } from "react-native";

import type { Translate } from "../../app/i18n";
import { Maximize2, X } from "../../app/icons";
import { radii, spacing, type Theme, typography } from "../../app/theme";

/**
 * A bounded image thumbnail that opens a full-screen viewer. Tool results and
 * message attachments only reach the phone with `data:image/...` URLs.
 */
export function ImagePreview({ uri, label, theme, t, compact = true }: {
  readonly uri: string;
  readonly label: string;
  readonly theme: Theme;
  readonly t: Translate;
  readonly compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const p = theme.palette;
  return (
    <>
      <Pressable accessibilityRole="imagebutton" accessibilityLabel={`${t("chat.imagePreview.title")}: ${label}`}
        onPress={() => setOpen(true)}
        style={({ pressed }) => [styles.thumb, compact ? styles.compact : null, {
          backgroundColor: p.surfaceRaised, borderColor: p.border, opacity: pressed ? 0.8 : 1,
        }]}>
        <Image source={{ uri }} accessible={false} resizeMode="cover" style={styles.image} />
        <View style={[styles.expand, { backgroundColor: p.surface }]}>
          <Maximize2 size={12} color={p.textSecondary} />
        </View>
      </Pressable>
      <Modal visible={open} transparent animationType="fade" onRequestClose={() => setOpen(false)}>
        <View style={styles.viewer}>
          <View style={styles.viewerBar}>
            <Text numberOfLines={1} style={[typography.label, { color: "#f5f5f6", flex: 1 }]}>{label}</Text>
            <Pressable accessibilityRole="button" accessibilityLabel={t("common.close")} hitSlop={8}
              onPress={() => setOpen(false)} style={styles.viewerClose}>
              <X size={22} color="#f5f5f6" />
            </Pressable>
          </View>
          <Image source={{ uri }} accessibilityLabel={label} resizeMode="contain" style={styles.fullImage} />
        </View>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  thumb: { borderRadius: radii.md, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  compact: { width: 172, height: 128 },
  image: { width: "100%", height: "100%" },
  expand: { position: "absolute", right: spacing.xs, bottom: spacing.xs, borderRadius: 8, padding: 3 },
  viewer: { flex: 1, backgroundColor: "rgba(8, 9, 10, 0.96)", paddingTop: spacing.xl },
  viewerBar: { flexDirection: "row", alignItems: "center", paddingHorizontal: spacing.md, gap: spacing.sm },
  viewerClose: { width: spacing.touchTarget, height: spacing.touchTarget, alignItems: "center", justifyContent: "center" },
  fullImage: { flex: 1, width: "100%" },
});
