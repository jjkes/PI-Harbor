import { EMAIL_MAX_LENGTH, PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from "@pi-harbor/shared/relay";
import { useRef, useState } from "react";
import { ActivityIndicator, Image, Keyboard, StyleSheet, Text, type TextInput, View } from "react-native";
import { displayName } from "../../app.json";
import brand from "../app/brand.png";
import { ArrowRight, Eye, EyeOff, Lock, Mail, Server, ShieldCheck } from "../app/icons";
import { radii, spacing, typography } from "../app/theme";
import { Button, Caption, Field, GroupHeading, Heading, IconButton, Notice, Paragraph, ReadOnlyRow, Screen } from "../app/ui";
import { gateMessageKey } from "../features/account/account-view-model";
import type { AccountController } from "../features/account/use-account";
import { SignOutAction } from "./SignOutAction";
import type { ScreenProps } from "./types";

export type AccountGateScreenProps = ScreenProps & { readonly account: AccountController };

export function AccountGateScreen({ account, t, theme }: AccountGateScreenProps) {
  const gate = account.view.gate;
  const messageKey = gateMessageKey(gate);
  const starting = gate.kind === "starting";
  const waiting = gate.kind === "waitingForDesktop";
  const canSignOut = waiting || gate.kind === "removed" || gate.kind === "blocked" ||
    gate.kind === "recoveryReview" || gate.kind === "createOnDesktop";
  return (
    <Screen theme={theme} centered>
      <View style={styles.brand}>
        <Image source={brand} accessible={false} style={styles.mark} />
        <Heading theme={theme}>{displayName}</Heading>
        {gate.kind === "signIn" && <Text style={[typography.body, styles.hint, { color: theme.palette.textSecondary }]}>
          {t("mobile.signInHint")}
        </Text>}
      </View>
      {gate.kind === "signIn" ? <SignInForm account={account} t={t} theme={theme} /> : (
        <>
          {starting && <ActivityIndicator color={theme.palette.accent} />}
          {waiting ? <ControlCodePanel account={account} t={t} theme={theme} /> : messageKey && (
            <Notice theme={theme} tone={gate.kind === "unusable" || gate.kind === "blocked" ? "danger" : "muted"}>
              {t(messageKey)}
            </Notice>
          )}
          {account.failureKey && <Notice theme={theme} tone="danger">{t(account.failureKey)}</Notice>}
          {canSignOut && <SignOutAction account={account} t={t} theme={theme} />}
        </>
      )}
    </Screen>
  );
}

function SignInForm({ account, t, theme }: AccountGateScreenProps) {
  const [email, setEmail] = useState(account.view.email ?? "");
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
      <Button theme={theme} icon={ArrowRight} loading={account.busy} onPress={submit}
        label={t(account.busy ? "settings.account.signIn.submitting" : "mobile.account.signInAction")} />
      <View style={[styles.relay, { borderColor: theme.palette.border }]}>
        <ReadOnlyRow theme={theme} icon={Server} label={t("mobile.settings.relayAddress")}
          value={account.view.relayAddress ?? t("mobile.relayNotConfigured")} hint={t("mobile.settings.relayFixed")} />
      </View>
    </View>
  );
}

export function ControlCodePanel({ account, t, theme }: AccountGateScreenProps) {
  const state = account.controlCode;
  const generating = state.kind === "generating";
  const waiting = account.view.gate.kind === "waitingForDesktop";
  return (
    <View style={{ gap: spacing.md }}>
      <GroupHeading theme={theme}>{t("settings.account.controlCode.title")}</GroupHeading>
      <Paragraph theme={theme}>{t("settings.account.controlCode.showHint")}</Paragraph>
      {state.kind === "showing" && (
        <View style={[styles.codePanel, { backgroundColor: theme.palette.surfaceRaised }]}>
          <Text accessibilityLabel={state.code.split("").join(" ")} adjustsFontSizeToFit numberOfLines={1}
            style={[styles.code, { color: theme.palette.textPrimary }]}>{state.code}</Text>
          <Caption theme={theme}>
            {t("settings.account.controlCode.expires", { time: new Date(state.expiresAt).toLocaleTimeString() })}
          </Caption>
          {waiting && <Caption theme={theme}>{t("settings.account.controlCode.waiting")}</Caption>}
        </View>
      )}
      {state.kind === "expired" && <Notice theme={theme}>{t("settings.account.controlCode.expired")}</Notice>}
      {state.kind === "failed" && <Notice theme={theme} tone="danger">{t("settings.account.controlCode.failed")}</Notice>}
      <Button theme={theme} icon={ShieldCheck} variant={waiting ? "primary" : "secondary"} loading={generating}
        label={t(generating ? "mobile.account.working" : "settings.account.controlCode.generate")}
        onPress={account.generateControlCode} disabled={account.busy} />
    </View>
  );
}

const styles = StyleSheet.create({
  brand: { alignItems: "center", gap: spacing.sm },
  mark: { width: 80, height: 80 },
  hint: { textAlign: "center", maxWidth: 320 },
  form: { gap: 20 },
  relay: { borderTopWidth: StyleSheet.hairlineWidth, paddingTop: spacing.sm },
  codePanel: { alignItems: "center", padding: spacing.lg, borderRadius: radii.sm, gap: spacing.xs },
  code: { fontFamily: "monospace", fontWeight: "700", fontSize: 42, textAlign: "center", width: "100%" },
});
