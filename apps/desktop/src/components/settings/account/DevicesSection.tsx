/**
 * "My devices": the account's trusted devices and the ones waiting to join.
 *
 * A device row is signed trust-chain data (label, platform, fingerprint, join
 * time) plus relay-reported presence. Presence is a hint, so it wears a badge
 * rather than being stated as fact. Removal is the one destructive action here,
 * and it always asks first.
 */
import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { AccountDeviceView, AccountState } from "@pi-harbor/shared";
import { Badge, Button } from "../../ui";
import { SettingsCard, SettingsRow } from "../../../features/settings/primitives";
import {
  canRemoveDevice,
  deviceConnectionKey,
  deviceConnectionTone,
  devicePathBadge,
  deviceQualifierKeys,
  deviceVaultKey,
  shortDate,
  sortDevicesForDisplay,
  sortPendingDevicesForDisplay,
} from "../../../features/account/account-view-model";
import {
  accountClient,
  toAccountFailure,
  type AccountFailure,
} from "../../../features/account/account-client";
import { applyAccountState } from "../../../features/account/useAccountState";
import { AccountDialog } from "./AccountDialog";

export function DevicesSection({ state }: { state: AccountState }) {
  const { t } = useTranslation();
  const [removing, setRemoving] = useState<AccountDeviceView | null>(null);
  const [clearing, setClearing] = useState<string | null>(null);
  const [failure, setFailure] = useState<AccountFailure | null>(null);

  const devices = sortDevicesForDisplay(state.devices);
  const pending = sortPendingDevicesForDisplay(state.pendingDevices);

  const clearPending = async (deviceId: string) => {
    setClearing(deviceId);
    setFailure(null);
    try {
      applyAccountState(await accountClient.clearPendingDevice(deviceId));
    } catch (error) {
      setFailure(toAccountFailure(error));
    } finally {
      setClearing(null);
    }
  };

  return (
    <SettingsCard title={t("settings.account.devices.title")}>
      {devices.length === 0 ? (
        <SettingsRow title={t("settings.account.devices.empty")}>{null}</SettingsRow>
      ) : null}

      {devices.map((device) => {
        const path = devicePathBadge(device);
        return (
          <SettingsRow
            key={device.deviceId}
            title={device.label}
            detail={
              <>
                <div className="font-mono">{device.fingerprint}</div>
                <div>
                  {[
                    device.platform,
                    ...deviceQualifierKeys(device).map((key) => t(key)),
                    t(deviceVaultKey(device)),
                    t("settings.account.devices.joinedAt", {
                      date: shortDate(device.joinedAt),
                    }),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </div>
              </>
            }
          >
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Badge tone={deviceConnectionTone(device)}>{t(deviceConnectionKey(device))}</Badge>
              {path === null ? null : (
                <Badge
                  tone={path.tone}
                  title={t(path.hintKey)}
                  ariaLabel={t("settings.account.devices.pathAria", {
                    label: device.label,
                    path: t(path.labelKey),
                  })}
                >
                  {t(path.labelKey)}
                </Badge>
              )}
              {canRemoveDevice(state, device) ? (
                <Button type="button" variant="ghost" onClick={() => setRemoving(device)}>
                  {t("settings.account.devices.remove")}
                </Button>
              ) : null}
            </div>
          </SettingsRow>
        );
      })}

      {failure ? (
        <SettingsRow title={t(failure.messageKey)} detail={failure.code ?? undefined}>
          {null}
        </SettingsRow>
      ) : null}

      {pending.length > 0 ? (
        <>
          <SettingsRow
            title={t("settings.account.devices.pendingTitle")}
            description={t("settings.account.devices.pendingHint")}
          >
            {null}
          </SettingsRow>

          {pending.map((device) => (
            <SettingsRow
              key={device.deviceId}
              title={device.label}
              detail={
                <>
                  <div className="font-mono">{device.fingerprint}</div>
                  <div>
                    {[
                      device.platform,
                      t("settings.account.devices.pendingSeen", {
                        date: shortDate(device.seenAt),
                      }),
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </div>
                </>
              }
            >
              <div className="flex items-center justify-end gap-2">
                <Badge tone="warning">{t("settings.account.devices.pendingBadge")}</Badge>
                <Button
                  type="button"
                  variant="ghost"
                  disabled={clearing === device.deviceId}
                  onClick={() => void clearPending(device.deviceId)}
                >
                  {clearing === device.deviceId
                    ? t("settings.account.busy")
                    : t("settings.account.devices.pendingClear")}
                </Button>
              </div>
            </SettingsRow>
          ))}
        </>
      ) : null}

      {removing ? (
        <RemoveDeviceDialog
          device={removing}
          onClose={() => setRemoving(null)}
        />
      ) : null}
    </SettingsCard>
  );
}

function RemoveDeviceDialog({
  device,
  onClose,
}: {
  device: AccountDeviceView;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<AccountFailure | null>(null);

  const remove = async () => {
    setBusy(true);
    setFailure(null);
    try {
      applyAccountState(await accountClient.removeDevice({ deviceId: device.deviceId }));
      onClose();
    } catch (error) {
      setFailure(toAccountFailure(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <AccountDialog
      titleId="account-remove-device-title"
      title={t("settings.account.devices.removeTitle", { label: device.label })}
      busy={busy}
      onClose={onClose}
      footer={
        <>
          <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
            {t("settings.account.cancel")}
          </Button>
          <Button
            type="button"
            variant="danger"
            disabled={busy}
            onClick={() => void remove()}
          >
            {busy ? t("settings.account.busy") : t("settings.account.devices.remove")}
          </Button>
        </>
      }
    >
      <p className="settings-row-detail">{t("settings.account.devices.removeBody")}</p>
      {device.vaultAccess ? (
        <p className="settings-row-detail">{t("settings.account.devices.removeVault")}</p>
      ) : null}
      {failure ? (
        <p className="settings-row-detail" role="alert">
          {t(failure.messageKey)}
        </p>
      ) : null}
    </AccountDialog>
  );
}
