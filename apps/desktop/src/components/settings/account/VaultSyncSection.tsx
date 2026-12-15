/**
 * Vault sync (design §7.4 P-12).
 *
 * Shows what the account vault is doing with the synced settings and offers
 * the two decisions a user can make here: switch vault sync on or off, and
 * resolve a suspected rollback. When the S3 bucket is the active backend the
 * switch stays disabled and links to the Cloud sync page instead.
 *
 * The rules — when a control is live, which notices announce themselves — live
 * in the view model; this section only renders them.
 */
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AccountState } from "@pi-harbor/shared";
import { Badge, Button, cx } from "../../ui";
import { SettingsCard, SettingsRow } from "../../../features/settings/primitives";
import { useAppStore } from "../../../stores/app-store";
import {
  shortDate,
  vaultRollbackChoiceEnabled,
  vaultSyncBackendKey,
  vaultSyncBackendTone,
  vaultSyncNotices,
  vaultSyncStatusKey,
  vaultSyncStatusTone,
  vaultSyncSwitchGate,
} from "../../../features/account/account-view-model";
import {
  accountClient,
  toAccountFailure,
  type AccountFailure,
} from "../../../features/account/account-client";
import { applyAccountState } from "../../../features/account/useAccountState";
import { AccountDialog } from "./AccountDialog";

export function VaultSyncSection({ state }: { state: AccountState }) {
  const { t } = useTranslation();
  const setSettingsTab = useAppStore((store) => store.setSettingsTab);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<AccountFailure | null>(null);
  const [confirmLocal, setConfirmLocal] = useState(false);
  const statusId = useId();
  const vaultSync = state.vaultSync;
  const gate = vaultSyncSwitchGate(state);
  const rollbackReady = vaultRollbackChoiceEnabled(state);
  const notices = vaultSyncNotices(vaultSync);

  const write = async (run: () => Promise<AccountState>) => {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    try {
      applyAccountState(await run());
    } catch (error) {
      setFailure(toAccountFailure(error));
    } finally {
      setBusy(false);
      setConfirmLocal(false);
    }
  };

  const toggle = () => {
    if (!gate.enabled || busy) return;
    void write(() => accountClient.accountSetVaultSync(!vaultSync.enabled));
  };

  const resolveRollback = (choice: "remote" | "local") => {
    if (!rollbackReady || busy) return;
    if (choice === "local" && !confirmLocal) {
      setConfirmLocal(true);
      return;
    }
    void write(() => accountClient.accountResolveVaultRollback(choice));
  };

  return (
    <SettingsCard
      title={t("settings.account.vaultSync.title")}
      description={t("settings.account.vaultSync.description")}
    >
      <SettingsRow
        title={t("settings.account.vaultSync.label")}
        detail={
          <>
            <span id={statusId}>{t(vaultSyncStatusKey(vaultSync.enabled))}</span>
            {gate.reasonKey === null ? null : <div>{t(gate.reasonKey)}</div>}
          </>
        }
      >
        <div className="flex items-center justify-end gap-2">
          <Badge tone={vaultSyncStatusTone(vaultSync)}>
            {t(vaultSyncStatusKey(vaultSync.enabled))}
          </Badge>
          <button
            type="button"
            className={cx("settings-toggle", vaultSync.enabled && "on", busy && "is-busy")}
            role="switch"
            aria-checked={vaultSync.enabled}
            aria-label={t("settings.account.vaultSync.label")}
            aria-describedby={statusId}
            aria-busy={busy || undefined}
            disabled={!gate.enabled || busy}
            onClick={toggle}
          >
            <span className="settings-toggle-thumb" />
          </button>
        </div>
      </SettingsRow>

      <SettingsRow title={t("settings.account.vaultSync.backend")}>
        <div className="flex items-center justify-end gap-2">
          <Badge tone={vaultSyncBackendTone(vaultSync.backend)}>
            {t(vaultSyncBackendKey(vaultSync.backend))}
          </Badge>
          {vaultSync.backend === "s3" ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => setSettingsTab("sync")}
            >
              {t("settings.account.vaultSync.s3Link")}
            </Button>
          ) : null}
        </div>
      </SettingsRow>

      {vaultSync.lastSyncedAt ? (
        <SettingsRow
          title={t("settings.account.vaultSync.lastSyncedAt", {
            date: shortDate(vaultSync.lastSyncedAt),
          })}
        >
          {null}
        </SettingsRow>
      ) : null}

      {notices.map((notice) => (
        <div className="settings-row" role={notice.role} key={notice.id}>
          <div className="settings-row-copy">
            <div className="settings-row-title">
              {notice.id === "conflicts"
                ? t(notice.key, { count: vaultSync.conflicts })
                : t(notice.key)}
            </div>
          </div>
          {notice.id === "rollback" ? (
            <div className="settings-row-control flex items-center justify-end gap-2">
              <Button type="button" variant="secondary" size="sm"
                disabled={!rollbackReady || busy} onClick={() => resolveRollback("remote")}>
                {t("settings.account.vaultSync.rollbackRemote")}
              </Button>
              <Button type="button" variant="primary" size="sm"
                disabled={!rollbackReady || busy} onClick={() => resolveRollback("local")}>
                {t("settings.account.vaultSync.rollbackLocal")}
              </Button>
            </div>
          ) : null}
        </div>
      ))}

      {failure ? (
        <p className="settings-row-detail" role="alert">
          {t(failure.messageKey)}
        </p>
      ) : null}

      {confirmLocal ? (
        <AccountDialog
          titleId="account-vault-rollback-title"
          title={t("settings.account.vaultSync.rollbackConfirmTitle")}
          busy={busy}
          onClose={() => setConfirmLocal(false)}
          footer={
            <>
              <Button type="button" variant="ghost" disabled={busy} onClick={() => setConfirmLocal(false)}>
                {t("settings.account.cancel")}
              </Button>
              <Button type="button" variant="primary" disabled={busy} onClick={() => resolveRollback("local")}>
                {t("settings.account.vaultSync.rollbackConfirmAction")}
              </Button>
            </>
          }
        >
          <p className="settings-row-detail">
            {t("settings.account.vaultSync.rollbackConfirmBody")}
          </p>
        </AccountDialog>
      ) : null}
    </SettingsCard>
  );
}
