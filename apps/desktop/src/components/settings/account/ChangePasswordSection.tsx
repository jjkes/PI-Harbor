/**
 * Account password change (design §7.4, the one Advanced control).
 *
 * The form mirrors `validatePasswordChange` closely enough to catch a typo
 * before the round trip; the explanation of the length rule stays reachable
 * from the field's help mark instead of occupying a permanent line.
 */
import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Button, Field, PasswordInput } from "../../ui";
import {
  validatePasswordChange,
  type PasswordChangeFormState,
} from "../../../features/account/account-view-model";
import {
  accountClient,
  toAccountFailure,
  type AccountFailure,
} from "../../../features/account/account-client";
import { applyAccountState } from "../../../features/account/useAccountState";

export function ChangePasswordSection() {
  const { t } = useTranslation();
  const [form, setForm] = useState<PasswordChangeFormState>({ current: "", next: "" });
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<AccountFailure | null>(null);
  const [changed, setChanged] = useState(false);

  const validation = validatePasswordChange(form);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!validation.valid || busy) return;
    setBusy(true);
    setFailure(null);
    setChanged(false);
    try {
      applyAccountState(await accountClient.changePassword(form));
      setForm({ current: "", next: "" });
      setChanged(true);
    } catch (error) {
      setFailure(toAccountFailure(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="settings-row" onSubmit={(event) => void submit(event)}>
      <div className="settings-row-copy space-y-3">
        <Field label={t("settings.account.advanced.current")}>
          <PasswordInput
            autoComplete="current-password"
            value={form.current}
            showLabel={t("settings.account.showPassword")}
            hideLabel={t("settings.account.hidePassword")}
            disabled={busy}
            onChange={(event) =>
              setForm((current) => ({ ...current, current: event.target.value }))
            }
          />
        </Field>
        <Field
          label={t("settings.account.advanced.next")}
          hint={t("settings.account.advanced.hint")}
        >
          <PasswordInput
            autoComplete="new-password"
            value={form.next}
            showLabel={t("settings.account.showPassword")}
            hideLabel={t("settings.account.hidePassword")}
            disabled={busy}
            onChange={(event) =>
              setForm((current) => ({ ...current, next: event.target.value }))
            }
          />
        </Field>
        {failure ? (
          <p className="settings-row-detail" role="alert">
            {t(failure.messageKey)}
          </p>
        ) : null}
        {changed ? (
          <p className="settings-row-detail" role="status">
            {t("settings.account.advanced.changed")}
          </p>
        ) : null}
      </div>
      <div className="settings-row-control">
        <Button type="submit" variant="primary" disabled={busy || !validation.valid}>
          {busy ? t("settings.account.busy") : t("settings.account.advanced.submit")}
        </Button>
      </div>
    </form>
  );
}
