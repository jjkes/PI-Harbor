/** Control grants are directional. Neither code belongs in the account snapshot. */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AccountState } from "@pi-harbor/shared";
import { accountClient, toAccountFailure } from "../../../features/account/account-client";
import { pairingCountdown } from "../../../features/account/account-view-model";
import { applyAccountState } from "../../../features/account/useAccountState";
import { SettingsCard, SettingsRow } from "../../../features/settings/primitives";
import { Button, Input } from "../../ui";

const SIX_DIGITS = /^[0-9]{6}$/;
type Issued = { code: string; expiresAt: string };

function failureKey(error: unknown) {
  const { messageKey } = toAccountFailure(error);
  return messageKey === "settings.account.errors.generic"
    ? "settings.account.controlCode.failed"
    : messageKey;
}

export function ControlCodeSection({ state }: { state: AccountState }) {
  const { t } = useTranslation();
  return (
    <SettingsCard title={t("settings.account.controlCode.title")}>
      <ShowControlCode />
      {state.trust === "trusted" ? <AuthorizeController state={state} /> : null}
    </SettingsCard>
  );
}

function ShowControlCode() {
  const { t } = useTranslation();
  const [issued, setIssued] = useState<Issued | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now);
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  const generate = async () => {
    if (busy) return;
    setIssued(null);
    setMessage(null);
    setBusy(true);
    try {
      const reply = await accountClient.createControlCode();
      if (!active.current) return;
      if (!SIX_DIGITS.test(reply.code)) {
        setMessage("settings.account.controlCode.failed");
        return;
      }
      setNow(Date.now());
      setIssued(reply);
    } catch (error) {
      if (active.current) setMessage(failureKey(error));
    } finally {
      if (active.current) setBusy(false);
    }
  };

  // Check the absolute deadline on resume as well as while the page is visible.
  useEffect(() => {
    if (!issued) return;
    let timer: number;
    const tick = () => {
      window.clearTimeout(timer);
      const time = Date.now();
      const remaining = pairingCountdown(issued.expiresAt, time).remainingMs;
      if (!remaining) {
        setIssued(null);
        setMessage("settings.account.controlCode.expired");
        return;
      }
      setNow(time);
      timer = window.setTimeout(tick, Math.min(1000, remaining));
    };
    tick();
    document.addEventListener("visibilitychange", tick);
    window.addEventListener("focus", tick);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", tick);
      window.removeEventListener("focus", tick);
    };
  }, [issued]);

  const countdown = issued && pairingCountdown(issued.expiresAt, now);
  return (
    <SettingsRow
      title={t("settings.account.controlCode.controller")}
      detail={
        <>
          <div>{t("settings.account.controlCode.showHint")}</div>
          {issued && countdown && !countdown.expired ? (
            <>
              <div className="font-mono text-lg" dir="ltr">{issued.code}</div>
              <div>{t("settings.account.controlCode.expires", { time: countdown.label })}</div>
              <div role="status">{t("settings.account.controlCode.waiting")}</div>
            </>
          ) : null}
          {message ? <div role="alert">{t(message)}</div> : null}
        </>
      }
    >
      <Button type="button" disabled={busy} onClick={() => void generate()}>
        {busy ? t("settings.account.busy") : t("settings.account.controlCode.generate")}
      </Button>
    </SettingsRow>
  );
}

function AuthorizeController({ state }: { state: AccountState }) {
  const { t } = useTranslation();
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // The page keys this section by identity and trust. A newer push must also
  // win over an older mutation reply for the same account.
  const current = useRef<AccountState | null>(state);
  useLayoutEffect(() => {
    current.current = state;
    return () => { current.current = null; };
  }, [state]);

  const authorize = async () => {
    if (busy || !SIX_DIGITS.test(code)) return;
    setBusy(true);
    setFailure(null);
    try {
      const next = await accountClient.authorizeControlCode(code);
      if (!current.current) return;
      setCode("");
      if (current.current === state && next.email === state.email &&
          next.relay.origin === state.relay.origin && next.self?.deviceId === state.self?.deviceId) {
        applyAccountState(next);
      }
    } catch (error) {
      if (current.current) setFailure(failureKey(error));
    } finally {
      if (current.current) setBusy(false);
    }
  };

  const controllers = state.authorizedControllerIds ?? [];
  return (
    <>
      <SettingsRow
        title={t("settings.account.controlCode.host")}
        detail={
          <div className="space-y-1.5">
            <p>{t("settings.account.controlCode.enterHint")}</p>
            <Input
              aria-label={t("settings.account.controlCode.input")}
              placeholder={t("settings.account.controlCode.input")}
              autoComplete="off"
              spellCheck={false}
              inputMode="numeric"
              className="font-mono"
              value={code}
              disabled={busy}
              onChange={(event) => {
                const value = event.target.value;
                if (/^[0-9]{0,6}$/.test(value)) {
                  setCode(value);
                  setFailure(null);
                }
              }}
            />
            {failure ? <p role="alert">{t(failure)}</p> : null}
          </div>
        }
      >
        <Button type="button" variant="primary" disabled={busy || !SIX_DIGITS.test(code)} onClick={() => void authorize()}>
          {busy ? t("settings.account.busy") : t("settings.account.controlCode.confirm")}
        </Button>
      </SettingsRow>
      <SettingsRow
        title={t("settings.account.controlCode.authorized")}
        detail={
          <div role="status">
            {controllers.length === 0 ? t("settings.account.controlCode.none") : null}
            {controllers.map((id) => {
              const device = state.devices.find((entry) => entry.deviceId === id);
              return <div key={id}>{device ? `${device.label} · ${device.fingerprint}` : id}</div>;
            })}
          </div>
        }
      >
        {null}
      </SettingsRow>
    </>
  );
}
