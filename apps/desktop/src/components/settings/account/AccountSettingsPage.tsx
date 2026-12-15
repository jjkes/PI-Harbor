/**
 * Settings → System → Account & devices.
 *
 * One destination, three subviews: Devices (this device, joined devices,
 * pending sign-ins, directed requests and the pairing entry), Sharing (the
 * switch, the policy and per-controller grants) and Security (password,
 * recovery key and vault sync). Switching a subview is navigation only.
 *
 * A device whose trust is still being established keeps the step it is waiting
 * on in the open, because it cannot proceed without it. This build either has
 * an account service or it does not; when it does not, the page says so and
 * offers nothing to configure — there is deliberately no field for an address,
 * a host or a server anywhere on this surface.
 */
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Badge, Button } from "../../ui";
import { SettingsCard, SettingsRow } from "../../../features/settings/primitives";
import { useAppStore } from "../../../stores/app-store";
import { accountSubviewForRowKey } from "../../../lib/settings-search";
import {
  ACCOUNT_HUB_SUBVIEWS,
  accountHubTabKey,
  accountSections,
  trustHintKey,
  trustLabelKey,
  trustTone,
  type AccountHubSubview,
} from "../../../features/account/account-view-model";
import {
  refreshAccountState,
  useAccountState,
} from "../../../features/account/useAccountState";
import { useDirectedRequests } from "../../../features/account/useDirectedRequests";

import { AccountAlerts } from "./AccountAlerts";
import { SignOutDialog } from "./SignOutDialog";
import { SignInSection } from "./SignInSection";
import { SharingSection } from "./SharingSection";
import { DevicesSection } from "./DevicesSection";
import { PairingSection } from "./PairingDialogs";
import { RecoverySection } from "./RecoveryDialogs";
import { ControlCodeSection } from "./ControlCodeSection";
import { VaultSyncSection } from "./VaultSyncSection";
import { ChangePasswordSection } from "./ChangePasswordSection";
import { DirectedPairingSection, RevokeControllers } from "./DirectedPairingSection";
import { PasswordResetDialog } from "./PasswordResetDialog";

/**
 * The anchor that lands on the pairing selector itself instead of the top of
 * the account page. `SidebarAccountMenu` sets it for its "pair a device" entry
 * and a search result for the same row carries it too; the two must stay in
 * step.
 */
const PAIR_DEVICE_ANCHOR = "settings.account.hub.pairDevice";

export function AccountSettingsPage() {
  const { t } = useTranslation();
  const snapshot = useAccountState();
  const anchor = useAppStore((store) => store.settingsAnchor);
  const [signOutOpen, setSignOutOpen] = useState(false);
  const [resetOpen, setResetOpen] = useState(false);
  const [signInEmail, setSignInEmail] = useState("");
  const [subview, setSubview] = useState<AccountHubSubview>("devices");
  const [pairOpen, setPairOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const state = snapshot.state;

  const signedIn = state !== null && state.email !== null;
  const identity =
    state !== null && signedIn && state.relay.configured
      ? JSON.stringify([state.relay.origin, state.email, state.self?.deviceId])
      : null;
  const inbox = useDirectedRequests(identity);

  // Both refresh controls re-read the inbox and the account state: a device
  // that just signed in (the pending row and the pair picker) only shows up
  // after Main reports it again, and refreshing the requests alone left the
  // picker saying there was nothing to pair with.
  const refreshAccount = () => {
    void (async () => {
      // The inbox read also refreshes the pending device list in Main; read
      // the state after it so the picker and the device rows are current.
      await inbox.refresh();
      await refreshAccountState();
    })();
  };

  // Opening a search result selects the subview that owns the row and focuses
  // it. It never starts a pairing and never mints a code.
  const anchored = accountSubviewForRowKey(anchor);
  useEffect(() => {
    if (anchored !== null) setSubview(anchored);
  }, [anchored]);

  useEffect(() => {
    if (!anchor) return;
    const root = rootRef.current;
    if (!root) return;
    const tab = anchored === null ? null : root.querySelector<HTMLElement>(`[data-account-hub-tab="${anchored}"]`);
    const target = t(anchor).trim();
    const row =
      tab ??
      [...root.querySelectorAll<HTMLElement>(".settings-row-title")].find(
        (node) => node.textContent?.trim() === target,
      );
    if (!row) return;
    row.setAttribute("tabindex", "-1");
    row.focus();
  }, [anchor, anchored, subview, t]);

  // Landing on the pair anchor opens the selector and nothing else: no request
  // is started and no code is minted until the user picks a device. The anchor
  // is consumed so a second click opens the selector again, and a page that is
  // not signed in closes it instead of leaving an open selector for the next
  // account.
  const pairRequested = anchor === PAIR_DEVICE_ANCHOR;
  const setSettingsAnchor = useAppStore((store) => store.setSettingsAnchor);
  useEffect(() => {
    if (!pairRequested) return;
    setSettingsAnchor(null);
    if (state === null || state.email === null) {
      setPairOpen(false);
      return;
    }
    setSubview("devices");
    setPairOpen(true);
  }, [pairRequested, state, setSettingsAnchor]);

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
  const trusted = state.trust === "trusted";
  // Setup sections remount with the account and trust, so a late reply from
  // the previous identity cannot leak into the next one.
  const identityKey = JSON.stringify([
    state.relay.origin,
    state.email,
    state.self?.deviceId,
    state.trust,
  ]);

  const moveTab = (from: number, step: number) => {
    const next = (from + step + ACCOUNT_HUB_SUBVIEWS.length) % ACCOUNT_HUB_SUBVIEWS.length;
    setSubview(ACCOUNT_HUB_SUBVIEWS[next]);
    rootRef.current
      ?.querySelector<HTMLElement>(`[data-account-hub-tab="${ACCOUNT_HUB_SUBVIEWS[next]}"]`)
      ?.focus();
  };

  return (
    <div className="settings-stack settings-account account-hub" ref={rootRef}>
      <AccountAlerts state={state} />

      {state.email === null ? (
        <div className="account-hub-login">
          <SignInSection initialEmail={signInEmail} />
          <SettingsCard
            title={t("settings.account.hub.recover.title")}
            description={t("settings.account.hub.recover.hint")}
          >
            <SettingsRow
              title={t("settings.account.hub.resetPassword.title")}
              description={t("settings.account.hub.resetPassword.hint")}
            >
              <Button type="button" onClick={() => setResetOpen(true)}>
                {t("settings.account.hub.resetPassword.action")}
              </Button>
            </SettingsRow>
          </SettingsCard>
        </div>
      ) : (
        <>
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
            {sections.local ? (
              <SettingsRow
                title={t("settings.account.local.title")}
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
            ) : null}
          </SettingsCard>

          <div className="account-hub-toolbar">
            <div className="account-hub-actions">
              <Button
                type="button"
                variant="primary"
                onClick={() => {
                  setSubview("devices");
                  setPairOpen(true);
                }}
              >
                {t("settings.account.hub.pairDevice")}
              </Button>
              <Button type="button" variant="ghost" onClick={refreshAccount}>
                {t("settings.account.hub.refresh")}
              </Button>
            </div>
            {inbox.failure ? (
              <p className="settings-row-detail" role="alert">
                {t(inbox.failure.messageKey)}
              </p>
            ) : null}
          </div>

          <div
            className="account-hub-tabs"
            role="tablist"
            aria-label={t("settings.account.hub.tabsAria")}
          >
            {ACCOUNT_HUB_SUBVIEWS.map((id, index) => (
              <button
                key={id}
                type="button"
                role="tab"
                id={`account-hub-tab-${id}`}
                data-account-hub-tab={id}
                className={`account-hub-tab${subview === id ? " is-active" : ""}`}
                aria-selected={subview === id}
                aria-controls={`account-hub-panel-${id}`}
                tabIndex={subview === id ? 0 : -1}
                onClick={() => setSubview(id)}
                onKeyDown={(event) => {
                  if (event.key === "ArrowRight") {
                    event.preventDefault();
                    moveTab(index, 1);
                  } else if (event.key === "ArrowLeft") {
                    event.preventDefault();
                    moveTab(index, -1);
                  }
                }}
              >
                {t(accountHubTabKey(id))}
              </button>
            ))}
          </div>

          <div
            role="tabpanel"
            id="account-hub-panel-devices"
            aria-labelledby="account-hub-tab-devices"
            className="account-hub-panel"
            hidden={subview !== "devices"}
          >
            <DirectedPairingSection
              state={state}
              requests={inbox.requests}
              pairOpen={pairOpen}
              onPairOpenChange={setPairOpen}
              onRefresh={refreshAccount}
            />

            {/* The step the current trust state is waiting on stays in the open. */}
            {sections.pairing || trusted ? (
              <SettingsCard
                title={t("settings.account.pairing.title")}
                description={t("settings.account.pairing.description")}
              >
                <PairingSection state={state} />
              </SettingsCard>
            ) : null}

            {sections.controlCode || trusted ? (
              <SettingsCard title={t("settings.account.controlCode.title")}>
                <ControlCodeSection key={identityKey} state={state} />
              </SettingsCard>
            ) : null}

            {sections.recovery ? (
              <SettingsCard
                title={t("settings.account.recovery.title")}
                description={t("settings.account.recovery.description")}
              >
                <RecoverySection key={identityKey} state={state} />
              </SettingsCard>
            ) : null}

            {sections.devices ? <DevicesSection state={state} /> : null}
          </div>

          <div
            role="tabpanel"
            id="account-hub-panel-sharing"
            aria-labelledby="account-hub-tab-sharing"
            className="account-hub-panel"
            hidden={subview !== "sharing"}
          >
            {sections.sharing ? <SharingSection state={state} /> : null}
            {trusted ? <RevokeControllers state={state} /> : null}
          </div>

          <div
            role="tabpanel"
            id="account-hub-panel-security"
            aria-labelledby="account-hub-tab-security"
            className="account-hub-panel"
            hidden={subview !== "security"}
          >
            {trusted ? (
              <SettingsCard title={t("settings.account.advanced.passwordTitle")}>
                <ChangePasswordSection />
              </SettingsCard>
            ) : null}

            {trusted ? (
              <SettingsCard
                title={t("settings.account.recovery.title")}
                description={t("settings.account.recovery.description")}
              >
                <RecoverySection key={identityKey} state={state} />
              </SettingsCard>
            ) : null}

            {trusted ? (
              <SettingsCard title={t("settings.account.vaultSync.title")}>
                <VaultSyncSection state={state} />
              </SettingsCard>
            ) : null}
          </div>
        </>
      )}

      {signOutOpen ? <SignOutDialog onClose={() => setSignOutOpen(false)} /> : null}
      {resetOpen ? (
        <PasswordResetDialog
          onClose={() => setResetOpen(false)}
          onDone={(email) => setSignInEmail(email)}
        />
      ) : null}
    </div>
  );
}
