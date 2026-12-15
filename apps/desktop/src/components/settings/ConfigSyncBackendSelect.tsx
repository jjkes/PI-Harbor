/**
 * P-13: where synced settings are kept — the S3 bucket or the account vault.
 *
 * The active backend comes from the Cloud sync state's discriminator field
 * (§6.8); the account half reads `AccountState.trust` through the shared
 * account snapshot, so the account vault option stays disabled until this
 * device is signed in and trusted. A switch asks for confirmation first and
 * writes through the account channel's `setVaultSync` (§7.2).
 */
import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { ConfigSyncState } from "@pi-harbor/shared";
import { Badge, Button, cx } from "../ui";
import { SettingsCard, SettingsRow } from "../../features/settings/primitives";
import {
  CONFIG_SYNC_BACKEND_LABEL_KEYS,
  configSyncBackendOf,
  configSyncBackendOption,
  type ConfigSyncBackendChoice,
} from "../../features/account/account-view-model";
import { accountClient, toAccountFailure } from "../../features/account/account-client";
import { applyAccountState, useAccountState } from "../../features/account/useAccountState";
import { AccountDialog } from "./account/AccountDialog";

const CHOICES: readonly ConfigSyncBackendChoice[] = ["s3", "account"];

export function ConfigSyncBackendSelect({
  state,
  disabled = false,
}: {
  state: ConfigSyncState | null;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const snapshot = useAccountState();
  const account = snapshot.state;
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<ConfigSyncBackendChoice | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const current = configSyncBackendOf(state);
  const accountGate = configSyncBackendOption(account, "account");

  const pick = (choice: ConfigSyncBackendChoice) => {
    if (busy || disabled || choice === current) return;
    if (!configSyncBackendOption(account, choice).enabled) return;
    setFailure(null);
    setPending(choice);
  };

  const apply = async (choice: ConfigSyncBackendChoice) => {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    try {
      applyAccountState(await accountClient.accountSetVaultSync(choice === "account"));
      setPending(null);
    } catch (error) {
      setFailure(t(toAccountFailure(error).messageKey));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsCard
      title={t("settings.configSync.backendSelect.title")}
      description={t("settings.configSync.backendSelect.description")}
    >
      <SettingsRow
        title={t("settings.configSync.backendSelect.title")}
        detail={
          <>
            {current === null ? null : (
              <Badge tone={current === "account" ? "success" : "neutral"}>
                {t(CONFIG_SYNC_BACKEND_LABEL_KEYS[current])}
              </Badge>
            )}
            {accountGate.reasonKey === null ? null : <div>{t(accountGate.reasonKey)}</div>}
          </>
        }
      >
        <div
          className="settings-segment"
          role="radiogroup"
          aria-label={t("settings.configSync.backendSelect.title")}
        >
          {CHOICES.map((choice) => {
            const gate = configSyncBackendOption(account, choice);
            const active = current === choice;
            return (
              <button
                key={choice}
                type="button"
                role="radio"
                aria-checked={active}
                className={cx("settings-segment-item", active && "active")}
                disabled={disabled || busy || !gate.enabled}
                title={gate.reasonKey === null ? undefined : t(gate.reasonKey)}
                onClick={() => pick(choice)}
              >
                {t(CONFIG_SYNC_BACKEND_LABEL_KEYS[choice])}
              </button>
            );
          })}
        </div>
      </SettingsRow>

      {failure ? (
        <p className="settings-row-detail" role="alert">
          {failure}
        </p>
      ) : null}

      {pending ? (
        <AccountDialog
          titleId="config-sync-backend-title"
          title={t("settings.configSync.backendSelect.confirmTitle")}
          busy={busy}
          onClose={() => setPending(null)}
          footer={
            <>
              <Button type="button" variant="ghost" disabled={busy} onClick={() => setPending(null)}>
                {t("settings.account.cancel")}
              </Button>
              <Button type="button" variant="primary" disabled={busy} onClick={() => void apply(pending)}>
                {t("settings.configSync.backendSelect.confirmAction")}
              </Button>
            </>
          }
        >
          <p className="settings-row-detail">
            {pending === "account"
              ? t("settings.configSync.backendSelect.confirmAccount")
              : t("settings.configSync.backendSelect.confirmS3")}
          </p>
        </AccountDialog>
      ) : null}
    </SettingsCard>
  );
}
