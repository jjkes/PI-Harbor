/**
 * Resetting a forgotten password (design §4).
 *
 * This is its own operation: an email, a one-time reset code from the relay
 * administrator, and a new password. It is not an activation code, a control
 * code or a recovery key, and login success alone is never proof of a reset.
 * Without strict reset support the dialog explains the administrator path
 * instead of claiming a password changed.
 */
import { useEffect, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Button, Input, PasswordInput } from "../../ui";
import {
  validatePasswordReset,
  type PasswordResetField,
  type PasswordResetFormState,
} from "../../../features/account/account-view-model";
import {
  accountClient,
  toAccountFailure,
  type AccountFailure,
} from "../../../features/account/account-client";
import { AccountDialog } from "./AccountDialog";

const EMPTY: PasswordResetFormState = { email: "", resetCode: "", newPassword: "", confirm: "" };

export function PasswordResetDialog({
  onClose,
  onDone,
}: {
  onClose: () => void;
  /** The verified email, so sign-in can start with it filled. */
  onDone?: (email: string) => void;
}) {
  const { t } = useTranslation();
  const [form, setForm] = useState<PasswordResetFormState>(EMPTY);
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<AccountFailure | null>(null);
  const [done, setDone] = useState(false);
  const [supported, setSupported] = useState<boolean | null>(null);

  useEffect(() => {
    let cancelled = false;
    void accountClient
      .accountCapabilities()
      .then((reply) => {
        if (!cancelled) setSupported(reply.passwordReset);
      })
      .catch(() => {
        if (!cancelled) setSupported(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const validation = validatePasswordReset(form);
  const error = (field: PasswordResetField): string | null =>
    submitted ? (validation.errors[field] ?? null) : null;

  const update = (patch: Partial<PasswordResetFormState>) => {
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
      const email = form.email.trim();
      await accountClient.resetPassword({
        email,
        resetCode: form.resetCode.trim(),
        newPassword: form.newPassword,
      });
      // The code is consumed once; nothing secret stays in the form.
      setForm({ email, resetCode: "", newPassword: "", confirm: "" });
      setDone(true);
      onDone?.(email);
    } catch (caught) {
      setFailure(toAccountFailure(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <AccountDialog
      titleId="account-password-reset-title"
      title={t("settings.account.hub.resetPassword.title")}
      busy={busy}
      onClose={onClose}
      footer={
        <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
          {done ? t("settings.account.hub.reset.backToSignIn") : t("settings.account.cancel")}
        </Button>
      }
    >
      {supported === false ? (
        <p className="settings-row-detail" role="status">
          {t("settings.account.hub.reset.unsupported")}
        </p>
      ) : done ? (
        <p className="settings-row-detail" role="status">
          {t("settings.account.hub.reset.done")}
        </p>
      ) : (
        <form className="account-hub-form space-y-3" onSubmit={(event) => void submit(event)}>
          <p className="settings-row-detail">{t("settings.account.hub.resetPassword.hint")}</p>
          <p className="settings-row-detail">{t("settings.account.hub.reset.otherDevices")}</p>

          <label className="block space-y-1.5">
            <span className="text-sm text-text-secondary">{t("settings.account.signIn.email")}</span>
            <Input
              type="email"
              autoComplete="username"
              value={form.email}
              aria-label={t("settings.account.signIn.email")}
              aria-invalid={error("email") !== null || undefined}
              disabled={busy}
              onChange={(event) => update({ email: event.target.value })}
            />
          </label>
          {error("email") ? (
            <p className="settings-row-detail" role="alert">
              {t(error("email") as string)}
            </p>
          ) : null}

          <label className="block space-y-1.5">
            <span className="text-sm text-text-secondary">
              {t("settings.account.hub.reset.code")}
            </span>
            <Input
              value={form.resetCode}
              className="font-mono"
              autoComplete="off"
              spellCheck={false}
              aria-label={t("settings.account.hub.reset.code")}
              aria-invalid={error("resetCode") !== null || undefined}
              disabled={busy}
              onChange={(event) => update({ resetCode: event.target.value })}
            />
          </label>
          {error("resetCode") ? (
            <p className="settings-row-detail" role="alert">
              {t(error("resetCode") as string)}
            </p>
          ) : null}

          <label className="block space-y-1.5">
            <span className="text-sm text-text-secondary">
              {t("settings.account.hub.reset.newPassword")}
            </span>
            <PasswordInput
              autoComplete="new-password"
              value={form.newPassword}
              showLabel={t("settings.account.showPassword")}
              hideLabel={t("settings.account.hidePassword")}
              aria-label={t("settings.account.hub.reset.newPassword")}
              aria-invalid={error("newPassword") !== null || undefined}
              disabled={busy}
              onChange={(event) => update({ newPassword: event.target.value })}
            />
          </label>
          {error("newPassword") ? (
            <p className="settings-row-detail" role="alert">
              {t(error("newPassword") as string)}
            </p>
          ) : null}

          <label className="block space-y-1.5">
            <span className="text-sm text-text-secondary">
              {t("settings.account.hub.reset.confirm")}
            </span>
            <PasswordInput
              autoComplete="new-password"
              value={form.confirm}
              showLabel={t("settings.account.showPassword")}
              hideLabel={t("settings.account.hidePassword")}
              aria-label={t("settings.account.hub.reset.confirm")}
              aria-invalid={error("confirm") !== null || undefined}
              disabled={busy}
              onChange={(event) => update({ confirm: event.target.value })}
            />
          </label>
          {error("confirm") ? (
            <p className="settings-row-detail" role="alert">
              {t(error("confirm") as string)}
            </p>
          ) : null}

          {failure ? (
            <p className="settings-row-detail" role="alert">
              {t(failure.messageKey)}
            </p>
          ) : null}

          <Button type="submit" variant="primary" disabled={busy || !validation.valid}>
            {busy ? t("settings.account.busy") : t("settings.account.hub.resetPassword.action")}
          </Button>
        </form>
      )}
    </AccountDialog>
  );
}
