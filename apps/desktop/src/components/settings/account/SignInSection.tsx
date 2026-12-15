/**
 * Signing in to the account from Settings.
 *
 * Email and password only; a setup code is an optional disclosure for the first
 * device of an account. Nothing here can be pointed at a different service — the
 * build either has the account feature or it does not, which the page decides
 * before this section renders.
 */
import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Button, Input, PasswordInput } from "../../ui";
import { SettingsCard } from "../../../features/settings/primitives";
import {
  signInRequest,
  validateSignIn,
  type SignInField,
  type SignInFormState,
} from "../../../features/account/account-view-model";
import { accountClient, toAccountFailure, type AccountFailure } from "../../../features/account/account-client";
import { applyAccountState } from "../../../features/account/useAccountState";

const EMPTY_FORM: SignInFormState = {
  email: "",
  password: "",
  setupCode: "",
  setupMode: false,
};

export function SignInSection({ initialEmail = "" }: { initialEmail?: string }) {
  const { t } = useTranslation();
  const [form, setForm] = useState<SignInFormState>({ ...EMPTY_FORM, email: initialEmail });
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<AccountFailure | null>(null);

  const validation = validateSignIn(form);
  const fieldError = (field: SignInField): string | null =>
    submitted ? (validation.errors[field] ?? null) : null;

  const update = (patch: Partial<SignInFormState>) => {
    setForm((current) => ({ ...current, ...patch }));
    setFailure(null);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setSubmitted(true);
    setFailure(null);
    if (!validation.valid || busy) return;
    setBusy(true);
    try {
      applyAccountState(await accountClient.signIn(signInRequest(form)));
    } catch (error) {
      setFailure(toAccountFailure(error));
    } finally {
      setBusy(false);
    }
  };

  const emailError = fieldError("email");
  const passwordError = fieldError("password");
  const setupCodeError = fieldError("setupCode");

  return (
    <SettingsCard title={t("settings.account.signIn.title")} description={t("settings.account.signIn.description")}>
      <form className="settings-row" onSubmit={(event) => void submit(event)}>
        <div className="settings-row-copy space-y-3">
          <div className="space-y-1.5">
            <label className="block space-y-1.5">
              <span className="text-sm text-text-secondary">
                {t("settings.account.signIn.email")}
              </span>
              <Input
                type="email"
                autoComplete="username"
                value={form.email}
                placeholder={t("settings.account.signIn.emailPlaceholder")}
                aria-label={t("settings.account.signIn.email")}
                aria-invalid={emailError !== null || undefined}
                disabled={busy}
                onChange={(event) => update({ email: event.target.value })}
              />
            </label>
            {emailError ? (
              <p className="settings-row-detail" role="alert">
                {t(emailError)}
              </p>
            ) : null}
          </div>

          <div className="space-y-1.5">
            <label className="block space-y-1.5">
              <span className="text-sm text-text-secondary">
                {t("settings.account.signIn.password")}
              </span>
              <PasswordInput
                autoComplete="current-password"
                value={form.password}
                placeholder={t("settings.account.signIn.passwordPlaceholder")}
                aria-label={t("settings.account.signIn.password")}
                aria-invalid={passwordError !== null || undefined}
                showLabel={t("settings.account.showPassword")}
                hideLabel={t("settings.account.hidePassword")}
                disabled={busy}
                onChange={(event) => update({ password: event.target.value })}
              />
            </label>
            {passwordError ? (
              <p className="settings-row-detail" role="alert">
                {t(passwordError)}
              </p>
            ) : null}
          </div>

          {form.setupMode ? (
            <div className="space-y-1.5">
              <label className="block space-y-1.5">
                <span className="text-sm text-text-secondary">
                  {t("settings.account.signIn.setupCode")}
                </span>
                <Input
                  value={form.setupCode}
                  placeholder={t("settings.account.signIn.setupCodePlaceholder")}
                  aria-label={t("settings.account.signIn.setupCode")}
                  aria-invalid={setupCodeError !== null || undefined}
                  className="font-mono"
                  disabled={busy}
                  onChange={(event) => update({ setupCode: event.target.value })}
                />
              </label>
              {setupCodeError ? (
                <p className="settings-row-detail" role="alert">
                  {t(setupCodeError)}
                </p>
              ) : null}
              <p className="settings-row-detail">{t("settings.account.signIn.setupCodeHint")}</p>
            </div>
          ) : null}

          {failure ? (
            <p className="settings-row-detail" role="alert">
              {t(failure.messageKey)}
            </p>
          ) : null}
        </div>

        <div className="settings-row-control flex-col items-end gap-2">
          <Button type="submit" variant="primary" disabled={busy || !validation.valid}>
            {busy ? t("settings.account.signIn.submitting") : t("settings.account.signIn.submit")}
          </Button>
          <Button
            type="button"
            variant="ghost"
            aria-expanded={form.setupMode}
            disabled={busy}
            onClick={() => update({ setupMode: !form.setupMode, setupCode: "" })}
          >
            {form.setupMode
              ? t("settings.account.signIn.setupCodeHide")
              : t("settings.account.signIn.setupCodeToggle")}
          </Button>
        </div>
      </form>
    </SettingsCard>
  );
}
