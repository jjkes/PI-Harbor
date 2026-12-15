/**
 * Pairing: joining this device to the account, and adding another one.
 *
 * Two directions, one surface. An untrusted device shows a code field and its
 * own fingerprint; a trusted device generates a code, watches the request arrive,
 * and compares the incoming fingerprint before it accepts. The countdown is
 * recomputed from `Date.now()` on a short tick, so a throttled window shows the
 * truth rather than a number that drifted.
 */
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import type { AccountState } from "@pi-harbor/shared";
import { Badge, Button, Checkbox, Input } from "../../ui";
import { SettingsCard, SettingsRow } from "../../../features/settings/primitives";
import {
  formatPairingCode,
  isCompletePairingCode,
  isAccountActionEnabled,
  normalizePairingCode,
  pairingCountdown,
} from "../../../features/account/account-view-model";
import {
  accountClient,
  toAccountFailure,
  type AccountFailure,
} from "../../../features/account/account-client";
import { applyAccountState } from "../../../features/account/useAccountState";
import { AccountDialog } from "./AccountDialog";

const TICK_MS = 1000;

/** Re-renders on a fixed tick; the deadline itself is always read from the clock. */
function useClock(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), TICK_MS);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

export function PairingSection({ state }: { state: AccountState }) {
  const { t } = useTranslation();
  const [failure, setFailure] = useState<AccountFailure | null>(null);
  const [joinCode, setJoinCode] = useState("");
  const [joining, setJoining] = useState(false);
  const [creating, setCreating] = useState(false);
  const [acceptOpen, setAcceptOpen] = useState(false);
  /**
   * The code from `pairingCreate`. It is never part of `AccountState` (§3.8), so
   * this window holds it — and loses it on reload, which is the documented
   * behaviour (P-05): the user generates a new one instead.
   */
  const [shownCode, setShownCode] = useState<{ pairingId: string; code: string } | null>(null);

  const canJoin = isAccountActionEnabled(state, "joinPairing");
  const canCreate = isAccountActionEnabled(state, "createPairing");
  const outgoing = state.pairing.outgoing;
  const incoming = state.pairing.incoming;
  const now = useClock(outgoing !== undefined);

  const write = useCallback(async (run: () => Promise<AccountState>) => {
    setFailure(null);
    try {
      applyAccountState(await run());
    } catch (error) {
      setFailure(toAccountFailure(error));
    }
  }, []);

  const join = async (event: FormEvent) => {
    event.preventDefault();
    if (!isCompletePairingCode(joinCode) || joining) return;
    setJoining(true);
    await write(() => accountClient.pairingJoin({ code: normalizePairingCode(joinCode) }));
    setJoining(false);
  };

  const create = async () => {
    setCreating(true);
    setFailure(null);
    try {
      const opened = await accountClient.pairingCreate();
      setShownCode({ pairingId: opened.pairingId, code: opened.code });
      // The mailbox itself arrives with the state; read it once so the countdown
      // starts even before the push for this change lands.
      applyAccountState(await accountClient.getState());
    } catch (error) {
      setFailure(toAccountFailure(error));
    } finally {
      setCreating(false);
    }
  };

  const cancel = async (pairingId: string) => {
    await write(() => accountClient.pairingCancel({ pairingId, reason: "user" }));
  };

  const countdown = outgoing ? pairingCountdown(outgoing.expiresAt, now) : null;
  // The code belongs to the mailbox that is open right now; anything else is stale.
  const code = shownCode !== null && outgoing?.pairingId === shownCode.pairingId ? shownCode.code : null;

  return (
    <SettingsCard title={t("settings.account.pairing.title")} description={t("settings.account.pairing.description")}>
      {canJoin ? (
        <form className="settings-row" onSubmit={(event) => void join(event)}>
          <div className="settings-row-copy space-y-1.5">
            <label className="block space-y-1.5">
              <span className="text-sm text-text-secondary">
                {t("settings.account.pairing.joinLabel")}
              </span>
              <Input
                value={joinCode}
                placeholder={t("settings.account.pairing.codePlaceholder")}
                aria-label={t("settings.account.pairing.joinLabel")}
                className="font-mono"
                disabled={joining}
                onChange={(event) =>
                  setJoinCode(formatPairingCode(normalizePairingCode(event.target.value)))
                }
              />
            </label>
            <p className="settings-row-detail">{t("settings.account.pairing.joinHint")}</p>
            {failure ? (
              <p className="settings-row-detail" role="alert">
                {t(failure.messageKey)}
              </p>
            ) : null}
          </div>
          <div className="settings-row-control">
            <Button
              type="submit"
              variant="primary"
              disabled={joining || !isCompletePairingCode(joinCode)}
            >
              {joining ? t("settings.account.busy") : t("settings.account.pairing.joinAction")}
            </Button>
          </div>
        </form>
      ) : null}

      {canCreate ? (
        <SettingsRow
          title={t("settings.account.pairing.addDevice")}
          detail={t("settings.account.pairing.addDeviceHint")}
        >
          <Button
            type="button"
            variant={outgoing ? "ghost" : "primary"}
            disabled={creating}
            onClick={() => void create()}
          >
            {creating
              ? t("settings.account.busy")
              : outgoing
                ? t("settings.account.pairing.regenerate")
                : t("settings.account.pairing.addDevice")}
          </Button>
        </SettingsRow>
      ) : null}

      {outgoing ? (
        <SettingsRow
          title={t("settings.account.pairing.waitingTitle")}
          detail={
            <>
              {code !== null ? (
                <>
                  <div>{t("settings.account.pairing.codeShown")}</div>
                  <div className="font-mono text-lg tracking-widest">{code}</div>
                </>
              ) : outgoing.state === "open" ? (
                <div>{t("settings.account.pairing.codeHidden")}</div>
              ) : null}
              {outgoing.state === "invalidated" ? (
                <div>{t("settings.account.pairing.invalidated")}</div>
              ) : null}
              {countdown && !countdown.expired ? (
                <div>{t("settings.account.pairing.expiresIn", { time: countdown.label })}</div>
              ) : (
                <div>{t("settings.account.pairing.expired")}</div>
              )}
              <div>{t("settings.account.pairing.waitingHint")}</div>
            </>
          }
        >
          <Button
            type="button"
            variant="ghost"
            onClick={() => void cancel(outgoing.pairingId)}
          >
            {t("settings.account.pairing.cancel")}
          </Button>
        </SettingsRow>
      ) : null}

      {incoming ? (
        <SettingsRow
          title={t("settings.account.pairing.incomingTitle", { label: incoming.label })}
          detail={
            <>
              <div className="font-mono">{incoming.fingerprint}</div>
              <div>{incoming.platform}</div>
            </>
          }
        >
          <Button type="button" variant="primary" onClick={() => setAcceptOpen(true)}>
            {t("settings.account.pairing.review")}
          </Button>
        </SettingsRow>
      ) : null}

      {state.trust === "pendingPairing" && state.self ? (
        <SettingsRow
          title={t("settings.account.pairing.selfFingerprint")}
          detail={
            <>
              <div className="font-mono">{state.self.fingerprint}</div>
              <div>{t("settings.account.pairing.selfFingerprintHint")}</div>
            </>
          }
        >
          <Badge tone="warning">{t("settings.account.local.trust.pendingPairing")}</Badge>
        </SettingsRow>
      ) : null}

      {failure && !canJoin ? (
        <SettingsRow title={t(failure.messageKey)} detail={failure.code ?? undefined}>
          {null}
        </SettingsRow>
      ) : null}

      {acceptOpen && incoming ? (
        <AcceptPairingDialog
          key={incoming.pairingId}
          pairingId={incoming.pairingId}
          label={incoming.label}
          platform={incoming.platform}
          fingerprint={incoming.fingerprint}
          canGrantVault={incoming.canGrantVault === true}
          onDone={(next) => {
            applyAccountState(next);
            setAcceptOpen(false);
          }}
          onClose={() => setAcceptOpen(false)}
        />
      ) : null}
    </SettingsCard>
  );
}

function AcceptPairingDialog({
  pairingId,
  label,
  platform,
  fingerprint,
  canGrantVault,
  onDone,
  onClose,
}: {
  pairingId: string;
  label: string;
  platform: string;
  fingerprint: string;
  canGrantVault: boolean;
  onDone: (state: AccountState) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [grantVault, setGrantVault] = useState(canGrantVault);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<AccountFailure | null>(null);

  const accept = async () => {
    setBusy(true);
    setFailure(null);
    try {
      onDone(await accountClient.pairingAccept({ pairingId, grantVault: canGrantVault && grantVault }));
    } catch (error) {
      setFailure(toAccountFailure(error));
    } finally {
      setBusy(false);
    }
  };

  const reject = async () => {
    setBusy(true);
    setFailure(null);
    try {
      onDone(
        await accountClient.pairingCancel({ pairingId, reason: "fingerprint_mismatch" }),
      );
    } catch (error) {
      setFailure(toAccountFailure(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <AccountDialog
      titleId="account-pairing-accept-title"
      title={t("settings.account.pairing.acceptTitle", { label })}
      busy={busy}
      onClose={onClose}
      footer={
        <>
          <Button type="button" variant="danger" disabled={busy} onClick={() => void reject()}>
            {t("settings.account.pairing.mismatch")}
          </Button>
          <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
            {t("settings.account.cancel")}
          </Button>
          <Button type="button" variant="primary" disabled={busy} onClick={() => void accept()}>
            {busy ? t("settings.account.busy") : t("settings.account.pairing.accept")}
          </Button>
        </>
      }
    >
      <p className="settings-row-detail">{t("settings.account.pairing.acceptBody")}</p>
      <p className="settings-row-detail font-mono">{fingerprint}</p>
      <p className="settings-row-detail">{platform}</p>
      {canGrantVault ? (
        <Checkbox
          checked={grantVault}
          disabled={busy}
          label={<span className="settings-row-detail">{t("settings.account.pairing.grantVault")}</span>}
          onChange={() => setGrantVault((current) => !current)}
        />
      ) : (
        <p className="settings-row-detail">{t("settings.account.pairing.grantVaultUnavailable")}</p>
      )}
      {failure ? (
        <p className="settings-row-detail" role="alert">
          {t(failure.messageKey)}
        </p>
      ) : null}
    </AccountDialog>
  );
}
