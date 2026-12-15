/**
 * Settings → System → Account.
 *
 * The page is a skeleton: it decides which sections exist for the current trust
 * state and mounts them. Each section owns its own controls and writes; the
 * shared snapshot in `useAccountState` carries the result back here.
 *
 * This build either has an account service or it does not. When it does not, the
 * page says so and offers nothing to configure — there is deliberately no field
 * for an address, a host, or a server anywhere on this surface.
 */
import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Badge, Button, PasswordInput } from "../../ui";
import { SettingsCard, SettingsRow } from "../../../features/settings/primitives";
import {
  accountSections,
  trustHintKey,
  trustLabelKey,
  trustTone,
  validatePasswordChange,
  type PasswordChangeFormState,
} from "../../../features/account/account-view-model";
import {
  accountClient,
  toAccountFailure,
  type AccountFailure,
} from "../../../features/account/account-client";
import {
  applyAccountState,
  refreshAccountState,
  useAccountState,
} from "../../../features/account/useAccountState";

import { AccountAlerts } from "./AccountAlerts";
import { SignOutDialog } from "./SignOutDialog";
import { VaultSyncSection } from "./VaultSyncSection";
import { ControlCodeSection } from "./ControlCodeSection";
import { SignInSection } from "./SignInSection";
import { DevicesSection } from "./DevicesSection";
import { SharingSection } from "./SharingSection";
import { PairingSection } from "./PairingDialogs";
import { RecoverySection } from "./RecoveryDialogs";

export function AccountSettingsPage() {
  const { t } = useTranslation();
  const snapshot = useAccountState();
  const [signOutOpen, setSignOutOpen] = useState(false);
  const state = snapshot.state;

  if (snapshot.status === "loading" && !state) {
    return <p className="settings-row-detail">{t("settings.account.loading")}</p>;
  }

  if (!state) {
    return (
      <SettingsCard title={t("settings.account.title")}>
        <SettingsRow title={t("settings.account.loadError")}>{null}</SettingsRow>
        <SettingsRow title={t("settings.account.loadErrorHint")}>
          <Button type="button" onClick={() => void refreshAccountState()}>
            {t("settings.account.retry")}
          </Button>
        </SettingsRow>
      </SettingsCard>
    );
  }

  if (!state.relay.configured) {
    return (
      <SettingsCard title={t("settings.account.title")}>
        <SettingsRow
          title={t("settings.account.unavailable")}
          detail={t("settings.account.unavailableHint")}
        >
          {null}
        </SettingsRow>
      </SettingsCard>
    );
  }

  const sections = accountSections(state);
  const trustHint = trustHintKey(state.trust);

  return (
    <div className="settings-stack">
      <AccountAlerts state={state} />
      {sections.account ? (
        state.email === null ? (
          <SignInSection />
        ) : (
          <SettingsCard title={t("settings.account.identity.title")}>
            <SettingsRow
              title={state.email}
              detail={
                state.self
                  ? t("settings.account.identity.detail", { label: state.self.label })
                  : t("settings.account.identity.signedIn")
              }
            >
              <Button type="button" onClick={() => setSignOutOpen(true)}>
                {t("settings.account.signOut")}
              </Button>
            </SettingsRow>
          </SettingsCard>
        )
      ) : null}

      {sections.local ? (
        <SettingsCard title={t("settings.account.local.title")}>
          <SettingsRow
            title={t(trustLabelKey(state.trust))}
            detail={
              <>
                {state.self ? (
                  <div className="font-mono">
                    {t("settings.account.local.fingerprint", {
                      fingerprint: state.self.fingerprint,
                    })}
                  </div>
                ) : null}
                {trustHint ? <div>{t(trustHint)}</div> : null}
              </>
            }
          >
            <Badge tone={trustTone(state.trust)}>{t(trustLabelKey(state.trust))}</Badge>
          </SettingsRow>
        </SettingsCard>
      ) : null}

      {state.email !== null && (state.trust === "trusted" || state.trust === "pendingPairing") ? (
        <ControlCodeSection
          key={JSON.stringify(["controlCode", state.relay.origin, state.email, state.self?.deviceId, state.trust])}
          state={state}
        />
      ) : null}

      {sections.devices ? <DevicesSection state={state} /> : null}

      {sections.sharing ? <SharingSection state={state} /> : null}

      {sections.local ? <VaultSyncSection state={state} /> : null}

      {sections.pairing ? <PairingSection state={state} /> : null}
      {sections.pairing ? (
        <RecoverySection
          key={JSON.stringify([state.relay.origin, state.email, state.self?.deviceId, state.trust])}
          state={state}
        />
      ) : null}

      {sections.advanced ? <AdvancedSection /> : null}

      {signOutOpen ? <SignOutDialog onClose={() => setSignOutOpen(false)} /> : null}
    </div>
  );
}

/** Advanced: only the account password lives here; nothing else is elevated. */
function AdvancedSection() {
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
    <SettingsCard
      title={t("settings.account.advanced.title")}
      description={t("settings.account.advanced.description")}
    >
      <form className="settings-row" onSubmit={(event) => void submit(event)}>
        <div className="settings-row-copy space-y-2">
          <label className="block space-y-1.5">
            <span className="text-sm text-text-secondary">
              {t("settings.account.advanced.current")}
            </span>
            <PasswordInput
              autoComplete="current-password"
              value={form.current}
              aria-label={t("settings.account.advanced.current")}
              showLabel={t("settings.account.showPassword")}
              hideLabel={t("settings.account.hidePassword")}
              disabled={busy}
              onChange={(event) =>
                setForm((current) => ({ ...current, current: event.target.value }))
              }
            />
          </label>
          <label className="block space-y-1.5">
            <span className="text-sm text-text-secondary">
              {t("settings.account.advanced.next")}
            </span>
            <PasswordInput
              autoComplete="new-password"
              value={form.next}
              aria-label={t("settings.account.advanced.next")}
              showLabel={t("settings.account.showPassword")}
              hideLabel={t("settings.account.hidePassword")}
              disabled={busy}
              onChange={(event) =>
                setForm((current) => ({ ...current, next: event.target.value }))
              }
            />
          </label>
          <p className="settings-row-detail">{t("settings.account.advanced.hint")}</p>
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
    </SettingsCard>
  );
}
