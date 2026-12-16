import { EMAIL_MAX_LENGTH, PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from "@pi-harbor/shared/relay";
import { type ReactNode, useRef, useState } from "react";
import { ActivityIndicator, Image, Keyboard, KeyboardAvoidingView, Modal, Pressable, ScrollView, StyleSheet, Text, type TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { displayName } from "../../app.json";
import brand from "../app/brand.png";
import { ArrowRight, Eye, EyeOff, Lock, Mail, ShieldCheck, Smartphone, X } from "../app/icons";
import { radii, spacing, type Theme, typography } from "../app/theme";
import { Button, Caption, Field, GroupHeading, Heading, IconButton, Notice, Paragraph } from "../app/ui";
import { gateMessageKey } from "../features/account/account-view-model";
import type { AccountController } from "../features/account/use-account";
import type { ScreenProps } from "./types";

/*
 * The account surfaces of the persistent shell (pairing design 2026-12-15 §3, §4):
 * a closable sign-in sheet, the recovery choice and the explicit manual
 * six-digit fallback. None of them is a gate: every destination stays mounted
 * and the shell opens these on demand.
 *
 * Closing a sheet unmounts its form, so a typed password or reset code never
 * survives the dismissal.
 */

type SheetProps = ScreenProps & {
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly children: ReactNode;
};

function Sheet({ theme, t, visible, onClose, children }: SheetProps) {
  const { bottom } = useSafeAreaInsets();
  if (!visible) return null;
  return (
    <Modal transparent animationType="slide" onRequestClose={onClose}>
      <KeyboardAvoidingView style={styles.overlay} behavior="padding">
        <Pressable style={StyleSheet.absoluteFill} accessible={false} onPress={onClose} />
        <ScrollView style={[styles.sheet, { backgroundColor: theme.palette.surface }]}
          contentContainerStyle={[styles.content, { paddingBottom: bottom + spacing.lg }]}
          keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag">
          <View style={styles.header}>
            <View style={styles.brand}>
              <Image source={brand} accessible={false} style={styles.mark} />
              <Heading theme={theme}>{displayName}</Heading>
            </View>
            <IconButton theme={theme} icon={X} label={t("common.cancel")} onPress={onClose} />
          </View>
          {children}
        </ScrollView>
      </KeyboardAvoidingView>
    </Modal>
  );
}

export type SignInSheetProps = ScreenProps & {
  readonly account: AccountController;
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly onRecover: () => void;
};

export function SignInSheet({ account, t, theme, visible, onClose, onRecover }: SignInSheetProps) {
  return (
    <Sheet theme={theme} t={t} visible={visible} onClose={onClose}>
      <SignInForm account={account} t={t} theme={theme} onRecover={onRecover} />
    </Sheet>
  );
}

function SignInForm({ account, t, theme, onRecover }: ScreenProps & {
  readonly account: AccountController; readonly onRecover: () => void;
}) {
  const [email, setEmail] = useState(account.signInEmail ?? account.view.email ?? "");
  const [password, setPassword] = useState("");
  const [revealed, setRevealed] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [edited, setEdited] = useState(false);
  const emailRef = useRef<React.ComponentRef<typeof TextInput>>(null);
  const passwordRef = useRef<React.ComponentRef<typeof TextInput>>(null);
  const address = email.trim();
  const emailError = !address ? t("settings.account.signIn.errorEmail")
    : address.length > EMAIL_MAX_LENGTH || !/^[^\s@]+@[^\s@]+$/.test(address)
      ? t("settings.account.signIn.errorEmailFormat") : undefined;
  const length = Array.from(password).length;
  const passwordError = !length ? t("settings.account.signIn.errorPassword")
    : length < PASSWORD_MIN_LENGTH || length > PASSWORD_MAX_LENGTH
      ? t("mobile.passwordLength", { min: PASSWORD_MIN_LENGTH, max: PASSWORD_MAX_LENGTH }) : undefined;

  function submit() {
    if (account.busy) return;
    setSubmitted(true);
    setRevealed(false);
    if (emailError || passwordError) {
      (emailError ? emailRef : passwordRef).current?.focus();
      return;
    }
    Keyboard.dismiss();
    setEdited(false);
    void account.signIn({ email: address, password });
  }

  return (
    <View style={styles.form}>
      <Paragraph theme={theme}>{t("mobile.signInHint")}</Paragraph>
      {!edited && account.noticeKey && <Notice theme={theme}>{t(account.noticeKey)}</Notice>}
      <Field theme={theme} icon={Mail} label={t("mobile.account.email")} value={email} inputRef={emailRef}
        placeholder={t("settings.account.signIn.emailPlaceholder")} autoComplete="username" keyboardType="email-address"
        returnKeyType="next" submitBehavior="submit" onSubmitEditing={() => passwordRef.current?.focus()}
        error={submitted ? emailError : undefined} editable={!account.busy}
        onChangeText={value => { setEmail(value); setEdited(true); }} />
      <Field theme={theme} icon={Lock} label={t("mobile.account.password")} value={password} inputRef={passwordRef}
        placeholder={t("settings.account.signIn.passwordPlaceholder")} autoComplete="current-password"
        returnKeyType="go" onSubmitEditing={submit} secureTextEntry={!revealed} editable={!account.busy}
        error={submitted ? passwordError : undefined} onChangeText={value => { setPassword(value); setEdited(true); }}
        trailing={<IconButton theme={theme} disabled={account.busy} icon={revealed ? EyeOff : Eye}
          label={t(revealed ? "settings.account.hidePassword" : "settings.account.showPassword")}
          onPress={() => setRevealed(value => !value)} />} />
      {!edited && account.failureKey && <Notice theme={theme} tone="danger">{t(account.failureKey)}</Notice>}
      {!edited && account.failureDetail && <Caption theme={theme}>{account.failureDetail}</Caption>}
      <Button theme={theme} icon={ArrowRight} loading={account.busy} onPress={submit}
        label={t(account.busy ? "settings.account.signIn.submitting" : "mobile.account.signInAction")} />
      <Button theme={theme} variant="secondary" onPress={onRecover} disabled={account.busy}
        label={t("mobile.recovery.title")} />
    </View>
  );
}

export type RecoverySheetProps = ScreenProps & {
  readonly account: AccountController;
  readonly visible: boolean;
  readonly onClose: () => void;
  /** A verified reset goes back to sign-in with the email filled (§4). */
  readonly onReset: () => void;
};

export function RecoverySheet({ account, t, theme, visible, onClose, onReset }: RecoverySheetProps) {
  return (
    <Sheet theme={theme} t={t} visible={visible} onClose={onClose}>
      <ResetForm account={account} t={t} theme={theme} onReset={onReset} />
      <View style={styles.guide}>
        <GroupHeading theme={theme}>{t("mobile.recovery.replacedTitle")}</GroupHeading>
        <Paragraph theme={theme}>{t("mobile.recovery.replacedBody")}</Paragraph>
        <GroupHeading theme={theme}>{t("mobile.recovery.lostTitle")}</GroupHeading>
        <Paragraph theme={theme}>{t("mobile.recovery.lostBody")}</Paragraph>
        <GroupHeading theme={theme}>{t("mobile.recovery.neitherTitle")}</GroupHeading>
        <Paragraph theme={theme}>{t("mobile.recovery.neitherBody")}</Paragraph>
      </View>
    </Sheet>
  );
}

function ResetForm({ account, t, theme, onReset }: ScreenProps & {
  readonly account: AccountController; readonly onReset: () => void;
}) {
  const [email, setEmail] = useState(account.signInEmail ?? account.view.email ?? "");
  const [resetCode, setResetCode] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const supported = account.capabilities?.passwordReset === true;
  const address = email.trim();
  const emailError = !address ? t("settings.account.signIn.errorEmail")
    : address.length > EMAIL_MAX_LENGTH || !/^[^\s@]+@[^\s@]+$/.test(address)
      ? t("settings.account.signIn.errorEmailFormat") : undefined;
  const codeError = !resetCode.trim() ? t("mobile.recovery.errorCode") : undefined;
  const length = Array.from(next).length;
  const passwordError = !length ? t("settings.account.signIn.errorPassword")
    : length < PASSWORD_MIN_LENGTH || length > PASSWORD_MAX_LENGTH
      ? t("mobile.passwordLength", { min: PASSWORD_MIN_LENGTH, max: PASSWORD_MAX_LENGTH }) : undefined;
  const confirmError = confirm === next ? undefined : t("mobile.recovery.errorMismatch");

  function submit() {
    if (account.busy || !supported) return;
    setSubmitted(true);
    if (emailError || codeError || passwordError || confirmError) return;
    Keyboard.dismiss();
    // §4: only a verified reset goes back to sign-in. A failure keeps this
    // sheet, the typed values and the controller's failure notice.
    void account.resetPassword({ email: address, resetCode: resetCode.trim(), newPassword: next })
      .then(onReset)
      .catch(() => undefined);
  }

  return (
    <View style={styles.form}>
      <GroupHeading theme={theme}>{t("mobile.recovery.forgotTitle")}</GroupHeading>
      <Paragraph theme={theme}>{t("mobile.recovery.forgotBody")}</Paragraph>
      {!supported && <Notice theme={theme}>{t("mobile.recovery.unavailable")}</Notice>}
      <Field theme={theme} icon={Mail} label={t("mobile.account.email")} value={email}
        placeholder={t("settings.account.signIn.emailPlaceholder")} autoComplete="username" keyboardType="email-address"
        editable={!account.busy && supported} error={submitted ? emailError : undefined}
        onChangeText={setEmail} />
      <Field theme={theme} icon={ShieldCheck} label={t("mobile.recovery.resetCode")} value={resetCode}
        autoComplete="one-time-code" editable={!account.busy && supported} secureTextEntry
        error={submitted ? codeError : undefined} onChangeText={setResetCode} />
      <Field theme={theme} icon={Lock} label={t("mobile.recovery.newPassword")} value={next}
        autoComplete="new-password" editable={!account.busy && supported} secureTextEntry
        error={submitted ? passwordError : undefined} onChangeText={setNext} />
      <Field theme={theme} icon={Lock} label={t("mobile.recovery.confirmPassword")} value={confirm}
        autoComplete="new-password" editable={!account.busy && supported} secureTextEntry
        returnKeyType="go" onSubmitEditing={submit} error={submitted ? confirmError : undefined}
        onChangeText={setConfirm} />
      {account.failureKey && <Notice theme={theme} tone="danger">{t(account.failureKey)}</Notice>}
      {account.failureDetail && <Caption theme={theme}>{account.failureDetail}</Caption>}
      <Button theme={theme} icon={ArrowRight} loading={account.busy} disabled={!supported} onPress={submit}
        label={t(account.busy ? "mobile.recovery.submitting" : "mobile.recovery.submit")} />
      <Button theme={theme} variant="secondary" onPress={onReset} disabled={account.busy}
        label={t("mobile.recovery.notNow")} />
    </View>
  );
}

/** The explicit compatibility path for older clients (pairing design §5). */
export function ControlCodePanel({ account, t, theme }: ScreenProps & { readonly account: AccountController }) {
  const state = account.controlCode;
  const generating = state.kind === "generating";
  return (
    <View style={{ gap: spacing.md }}>
      <GroupHeading theme={theme}>{t("mobile.devices.manualCode")}</GroupHeading>
      <Paragraph theme={theme}>{t("mobile.devices.manualCodeHint")}</Paragraph>
      {state.kind === "showing" && (
        <View style={[styles.codePanel, { backgroundColor: theme.palette.surfaceRaised }]}>
          <Text accessibilityLabel={state.code.split("").join(" ")} adjustsFontSizeToFit numberOfLines={1}
            style={[styles.code, { color: theme.palette.textPrimary }]}>{state.code}</Text>
          <Caption theme={theme}>
            {t("settings.account.controlCode.expires", { time: new Date(state.expiresAt).toLocaleTimeString() })}
          </Caption>
        </View>
      )}
      {state.kind === "expired" && <Notice theme={theme}>{t("settings.account.controlCode.expired")}</Notice>}
      {state.kind === "failed" && <Notice theme={theme} tone="danger">{t("settings.account.controlCode.failed")}</Notice>}
      <Button theme={theme} icon={ShieldCheck} variant="secondary" loading={generating}
        label={t(generating ? "mobile.account.working" : "settings.account.controlCode.generate")}
        onPress={account.generateControlCode} disabled={account.busy} />
    </View>
  );
}

/**
 * What the Sessions tab shows instead of a protected list while the account
 * cannot reach a computer: the requirement, never a stale transcript (§3).
 */
export function SessionsRequirement({ account, t, theme, onOpenSignIn, onOpenDevices }: ScreenProps & {
  readonly account: AccountController;
  readonly onOpenSignIn: () => void;
  readonly onOpenDevices: () => void;
}) {
  const gate = account.view.gate;
  const messageKey = gateMessageKey(gate);
  const p = theme.palette;
  return (
    <View style={styles.requirement}>
      <Smartphone size={30} color={p.textSecondary} strokeWidth={1.7} />
      {gate.kind === "starting" && <ActivityIndicator color={p.accent} />}
      {messageKey && <Notice theme={theme} tone={gate.kind === "unusable" || gate.kind === "blocked" ? "danger" : "muted"}>
        {t(messageKey)}
      </Notice>}
      {gate.kind === "signIn" && (
        <Button theme={theme} icon={ArrowRight} onPress={onOpenSignIn} label={t("mobile.account.signInAction")} />
      )}
      {account.retryStartup && (
        <Button theme={theme} onPress={account.retryStartup} label={t("mobile.hosts.retry")} />
      )}
      {gate.kind === "waitingForDesktop" && (
        <Button theme={theme} icon={ArrowRight} onPress={onOpenDevices} label={t("mobile.devices.chooseComputer")} />
      )}
      {account.failureKey && <Notice theme={theme} tone="danger">{t(account.failureKey)}</Notice>}
      {account.failureDetail && <Caption theme={theme}>{account.failureDetail}</Caption>}
    </View>
  );
}

const styles = StyleSheet.create({
  overlay: { flex: 1, justifyContent: "flex-end", alignItems: "center", backgroundColor: "rgba(0,0,0,0.48)" },
  sheet: { width: "100%", maxWidth: 520, maxHeight: "92%", flexGrow: 0, borderTopLeftRadius: 24, borderTopRightRadius: 24 },
  content: { padding: spacing.xl, gap: spacing.md },
  header: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: spacing.md },
  brand: { flexDirection: "row", alignItems: "center", gap: spacing.sm, flexShrink: 1 },
  mark: { width: 32, height: 32 },
  form: { gap: spacing.md },
  guide: { gap: spacing.sm, borderTopWidth: StyleSheet.hairlineWidth, paddingTop: spacing.md },
  codePanel: { alignItems: "center", padding: spacing.lg, borderRadius: radii.sm, gap: spacing.xs },
  code: { fontFamily: "monospace", fontWeight: "700", fontSize: 42, textAlign: "center", width: "100%" },
  requirement: { flex: 1, alignItems: "center", justifyContent: "center", gap: spacing.md, padding: spacing.xl },
});
