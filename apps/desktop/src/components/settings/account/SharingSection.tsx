/** Sharing and policy changes always display the last snapshot from main. */
import { useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AccountState, PermissionCeiling } from "@pi-harbor/shared";
import { Badge, Button, Checkbox, SettingsToggle } from "../../ui";
import { SettingsCard, SettingsRow } from "../../../features/settings/primitives";
import { SettingsDisclosure } from "../SettingsDisclosure";
import { SettingsMenuSelect } from "../SettingsMenuSelect";
import {
  CEILING_ORDER,
  ceilingLabelKey,
  isAccountActionEnabled,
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

type Confirmation = "enable" | { ceiling: PermissionCeiling } | { localApprovalOnly: false };

export function SharingSection({ state }: { state: AccountState }) {
  // Consent belongs to this device, account and policy, not the next snapshot
  // after a sign-in, revocation or concurrent change to the same settings.
  const { relay, self, email, trust, sharing } = state;
  const key = JSON.stringify([
    relay.origin, email, self?.deviceId, self?.platform, trust,
    sharing.enabled, sharing.ceiling, sharing.localApprovalOnly,
  ]);
  return <SharingControls key={key} state={state} />;
}

function SharingControls({ state }: { state: AccountState }) {
  const { t } = useTranslation();
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<AccountFailure | null>(null);
  const current = useRef<AccountState | null>(state);
  useLayoutEffect(() => {
    current.current = state;
    return () => { current.current = null; };
  }, [state]);

  const sharing = state.sharing;
  const ceiling = sharing.ceiling ?? "ask";
  const localApprovalOnly = sharing.localApprovalOnly ?? true;
  const canSwitch = isAccountActionEnabled(state, "setSharing");
  const canPolicy = isAccountActionEnabled(state, "setSharingPolicy") &&
    !!state.self?.deviceId && ["darwin", "win32", "linux", "macos", "windows"].includes(state.self.platform.toLowerCase());
  const summary = sharingOnlineSummary(sharing);
  const showDetail =
    (sharing.enabled && summary.hosts > 0) ||
    !canSwitch ||
    summary.running > 0 ||
    summary.queued > 0;

  const write = async (run: () => Promise<AccountState>) => {
    if (busy || current.current !== state) return;
    setBusy(true);
    setFailure(null);
    try {
      const next = await run();
      if (current.current === state && next.email === state.email &&
          next.relay.origin === state.relay.origin && next.self?.deviceId === state.self?.deviceId) {
        applyAccountState(next);
      }
    } catch (error) {
      if (current.current) setFailure(toAccountFailure(error));
    } finally {
      if (current.current) {
        setConfirmation(null);
        setBusy(false);
      }
    }
  };

  const toggle = () => {
    if (!canSwitch || busy) return;
    if (sharing.enabled) {
      void write(() => accountClient.setSharing({ enabled: false }));
      return;
    }
    setConfirmation("enable");
  };

  const changeCeiling = (id: string) => {
    const next = CEILING_ORDER.find((value) => value === id);
    if (!canPolicy || busy || !next || next === ceiling) return;
    if (CEILING_ORDER.indexOf(next) > CEILING_ORDER.indexOf(ceiling)) {
      setConfirmation({ ceiling: next });
    } else {
      void write(() => accountClient.setSharingPolicy({ ceiling: next }));
    }
  };

  const toggleLocalApproval = () => {
    if (!canPolicy || busy) return;
    if (localApprovalOnly) {
      setConfirmation({ localApprovalOnly: false });
    } else {
      void write(() => accountClient.setSharingPolicy({ localApprovalOnly: true }));
    }
  };

  const confirm = () => {
    if (confirmation === "enable") {
      if (canSwitch && !sharing.enabled) void write(() => accountClient.setSharing({ enabled: true }));
    } else if (confirmation && canPolicy) {
      void write(() => accountClient.setSharingPolicy(confirmation));
    }
  };

  const ceilingOptions = CEILING_ORDER.map((value) => ({
    id: value,
    label: t(ceilingLabelKey(value)),
  }));

  return (
    <SettingsCard title={t("settings.account.sharing.title")}>
      <SettingsRow
        title={t("settings.account.sharing.label")}
        detail={
          showDetail ? (
            <>
              {sharing.enabled && summary.hosts > 0 ? (
                <div>{t("settings.account.sharing.hosts", { count: summary.hosts })}</div>
              ) : null}
              {summary.running > 0 || summary.queued > 0 ? (
                <div>
                  {t("settings.account.sharing.inbound", {
                    running: summary.running,
                    queued: summary.queued,
                  })}
                </div>
              ) : null}
              {canSwitch ? null : <div>{t("settings.account.sharing.untrusted")}</div>}
            </>
          ) : undefined
        }
      >
        <div className="flex items-center justify-end gap-2">
          <Badge tone={sharingStatusTone(sharing.status)}>
            {t(sharingStatusKey(sharing.status))}
          </Badge>
          <SettingsToggle
            checked={sharing.enabled}
            label={t("settings.account.sharing.label")}
            busy={busy}
            disabled={!canSwitch}
            onChange={toggle}
          />
        </div>
      </SettingsRow>

      <SettingsDisclosure title={t("settings.account.sharing.advancedTitle")}>
        <SettingsRow
          title={t("settings.account.sharing.ceiling")}
          description={t("settings.account.sharing.ceilingHint")}
        >
          <SettingsMenuSelect
            value={ceiling}
            label={t("settings.account.sharing.ceiling")}
            options={ceilingOptions}
            disabled={!canPolicy}
            busy={busy}
            onChange={changeCeiling}
          />
        </SettingsRow>

        <SettingsRow
          title={t("settings.account.sharing.localApprovalOnly")}
          description={t("settings.account.sharing.localApprovalOnlyHint")}
        >
          <Checkbox
            checked={localApprovalOnly}
            disabled={!canPolicy || busy}
            label={<span className="sr-only">{t("settings.account.sharing.localApprovalOnly")}</span>}
            onChange={toggleLocalApproval}
          />
        </SettingsRow>
      </SettingsDisclosure>

      {failure ? (
        <p className="settings-row-detail" role="alert">{t(failure.messageKey)}</p>
      ) : null}

      {confirmation ? (
        <AccountDialog
          titleId="account-sharing-confirm-title"
          title={confirmation === "enable"
            ? t("settings.account.sharing.confirmTitle")
            : t("settings.account.sharing.policyConfirmTitle")}
          busy={busy}
          onClose={() => setConfirmation(null)}
          footer={
            <>
              <Button
                type="button"
                variant="ghost"
                disabled={busy}
                onClick={() => setConfirmation(null)}
              >
                {t("settings.account.cancel")}
              </Button>
              <Button type="button" variant="primary" disabled={busy} onClick={confirm}>
                {confirmation === "enable"
                  ? t("settings.account.sharing.confirmAction")
                  : t("settings.account.sharing.policyConfirmAction")}
              </Button>
            </>
          }
        >
          <p className="settings-row-detail">
            {confirmation === "enable"
              ? t("settings.account.sharing.confirmBody")
              : "ceiling" in confirmation
                ? t("settings.account.sharing.ceilingWarning", {
                    ceiling: t(ceilingLabelKey(confirmation.ceiling)),
                  })
                : t("settings.account.sharing.confirmBodyApprovals")}
          </p>
        </AccountDialog>
      ) : null}
    </SettingsCard>
  );
}
