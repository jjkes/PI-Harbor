/**
 * Security notices for the account surface (design §7.4 P-19).
 *
 * The page shows two sources here: the reason the account feature stopped
 * (`disabledReason`), and the notices Main derives from the trust chain
 * (`alerts`). Only the three reasons that stop the account feature announce
 * themselves (`role="alert"`); the chain reset and every notice stay polite
 * (`role="status"`), so a recovery reminder never interrupts.
 *
 * Every notice can be dismissed on this device (`dismissAlert`), and a stopped
 * or removed device gets the one way out it has — signing out (P-21).
 */
import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { AccountState } from "@pi-harbor/shared";
import { Button } from "../../ui";
import { SettingsCard } from "../../../features/settings/primitives";
import {
  ALERT_DISMISS_ARIA_KEY,
  ALERT_DISMISS_KEY,
  alertCopyParams,
  alertLabelKey,
  alertRole,
  alertSignOutAvailable,
  disabledReasonKey,
  disabledReasonRole,
  sortAlertsForDisplay,
} from "../../../features/account/account-view-model";
import {
  accountClient,
  toAccountFailure,
  type AccountFailure,
} from "../../../features/account/account-client";
import { mutateAccountState } from "../../../features/account/useAccountState";
import { SignOutDialog } from "./SignOutDialog";

export function AccountAlerts({ state }: { state: AccountState }) {
  const { t } = useTranslation();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [failure, setFailure] = useState<AccountFailure | null>(null);
  const [signOutOpen, setSignOutOpen] = useState(false);
  const reason = state.disabledReason;
  const reasonKey = reason === undefined ? null : disabledReasonKey(reason);
  const alerts = sortAlertsForDisplay(state.alerts);
  const canSignOut = alertSignOutAvailable(state);
  if (reasonKey === null && alerts.length === 0) return null;

  const fallbackDevice = t("settings.account.alerts.deviceUnknown");

  const dismiss = async (alertId: string) => {
    if (busyId !== null) return;
    setBusyId(alertId);
    setFailure(null);
    try {
      await mutateAccountState(() => accountClient.accountDismissAlert(alertId));
    } catch (error) {
      setFailure(toAccountFailure(error));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <SettingsCard title={t("settings.account.alerts.title")}>
      {reasonKey === null || reason === undefined ? null : (
        <div className="settings-row" role={disabledReasonRole(reason)}>
          <div className="settings-row-copy">
            <div className="settings-row-title">{t(reasonKey)}</div>
          </div>
        </div>
      )}
      {alerts.map((alert) => {
        const label = t(alertLabelKey(alert.kind), alertCopyParams(alert, fallbackDevice));
        return (
          <div className="settings-row" role={alertRole(alert.kind)} key={alert.id}>
            <div className="settings-row-copy">
              <div className="settings-row-title">{label}</div>
            </div>
            <div className="settings-row-control">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={busyId !== null}
                aria-label={t(ALERT_DISMISS_ARIA_KEY, { label })}
                onClick={() => void dismiss(alert.id)}
              >
                {t(ALERT_DISMISS_KEY)}
              </Button>
            </div>
          </div>
        );
      })}
      {canSignOut ? (
        <div className="settings-row">
          <div className="settings-row-copy">
            <div className="settings-row-title">{t("settings.account.signOutTitle")}</div>
            <div className="settings-row-detail">{t("settings.account.signOutBody")}</div>
          </div>
          <div className="settings-row-control">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => setSignOutOpen(true)}
            >
              {t("settings.account.signOut")}
            </Button>
          </div>
        </div>
      ) : null}
      {failure ? (
        <p className="settings-row-detail" role="alert">
          {t(failure.messageKey)}
        </p>
      ) : null}
      {signOutOpen ? <SignOutDialog onClose={() => setSignOutOpen(false)} /> : null}
    </SettingsCard>
  );
}
