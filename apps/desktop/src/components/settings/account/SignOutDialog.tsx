/**
 * The one sign-out confirmation on the account surface (design P-19, P-20).
 *
 * Signing out is the only way to hand this machine to another account, and the
 * only way out of a stopped or removed device (P-21). The identity card and the
 * alert card both open this dialog.
 */
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "../../ui";
import {
  accountClient,
  toAccountFailure,
  type AccountFailure,
} from "../../../features/account/account-client";
import { applyAccountState } from "../../../features/account/useAccountState";
import { AccountDialog } from "./AccountDialog";

export function SignOutDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<AccountFailure | null>(null);

  const signOut = async () => {
    setBusy(true);
    setFailure(null);
    try {
      applyAccountState(await accountClient.signOut());
      onClose();
    } catch (error) {
      setFailure(toAccountFailure(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <AccountDialog
      titleId="account-sign-out-title"
      title={t("settings.account.signOutTitle")}
      busy={busy}
      onClose={onClose}
      footer={
        <>
          <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
            {t("settings.account.cancel")}
          </Button>
          <Button
            type="button"
            variant="primary"
            disabled={busy}
            onClick={() => void signOut()}
          >
            {busy ? t("settings.account.busy") : t("settings.account.signOut")}
          </Button>
        </>
      }
    >
      <p className="settings-row-detail">{t("settings.account.signOutBody")}</p>
      {failure ? (
        <p className="settings-row-detail" role="alert">
          {t(failure.messageKey)}
        </p>
      ) : null}
    </AccountDialog>
  );
}
