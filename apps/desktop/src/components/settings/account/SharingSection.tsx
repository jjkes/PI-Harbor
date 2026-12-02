/**
 * Remote sharing: the switch, its status, and the two limits that decide what a
 * remote device may do on this machine.
 *
 * Turning sharing on is the moment this machine becomes reachable from the
 * account, so it asks first. Loosening the ceiling is warned about inline
 * because it changes what happens without anyone clicking again.
 */
import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { AccountState, PermissionCeiling } from "@pi-harbor/shared";
import { Badge, Checkbox, SettingsToggle } from "../../ui";
import { SettingsCard, SettingsRow } from "../../../features/settings/primitives";
import { SettingsMenuSelect } from "../SettingsMenuSelect";
import {
  CEILING_ORDER,
  ceilingLabelKey,
  isAccountActionEnabled,
  isCeilingRelaxed,
  sharingOnlineSummary,
  sharingStatusKey,
  sharingStatusTone,
} from "../../../features/account/account-view-model";
import {
  accountClient,
  toAccountFailure,
  type AccountFailure,
} from "../../../features/account/account-client";
import { applyAccountState } from "../../../features/account/useAccountState";
import { AccountDialog } from "./AccountDialog";
import { Button } from "../../ui";

export function SharingSection({ state }: { state: AccountState }) {
  const { t } = useTranslation();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<AccountFailure | null>(null);

  const sharing = state.sharing;
  const canSwitch = isAccountActionEnabled(state, "setSharing");
  const canPolicy = isAccountActionEnabled(state, "setSharingPolicy");
  const summary = sharingOnlineSummary(sharing);

  const write = async (run: () => Promise<AccountState>) => {
    setBusy(true);
    setFailure(null);
    try {
      applyAccountState(await run());
    } catch (error) {
      setFailure(toAccountFailure(error));
    } finally {
      setBusy(false);
    }
  };

  const toggle = () => {
    if (!canSwitch || busy) return;
    if (sharing.enabled) {
      void write(() => accountClient.setSharing({ enabled: false }));
      return;
    }
    setConfirmOpen(true);
  };

  const ceilingOptions = CEILING_ORDER.map((ceiling) => ({
    id: ceiling,
    label: t(ceilingLabelKey(ceiling)),
  }));

  return (
    <SettingsCard title={t("settings.account.sharing.title")}>
      <SettingsRow
        title={t("settings.account.sharing.label")}
        detail={
          <>
            <div>{t(sharingStatusKey(sharing.status))}</div>
            {sharing.enabled && summary.hosts > 0 ? (
              <div>{t("settings.account.sharing.hosts", { count: summary.hosts })}</div>
            ) : null}
            {canSwitch ? null : <div>{t("settings.account.sharing.untrusted")}</div>}
          </>
        }
      >
        <div className="flex items-center justify-end gap-2">
          <Badge tone={sharingStatusTone(sharing.status)}>
            {t(sharingStatusKey(sharing.status))}
          </Badge>
          <SettingsToggle
            checked={sharing.enabled}
            label={t("settings.account.sharing.label")}
            pending={busy}
            disabled={!canSwitch}
            onChange={toggle}
          />
        </div>
      </SettingsRow>

      <SettingsRow
        title={t("settings.account.sharing.ceiling")}
        detail={
          isCeilingRelaxed(sharing.ceiling)
            ? t("settings.account.sharing.ceilingWarning")
            : t("settings.account.sharing.ceilingHint")
        }
      >
        <SettingsMenuSelect
          value={sharing.ceiling}
          label={t("settings.account.sharing.ceiling")}
          options={ceilingOptions}
          disabled={!canPolicy}
          busy={busy}
          onChange={(id) =>
            void write(() => accountClient.setSharingPolicy({ ceiling: id as PermissionCeiling }))
          }
        />
      </SettingsRow>

      <SettingsRow
        title={t("settings.account.sharing.localApprovalOnly")}
        detail={t("settings.account.sharing.localApprovalOnlyHint")}
      >
        <Checkbox
          checked={sharing.localApprovalOnly}
          disabled={!canPolicy || busy}
          label={<span className="sr-only">{t("settings.account.sharing.localApprovalOnly")}</span>}
          onChange={() =>
            void write(() =>
              accountClient.setSharingPolicy({ localApprovalOnly: !sharing.localApprovalOnly }),
            )
          }
        />
      </SettingsRow>

      {summary.running > 0 || summary.queued > 0 ? (
        <SettingsRow
          title={t("settings.account.sharing.inbound", {
            running: summary.running,
            queued: summary.queued,
          })}
        >
          {null}
        </SettingsRow>
      ) : null}

      {failure ? (
        <SettingsRow title={t(failure.messageKey)} detail={failure.code ?? undefined}>
          {null}
        </SettingsRow>
      ) : null}

      {confirmOpen ? (
        <AccountDialog
          titleId="account-sharing-confirm-title"
          title={t("settings.account.sharing.confirmTitle")}
          busy={busy}
          onClose={() => setConfirmOpen(false)}
          footer={
            <>
              <Button
                type="button"
                variant="ghost"
                disabled={busy}
                onClick={() => setConfirmOpen(false)}
              >
                {t("settings.account.cancel")}
              </Button>
              <Button
                type="button"
                variant="primary"
                disabled={busy}
                onClick={() =>
                  void write(() => accountClient.setSharing({ enabled: true })).then(() =>
                    setConfirmOpen(false),
                  )
                }
              >
                {t("settings.account.sharing.confirmAction")}
              </Button>
            </>
          }
        >
          <p className="settings-row-detail">{t("settings.account.sharing.confirmBody")}</p>
          {sharing.localApprovalOnly ? null : (
            <p className="settings-row-detail">
              {t("settings.account.sharing.confirmBodyApprovals")}
            </p>
          )}
        </AccountDialog>
      ) : null}
    </SettingsCard>
  );
}
