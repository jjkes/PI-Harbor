/**
 * Recovery key: generating it, replacing it, and joining with it.
 *
 * P-03/P-10 mint a key and show it exactly once — it is never persisted, never
 * pushed with `AccountState`, and the relay never sees it (§3.9). P-11 is the
 * other direction: a device that joined with the key sits in `recoveryReview`
 * until the user confirms which devices to keep, and the key is typed again to
 * prove it is still the one in force.
 */
import { useCallback, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import type { AccountState } from "@pi-harbor/shared";
import { Badge, Button, Checkbox, Input } from "../../ui";
import { SettingsCard, SettingsRow } from "../../../features/settings/primitives";
import {
  accountClient,
  toAccountFailure,
  type AccountFailure,
} from "../../../features/account/account-client";
import { applyAccountState } from "../../../features/account/useAccountState";

/** Only a replacement has an effective time. Genesis drafts are not active. */
type ShownKey =
  | { kind: "draft"; recoveryKey: string }
  | { kind: "replacement"; recoveryKey: string; effectiveAt: string | null };

export function RecoverySection({ state }: { state: AccountState }) {
  const { t } = useTranslation();
  const [failure, setFailure] = useState<AccountFailure | null>(null);
  const [busy, setBusy] = useState(false);
  const [shown, setShown] = useState<ShownKey | null>(null);
  const [saved, setSaved] = useState(false);
  const [keyInput, setKeyInput] = useState("");
  const [currentKey, setCurrentKey] = useState("");
  const [drop, setDrop] = useState<readonly string[]>([]);

  const review = state.trust === "recoveryReview";
  const genesis = state.trust === "genesisPending";
  const canUse = state.trust === "pendingPairing";
  const canReplace = state.trust === "trusted";

  // The page keys this section by account, device and trust. A late reply from
  // an old section must not overwrite the new account's shared snapshot.
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const write = useCallback(async (run: () => Promise<AccountState>) => {
    setFailure(null);
    try {
      const next = await run();
      if (mounted.current) applyAccountState(next);
    } catch (error) {
      setFailure(toAccountFailure(error));
    }
  }, []);

  const create = async () => {
    if (!genesis || busy || shown || saved) return;
    setBusy(true);
    setFailure(null);
    try {
      const created = await accountClient.recoveryCreate();
      if (mounted.current) setShown({ kind: "draft", recoveryKey: created.recoveryKey });
    } catch (error) {
      setFailure(toAccountFailure(error));
    } finally {
      setBusy(false);
    }
  };

  const completeGenesis = async () => {
    if (!genesis || busy || shown) return;
    setBusy(true);
    // Confirmation is single-use, even when the write fails. Main holds the key.
    setSaved(false);
    await write(() => accountClient.completeGenesis({ includeRecovery: saved }));
    setBusy(false);
  };

  const replace = async () => {
    setBusy(true);
    setFailure(null);
    try {
      const replaced = await accountClient.recoveryReplace(
        currentKey.length === 0 ? {} : { currentRecoveryKey: currentKey },
      );
      if (!mounted.current) return;
      setShown({ kind: "replacement", recoveryKey: replaced.recoveryKey, effectiveAt: replaced.effectiveAt });
      setCurrentKey("");
      // The chain moved, so the snapshot has to be re-read even though the reply
      // carried no state.
      await write(() => accountClient.getState());
    } catch (error) {
      setFailure(toAccountFailure(error));
    } finally {
      setBusy(false);
    }
  };

  const use = async (event: FormEvent) => {
    event.preventDefault();
    if (keyInput.trim().length === 0 || busy) return;
    setBusy(true);
    await write(() => accountClient.recoveryUse({ recoveryKey: keyInput.trim() }));
    setBusy(false);
  };

  const confirmReview = async (event: FormEvent) => {
    event.preventDefault();
    if (keyInput.trim().length === 0 || busy) return;
    setBusy(true);
    await write(() =>
      accountClient.recoveryConfirmReview({ remove: [...drop], recoveryKey: keyInput.trim() }),
    );
    setBusy(false);
  };

  const toggleDrop = (deviceId: string, checked: boolean) => {
    setDrop(checked ? [...drop, deviceId] : drop.filter((id) => id !== deviceId));
  };

  const stateLabel = {
    unset: t("settings.account.recovery.stateUnset"),
    active: t("settings.account.recovery.stateActive"),
    pending: t("settings.account.recovery.statePending"),
  }[state.recovery.state];

  return (
    <SettingsCard
      title={t("settings.account.recovery.title")}
      description={t("settings.account.recovery.description")}
    >
      <SettingsRow title={stateLabel} detail={t("settings.account.recovery.keyHint")}>
        <Badge>{t(`settings.account.recovery.badge.${state.recovery.state}`)}</Badge>
      </SettingsRow>

      {state.recovery.state === "pending" && state.recovery.effectiveAt !== undefined ? (
        <SettingsRow title={t("settings.account.recovery.pendingTitle")}>
          <p className="settings-row-detail">
            {t("settings.account.recovery.pendingDetail", {
              at: state.recovery.effectiveAt,
              by: state.recovery.initiatedBy ?? state.self?.label ?? "",
            })}
          </p>
        </SettingsRow>
      ) : null}

      {shown !== null ? (
        <SettingsRow
          title={t("settings.account.recovery.keyShownOnce")}
          detail={
            shown.kind === "draft"
              ? t("settings.account.local.genesisHint")
              : shown.effectiveAt === null
                ? t("settings.account.recovery.effectiveNow")
                : t("settings.account.recovery.effectiveAt", { at: shown.effectiveAt })
          }
        >
          <div className="space-y-2">
            <div className="font-mono text-sm break-all" data-testid="recovery-key">
              {shown.recoveryKey}
            </div>
            <Button
              type="button"
              variant="secondary"
              onClick={() => {
                setSaved(shown.kind === "draft");
                setShown(null);
              }}
            >
              {t("settings.account.recovery.keySaved")}
            </Button>
            {shown.kind === "draft" ? (
              <Button type="button" variant="ghost" onClick={() => setShown(null)}>
                {t("settings.account.cancel")}
              </Button>
            ) : null}
          </div>
        </SettingsRow>
      ) : null}

      {genesis && shown === null ? (
        saved ? (
          <SettingsRow title={t("settings.account.recovery.keySaved")}>
            <Button type="button" variant="ghost" onClick={() => setSaved(false)}>
              {t("settings.account.cancel")}
            </Button>
          </SettingsRow>
        ) : (
          <SettingsRow
            title={t("settings.account.recovery.createAction")}
            detail={t("settings.account.recovery.createHint")}
          >
            <Button type="button" disabled={busy} onClick={() => void create()}>
              {t("settings.account.recovery.createAction")}
            </Button>
          </SettingsRow>
        )
      ) : null}

      {genesis ? (
        <SettingsRow
          title={t("settings.account.local.completeGenesis")}
          detail={t("settings.account.local.completeGenesisHint")}
        >
          <Button
            type="button"
            variant="primary"
            disabled={busy || shown !== null}
            onClick={() => void completeGenesis()}
          >
            {busy ? t("settings.account.busy") : t("settings.account.local.completeGenesis")}
          </Button>
        </SettingsRow>
      ) : null}

      {canUse ? (
        <form className="settings-row" onSubmit={(event) => void use(event)}>
          <div className="settings-row-copy space-y-1.5">
            <label className="block space-y-1.5">
              <span className="text-sm text-text-secondary">
                {t("settings.account.recovery.useLabel")}
              </span>
              <Input
                value={keyInput}
                aria-label={t("settings.account.recovery.useLabel")}
                placeholder={t("settings.account.recovery.keyPlaceholder")}
                className="font-mono"
                disabled={busy}
                onChange={(event) => setKeyInput(event.target.value)}
              />
            </label>
            <p className="settings-row-detail">{t("settings.account.recovery.useHint")}</p>
            <Button type="submit" disabled={busy || keyInput.trim().length === 0}>
              {t("settings.account.recovery.useAction")}
            </Button>
          </div>
        </form>
      ) : null}

      {review ? (
        <form className="settings-row" onSubmit={(event) => void confirmReview(event)}>
          <div className="settings-row-copy space-y-2">
            <p className="settings-row-detail">{t("settings.account.recovery.reviewHint")}</p>
            {state.devices.map((device) => (
              <Checkbox
                key={device.deviceId}
                label={`${device.label} · ${device.fingerprint}`}
                checked={drop.includes(device.deviceId)}
                onChange={(event) => toggleDrop(device.deviceId, event.target.checked)}
              />
            ))}
            <label className="block space-y-1.5">
              <span className="text-sm text-text-secondary">
                {t("settings.account.recovery.useLabel")}
              </span>
              <Input
                value={keyInput}
                aria-label={t("settings.account.recovery.useLabel")}
                placeholder={t("settings.account.recovery.keyPlaceholder")}
                className="font-mono"
                disabled={busy}
                onChange={(event) => setKeyInput(event.target.value)}
              />
            </label>
            <Button type="submit" disabled={busy || keyInput.trim().length === 0}>
              {t("settings.account.recovery.reviewConfirm")}
            </Button>
          </div>
        </form>
      ) : null}

      {canReplace ? (
        <SettingsRow
          title={t("settings.account.recovery.replaceAction")}
          detail={t("settings.account.recovery.replaceHint")}
        >
          <div className="space-y-2">
            <Input
              value={currentKey}
              aria-label={t("settings.account.recovery.replaceCurrentLabel")}
              placeholder={t("settings.account.recovery.replaceCurrentLabel")}
              className="font-mono"
              disabled={busy}
              onChange={(event) => setCurrentKey(event.target.value)}
            />
            <Button type="button" variant="secondary" disabled={busy} onClick={() => void replace()}>
              {t("settings.account.recovery.replaceAction")}
            </Button>
          </div>
        </SettingsRow>
      ) : null}

      {failure !== null ? (
        <SettingsRow title={t(failure.messageKey)}>
          <span className="settings-row-detail">{failure.code ?? ""}</span>
        </SettingsRow>
      ) : null}
    </SettingsCard>
  );
}
