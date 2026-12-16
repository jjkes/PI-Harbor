import { type ReactNode, type Ref, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, TextInput, type TextInputProps, View } from "react-native";
import { ChevronRight, CircleAlert, Info, type LucideIcon } from "./icons";
import { radii, spacing, type Theme, typography } from "./theme";

type Content = { theme: Theme; children: ReactNode };

export function Screen({ theme, children, centered }: Content & { centered?: boolean }) {
  return (
    <ScrollView style={{ backgroundColor: theme.palette.background }}
      contentContainerStyle={[styles.screen, centered && styles.centered]}
      keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag">
      {children}
    </ScrollView>
  );
}

export function Heading({ theme, children }: Content) {
  return <Text accessibilityRole="header" style={[typography.title, { color: theme.palette.textPrimary }]}>{children}</Text>;
}

export function GroupHeading({ theme, children }: Content) {
  return (
    <Text style={[typography.subtitle, { color: theme.palette.textPrimary, marginTop: spacing.sm }]}
      accessibilityRole="header">{children}</Text>
  );
}

export function Paragraph({ theme, children }: Content) {
  return <Text style={[typography.body, { color: theme.palette.textSecondary }]}>{children}</Text>;
}

export function Caption({ theme, children }: Content) {
  return <Text style={[typography.caption, { color: theme.palette.textMuted }]}>{children}</Text>;
}

export function Notice({ theme, tone = "muted", children }: Content & { tone?: "muted" | "danger" }) {
  const p = theme.palette;
  const error = tone === "danger";
  const color = error ? p.danger : p.textSecondary;
  const Icon = error ? CircleAlert : Info;
  return (
    <View accessible accessibilityRole={error ? "alert" : "text"} accessibilityLiveRegion={error ? "polite" : "none"}
      style={[styles.notice, { backgroundColor: error ? p.dangerSurface : p.surfaceRaised }]}>
      <Icon size={19} color={color} />
      <Text style={[typography.label, { flex: 1, fontWeight: "400", color }]}>{children}</Text>
    </View>
  );
}

export function EmptyState({ theme, icon: Icon, title, children }: {
  theme: Theme; icon: LucideIcon; title: string; children?: ReactNode;
}) {
  return (
    <View style={styles.empty}>
      <View style={[styles.emptyIcon, { backgroundColor: theme.palette.surfaceRaised }]}>
        <Icon color={theme.palette.textSecondary} size={30} strokeWidth={1.7} />
      </View>
      <Text style={[typography.subtitle, { color: theme.palette.textPrimary, textAlign: "center" }]}>{title}</Text>
      {children}
    </View>
  );
}

export type FieldProps = Pick<TextInputProps, "value" | "onChangeText" | "editable" | "keyboardType" |
  "secureTextEntry" | "placeholder" | "autoComplete" | "returnKeyType" | "onSubmitEditing" | "submitBehavior"> & {
  theme: Theme;
  label: string;
  inputRef?: Ref<React.ComponentRef<typeof TextInput>>;
  icon?: LucideIcon;
  trailing?: ReactNode;
  error?: string;
  onBlur?: () => void;
};

export function Field({ theme, label, error, inputRef, icon: Icon, trailing, editable = true, onBlur, ...input }: FieldProps) {
  const [focused, setFocused] = useState(false);
  const p = theme.palette;
  const borderColor = error ? p.danger : focused ? p.accent : p.border;
  return (
    <View style={{ gap: spacing.sm }}>
      <Text style={[typography.label, { color: p.textPrimary }]}>{label}</Text>
      <View style={[styles.field, { borderColor, backgroundColor: p.surface }]}>
        {Icon && <Icon size={20} color={focused || error ? borderColor : p.textMuted} />}
        <TextInput {...input} ref={inputRef} autoCapitalize="none" autoCorrect={false} editable={editable}
          accessibilityLabel={label} accessibilityHint={error} placeholderTextColor={p.textMuted}
          onFocus={() => setFocused(true)} onBlur={() => { setFocused(false); onBlur?.(); }}
          style={[styles.input, typography.body, { color: editable ? p.textPrimary : p.textMuted }]} />
        {trailing}
      </View>
      {error && <Text accessibilityRole="alert" accessibilityLiveRegion="polite"
        style={[typography.caption, { color: p.danger }]}>{error}</Text>}
    </View>
  );
}

export type ButtonProps = {
  theme: Theme;
  label: string;
  onPress: () => void;
  icon?: LucideIcon;
  variant?: "primary" | "secondary" | "danger" | "destructive";
  disabled?: boolean;
  loading?: boolean;
  selected?: boolean;
};

export function Button({ theme, label, onPress, icon: Icon, variant = "primary", disabled, loading, selected }: ButtonProps) {
  const p = theme.palette;
  const [backgroundColor, color] = {
    primary: [p.accent, p.accentText], secondary: [p.surfaceRaised, p.textPrimary],
    danger: [p.dangerSurface, p.danger], destructive: [p.danger, p.background],
  }[variant];
  const inactive = Boolean(disabled || loading);
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled: inactive, selected, busy: loading }}
      disabled={inactive} onPress={onPress} style={({ pressed }) => [styles.button,
        { backgroundColor, opacity: disabled && !loading ? 0.5 : pressed ? 0.76 : 1 }]}>
      {loading ? <ActivityIndicator color={color} /> : Icon && <Icon size={19} color={color} />}
      <Text style={[typography.subtitle, { flexShrink: 1, textAlign: "center", color }]}>{label}</Text>
    </Pressable>
  );
}

export function IconButton({ theme, label, onPress, icon: Icon, disabled, loading, filled, selected, role = "button" }: Pick<ButtonProps,
  "theme" | "label" | "onPress" | "disabled" | "loading"> & {
  icon: LucideIcon; filled?: boolean;
  /** A two-state control such as the conversation's “关注” bell (§6.1). */
  role?: "button" | "switch";
  selected?: boolean;
}) {
  const p = theme.palette;
  const inactive = Boolean(disabled || loading);
  const color = filled ? p.accentText : p.textSecondary;
  const state = role === "switch"
    ? { disabled: inactive, busy: loading, checked: selected === true }
    : { disabled: inactive, busy: loading };
  return (
    <Pressable accessibilityRole={role} accessibilityLabel={label} accessibilityState={state}
      disabled={inactive} onPress={onPress} style={({ pressed }) => [styles.iconButton, {
        backgroundColor: filled ? p.accent : pressed ? p.surfaceRaised : "transparent",
        opacity: disabled && !loading ? 0.42 : pressed ? 0.75 : 1,
      }]}>
      {loading ? <ActivityIndicator color={color} /> : <Icon size={22} color={color} />}
    </Pressable>
  );
}

export function ReadOnlyRow({ theme, label, value, hint, icon: Icon }: {
  theme: Theme; label: string; value: string; hint?: string; icon?: LucideIcon;
}) {
  const p = theme.palette;
  return (
    <View style={styles.readOnly}>
      {Icon && <Icon size={19} color={p.textMuted} />}
      <View style={{ flex: 1, gap: spacing.xs }}>
        <Text style={[typography.label, { color: p.textSecondary }]}>{label}</Text>
        <Text style={[typography.body, { color: p.textPrimary }]} selectable>{value}</Text>
        {hint && <Caption theme={theme}>{hint}</Caption>}
      </View>
    </View>
  );
}

export type ListRowProps = {
  theme: Theme; title: string; detail?: string; onPress?: () => void;
  icon?: LucideIcon; tone?: "success" | "warning" | "danger"; meta?: string;
};

export function ListRow({ theme, title, detail, onPress, icon: Icon, tone, meta }: ListRowProps) {
  const p = theme.palette;
  const color = tone ? p[tone] : p.textMuted;
  const body = (
    <>
      {Icon && <View style={[styles.rowIcon, { backgroundColor: tone ? p[`${tone}Surface`] : p.surfaceRaised }]}>
        <Icon size={20} color={color} />
      </View>}
      <View style={{ flex: 1, gap: spacing.xs }}>
        <Text style={[typography.body, { color: p.textPrimary, fontWeight: "600" }]}>{title}</Text>
        {detail && <Text style={[typography.caption, { color }]}>{detail}</Text>}
        {meta && <Caption theme={theme}>{meta}</Caption>}
      </View>
      {onPress && <ChevronRight size={18} color={p.textMuted} />}
    </>
  );
  if (!onPress) return <View style={styles.row}>{body}</View>;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={title} accessibilityHint={[detail, meta].filter(Boolean).join(" · ")}
      onPress={onPress} style={({ pressed }) => [styles.row, { backgroundColor: pressed ? p.surfaceRaised : p.surface }]}>
      {body}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  screen: {
    flexGrow: 1, alignSelf: "center", width: "100%", maxWidth: 720, paddingHorizontal: 20,
    paddingTop: spacing.lg, paddingBottom: 32, gap: spacing.md,
  },
  centered: { justifyContent: "center", maxWidth: 480, paddingHorizontal: spacing.xl, gap: spacing.xl },
  notice: { flexDirection: "row", gap: spacing.sm, borderRadius: radii.sm, padding: spacing.md },
  empty: { alignItems: "center", paddingVertical: 40, paddingHorizontal: spacing.lg, gap: spacing.md },
  emptyIcon: { width: 64, height: 64, borderRadius: 32, alignItems: "center", justifyContent: "center" },
  field: {
    flexDirection: "row", alignItems: "center", borderWidth: 1.5, borderRadius: radii.md,
    paddingLeft: spacing.lg, paddingRight: spacing.xs, gap: spacing.sm, minHeight: 56,
  },
  input: { flex: 1, paddingVertical: spacing.sm, minHeight: spacing.touchTarget },
  button: {
    flexDirection: "row", gap: spacing.sm, alignItems: "center", justifyContent: "center", maxWidth: "100%",
    minHeight: 52, borderRadius: radii.md, paddingHorizontal: spacing.lg, paddingVertical: spacing.md,
  },
  iconButton: {
    width: spacing.touchTarget, height: spacing.touchTarget, borderRadius: spacing.xl,
    alignItems: "center", justifyContent: "center",
  },
  readOnly: { flexDirection: "row", gap: spacing.md, paddingVertical: spacing.sm },
  row: { flexDirection: "row", alignItems: "center", gap: spacing.md, minHeight: 64, padding: spacing.md, borderRadius: radii.sm },
  rowIcon: { width: 40, height: 40, borderRadius: radii.md, alignItems: "center", justifyContent: "center" },
});
