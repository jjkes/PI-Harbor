import { useState } from "react";
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { LogOut } from "../app/icons";
import { spacing, typography } from "../app/theme";
import { Button, Heading, Paragraph } from "../app/ui";
import type { AccountController } from "../features/account/use-account";
import type { ScreenProps } from "./types";

export function SignOutAction({ account, theme, t, disabled }: ScreenProps & {
  account: AccountController; disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const { bottom } = useSafeAreaInsets();
  const p = theme.palette;
  const cancel = () => setOpen(false);
  const label = t("mobile.account.signOut");
  function confirm() {
    if (account.busy || disabled) return;
    setOpen(false);
    void account.signOut();
  }

  return (
    <>
      <Button theme={theme} variant="danger" icon={LogOut} label={label} disabled={disabled}
        loading={account.busy} onPress={() => setOpen(true)} />
      {open && (
        <Modal transparent animationType="fade" onRequestClose={cancel}>
          <View style={styles.overlay}>
            <Pressable style={StyleSheet.absoluteFill} accessible={false} onPress={cancel} />
            <ScrollView style={[styles.sheet, { backgroundColor: p.surface }]}
              contentContainerStyle={[styles.content, { paddingBottom: bottom + spacing.lg }]}>
              <View style={[styles.icon, { backgroundColor: p.dangerSurface }]}>
                <LogOut color={p.danger} size={24} />
              </View>
              <Heading theme={theme}>{t("settings.account.signOutTitle")}</Heading>
              {account.view.email && <Text style={[typography.subtitle, { color: p.textPrimary }]}>{account.view.email}</Text>}
              <Paragraph theme={theme}>{t("mobile.signOutDetail")}</Paragraph>
              <View style={styles.actions}>
                <Button theme={theme} variant="destructive" label={label} disabled={account.busy || disabled} onPress={confirm} />
                <Button theme={theme} variant="secondary" label={t("common.cancel")} onPress={cancel} />
              </View>
            </ScrollView>
          </View>
        </Modal>
      )}
    </>
  );
}

const styles = StyleSheet.create({
  overlay: { flex: 1, justifyContent: "flex-end", alignItems: "center", backgroundColor: "rgba(0,0,0,0.48)" },
  sheet: { width: "100%", maxWidth: 520, maxHeight: "90%", flexGrow: 0, borderTopLeftRadius: 24, borderTopRightRadius: 24 },
  content: { padding: spacing.xl, gap: spacing.md },
  icon: { width: 48, height: 48, borderRadius: 24, alignItems: "center", justifyContent: "center" },
  actions: { gap: spacing.sm, paddingTop: spacing.md },
});
