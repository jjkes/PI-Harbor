/**
 * Directed pairing from either end (design §5).
 *
 * A request is a short-lived rendezvous record, never a permission: this
 * section reads the inbox, spells the direction out before anything is sent,
 * and shows a code only to the controller that asked for one. The unbound
 * six-digit path stays a separate, explicit fallback on the same page — a
 * directed request is never downgraded to it.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AccountState } from "@pi-harbor/shared";
import { Badge, Button, Input } from "../../ui";
import { SettingsCard, SettingsRow } from "../../../features/settings/primitives";
import {
  canRevokeController,
  directedAvailableActions,
  directedCanRedeem,
  directedCanShowCode,
  directedCandidates,
  directedDirectionKey,
  directedIsLive,
  directedPeerDeviceId,
  directedPhaseKey,
  directedPhaseTone,
  isCompleteDirectedCode,
  isDirectedTerminal,
  normalizeDirectedCode,
  pairingCountdown,
  sortDirectedRequests,
  type DirectedCandidate,
  type DirectedRequestView,
} from "../../../features/account/account-view-model";
import {
  accountClient,
  toAccountFailure,
  type AccountFailure,
} from "../../../features/account/account-client";
import { applyAccountState } from "../../../features/account/useAccountState";
import { AccountDialog } from "./AccountDialog";

const TICK_MS = 1000;

/** A code this machine was answered, kept with the row that answered it. */
type HeldCode = { readonly code: string; readonly request: DirectedRequestView };

/**
 * The row that decides a held code. The service's own answer outranks an inbox
 * copy that has not caught up, but a copy that is spent, redeemed or dead wins
 * at once: a code may never outlive the request it belongs to.
 */
function codeRow(
  id: string,
  held: HeldCode,
  requests: readonly DirectedRequestView[],
  selfId: string | null,
  at: number,
): DirectedRequestView {
  const inbox = requests.find((request) => request.id === id);
  if (inbox !== undefined && (!directedIsLive(inbox, at) || inbox.phase === "confirming")) {
    return inbox;
  }
  if (inbox !== undefined && directedCanShowCode(inbox, selfId, at)) return inbox;
  return held.request;
}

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

export function DirectedPairingSection({
  state,
  requests,
  pairOpen,
  onPairOpenChange,
  onRefresh,
}: {
  state: AccountState;
  requests: readonly DirectedRequestView[];
  pairOpen: boolean;
  onPairOpenChange: (open: boolean) => void;
  onRefresh: () => void;
}) {
  const { t } = useTranslation();
  const selfId = state.self?.deviceId ?? null;
  const selfLabel = state.self?.label ?? "";
  const [capabilities, setCapabilities] = useState<{
    directedPairing: boolean;
    passwordReset: boolean;
  } | null>(null);
  const [failure, setFailure] = useState<AccountFailure | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [starting, setStarting] = useState<string | null>(null);
  /**
   * A code answered by this machine, kept with the row the service answered
   * it with; it is never part of `AccountState`.
   */
  const [codes, setCodes] = useState<Record<string, HeldCode>>({});
  const [codeInput, setCodeInput] = useState<Record<string, string>>({});
  const identity = JSON.stringify([state.relay.origin, state.email, selfId]);
  const now = useClock(requests.some((request) => !isDirectedTerminal(request.phase)));

  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // A late reply from the previous identity must never reach the next one.
  useEffect(() => {
    setCodes({});
    setCodeInput({});
    setFailure(null);
  }, [identity]);

  // A code, or a half-typed entry, stops being ours the moment its request
  // leaves the phase it belonged to: a spent, answered or stale request shows
  // nothing and can never be confirmed. What the service answered outranks an
  // inbox copy that has not caught up, so a refresh may never clear a code it
  // just returned.
  useEffect(() => {
    const at = Date.now();
    setCodes((current) => {
      const kept = Object.entries(current).filter(([id, held]) =>
        directedCanShowCode(codeRow(id, held, requests, selfId, at), selfId, at),
      );
      return kept.length === Object.keys(current).length ? current : Object.fromEntries(kept);
    });
    setCodeInput((current) => {
      const next = Object.fromEntries(
        Object.entries(current).filter(([id]) => {
          const row = requests.find((request) => request.id === id);
          return row !== undefined && directedCanRedeem(row, selfId, at);
        }),
      );
      return Object.keys(next).length === Object.keys(current).length ? current : next;
    });
  }, [requests, selfId]);

  useEffect(() => {
    let cancelled = false;
    void accountClient
      .accountCapabilities()
      .then((reply) => {
        if (!cancelled) setCapabilities(reply);
      })
      .catch(() => {
        if (!cancelled) setCapabilities({ directedPairing: false, passwordReset: false });
      });
    return () => {
      cancelled = true;
    };
  }, [identity]);

  const supported = capabilities?.directedPairing === true;
  const visible = sortDirectedRequests(requests, selfId, now);
  const candidates = directedCandidates(state, requests);

  const peerLabel = (deviceId: string): string =>
    state.devices.find((device) => device.deviceId === deviceId)?.label ??
    state.pendingDevices.find((device) => device.deviceId === deviceId)?.label ??
    deviceId;

  const respond = async (id: string, action: "accept" | "decline" | "cancel") => {
    if (busyId !== null) return;
    setBusyId(id);
    setFailure(null);
    try {
      const result = await accountClient.respondDirectedPairing({ id, action });
      if (!mounted.current) return;
      const answered = result.request;
      const code = result.code;
      setCodes((current) => {
        const next = { ...current };
        delete next[id];
        if (code !== undefined && directedCanShowCode(answered, selfId, Date.now())) {
          next[answered.id] = { code, request: answered };
        }
        return next;
      });
      onRefresh();
    } catch (error) {
      if (mounted.current) setFailure(toAccountFailure(error));
    } finally {
      if (mounted.current) setBusyId(null);
    }
  };

  const authorize = async (id: string) => {
    const code = normalizeDirectedCode(codeInput[id] ?? "");
    if (busyId !== null || !isCompleteDirectedCode(code)) return;
    setBusyId(id);
    setFailure(null);
    try {
      await accountClient.authorizeDirectedPairing({ id, code });
      if (!mounted.current) return;
      setCodeInput((current) => ({ ...current, [id]: "" }));
      onRefresh();
    } catch (error) {
      if (mounted.current) setFailure(toAccountFailure(error));
    } finally {
      if (mounted.current) setBusyId(null);
    }
  };

  const start = async (candidate: DirectedCandidate) => {
    if (starting !== null) return;
    setStarting(candidateKey(candidate));
    setFailure(null);
    try {
      const result = await accountClient.startDirectedPairing({
        peerDeviceId: candidate.deviceId,
        role: candidate.localRole,
      });
      if (!mounted.current) return;
      const answered = result.request;
      const code = result.code;
      if (code !== undefined) {
        setCodes((current) =>
          directedCanShowCode(answered, selfId, Date.now())
            ? { ...current, [answered.id]: { code, request: answered } }
            : current,
        );
      }
      onPairOpenChange(false);
      onRefresh();
    } catch (error) {
      if (mounted.current) setFailure(toAccountFailure(error));
    } finally {
      if (mounted.current) setStarting(null);
    }
  };

  return (
    <>
      <SettingsCard
        title={t("settings.account.hub.requests.title")}
        description={t("settings.account.hub.requests.hint")}
      >
        {capabilities !== null && !supported ? (
          <SettingsRow
            title={t("settings.account.hub.requests.unsupported")}
            detail={t("settings.account.hub.manualCode.hint")}
          >
            {null}
          </SettingsRow>
        ) : null}

        {visible.length === 0 ? (
          <SettingsRow title={t("settings.account.hub.requests.empty")}>{null}</SettingsRow>
        ) : null}

        {visible.map((request) => {
          const peer = directedPeerDeviceId(request, selfId);
          const label = peer === null ? request.id : peerLabel(peer);
          const countdown = pairingCountdown(request.expiresAt, now);
          const actions = directedAvailableActions(request, selfId, now);
          const canAccept = actions.includes("accept");
          const canDecline = actions.includes("decline");
          const canCancel = actions.includes("cancel");
          const canEnter = directedCanRedeem(request, selfId, now);
          const held = codes[request.id];
          // The service's own answer, not a lagging inbox copy, decides this.
          const code =
            held === undefined
              ? undefined
              : directedCanShowCode(codeRow(request.id, held, requests, selfId, now), selfId, now)
                ? held.code
                : undefined;
          return (
            <div className="account-hub-row" key={request.id}>
              <SettingsRow
                title={t("settings.account.hub.requests.row", { label })}
                detail={
                  <>
                    <div>{t(directedDirectionKey(request, selfId), { label, self: selfLabel })}</div>
                    <div>
                      {countdown.expired
                        ? t("settings.account.hub.requests.expired")
                        : t("settings.account.hub.requests.expiresIn", { time: countdown.label })}
                    </div>
                    {code !== undefined ? (
                      <div className="account-hub-code font-mono" dir="ltr" data-testid="directed-code">
                        {code}
                      </div>
                    ) : null}
                  </>
                }
              >
                <div className="account-hub-actions flex flex-wrap items-center justify-end gap-2">
                  <Badge tone={directedPhaseTone(request.phase)}>
                    {t(directedPhaseKey(request.phase))}
                  </Badge>
                  {canAccept ? (
                    <Button
                      type="button"
                      variant="primary"
                      disabled={busyId !== null}
                      onClick={() => void respond(request.id, "accept")}
                    >
                      {t("settings.account.hub.requests.accept")}
                    </Button>
                  ) : null}
                  {canDecline ? (
                    <Button
                      type="button"
                      variant="ghost"
                      disabled={busyId !== null}
                      onClick={() => void respond(request.id, "decline")}
                    >
                      {t("settings.account.hub.requests.decline")}
                    </Button>
                  ) : null}
                  {canCancel ? (
                    <Button
                      type="button"
                      variant="ghost"
                      disabled={busyId !== null}
                      onClick={() => void respond(request.id, "cancel")}
                    >
                      {t("settings.account.hub.requests.cancel")}
                    </Button>
                  ) : null}
                </div>
              </SettingsRow>

              {canEnter ? (
                <div className="settings-row account-hub-form">
                  <div className="settings-row-copy space-y-1.5">
                    <label className="block space-y-1.5">
                      <span className="text-sm text-text-secondary">
                        {t("settings.account.hub.requests.codeLabel", { label })}
                      </span>
                      <Input
                        value={codeInput[request.id] ?? ""}
                        aria-label={t("settings.account.hub.requests.codeLabel", { label })}
                        className="account-hub-code font-mono"
                        inputMode="numeric"
                        autoComplete="off"
                        spellCheck={false}
                        dir="ltr"
                        disabled={busyId !== null}
                        onChange={(event) =>
                          setCodeInput((current) => ({
                            ...current,
                            [request.id]: normalizeDirectedCode(event.target.value),
                          }))
                        }
                      />
                    </label>
                    <p className="settings-row-detail">
                      {t("settings.account.hub.requests.codeHint")}
                    </p>
                  </div>
                  <div className="settings-row-control">
                    <Button
                      type="button"
                      variant="primary"
                      disabled={busyId !== null || !isCompleteDirectedCode(codeInput[request.id] ?? "")}
                      onClick={() => void authorize(request.id)}
                    >
                      {busyId === request.id
                        ? t("settings.account.busy")
                        : t("settings.account.hub.requests.authorize", { label })}
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>
          );
        })}

        {failure ? (
          <SettingsRow title={t(failure.messageKey)} detail={failure.code ?? undefined}>
            {null}
          </SettingsRow>
        ) : null}
      </SettingsCard>

      {pairOpen ? (
        <PairDeviceDialog
          candidates={candidates}
          selfLabel={selfLabel}
          starting={starting}
          onStart={(candidate) => void start(candidate)}
          onRefresh={onRefresh}
          onClose={() => onPairOpenChange(false)}
        />
      ) : null}
    </>
  );
}

/** One candidate per direction: two computers that both run a Host share a peer. */
function candidateKey(candidate: DirectedCandidate): string {
  return `${candidate.deviceId}:${candidate.localRole}`;
}

function PairDeviceDialog({
  candidates,
  selfLabel,
  starting,
  onStart,
  onRefresh,
  onClose,
}: {
  candidates: readonly DirectedCandidate[];
  selfLabel: string;
  starting: string | null;
  onStart: (candidate: DirectedCandidate) => void;
  onRefresh: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  return (
    <AccountDialog
      titleId="account-pair-device-title"
      title={t("settings.account.hub.pairDevice")}
      busy={starting !== null}
      onClose={onClose}
      footer={
        <>
          <Button type="button" variant="ghost" disabled={starting !== null} onClick={onRefresh}>
            {t("settings.account.hub.refresh")}
          </Button>
          <Button type="button" variant="ghost" disabled={starting !== null} onClick={onClose}>
            {t("settings.account.cancel")}
          </Button>
        </>
      }
    >
      <p className="settings-row-detail">{t("settings.account.hub.pairDeviceHint")}</p>
      {candidates.length === 0 ? (
        <p className="settings-row-detail">{t("settings.account.hub.pairDeviceEmpty")}</p>
      ) : null}
      {candidates.map((candidate) => (
        <div className="settings-row account-hub-row" key={candidateKey(candidate)}>
          <div className="settings-row-copy">
            <div className="settings-row-title">{candidate.label}</div>
            <div className="settings-row-detail">
              {[candidate.platform, candidate.fingerprint].filter(Boolean).join(" · ")}
            </div>
            <div className="settings-row-detail">
              {t(
                candidate.localRole === "host"
                  ? "settings.account.hub.directionAllow"
                  : "settings.account.hub.directionRequest",
                { peer: candidate.label, self: selfLabel },
              )}
            </div>
          </div>
          <div className="settings-row-control account-hub-actions">
            {candidate.live === null ? (
              <Button
                type="button"
                variant="primary"
                disabled={starting !== null}
                onClick={() => onStart(candidate)}
              >
                {starting === candidateKey(candidate)
                  ? t("settings.account.busy")
                  : t(
                      candidate.localRole === "host"
                        ? "settings.account.hub.invite"
                        : "settings.account.hub.request",
                    )}
              </Button>
            ) : (
              <Button type="button" variant="ghost" onClick={onClose}>
                {t("settings.account.hub.viewRequest")}
              </Button>
            )}
          </div>
        </div>
      ))}
      <p className="settings-row-detail">{t("settings.account.hub.manualCode.hint")}</p>
    </AccountDialog>
  );
}

/**
 * Withdrawing one controller's grant. It is not the same as removing the device
 * from the account, and it never touches this machine's own row.
 */
export function RevokeControllers({ state }: { state: AccountState }) {
  const { t } = useTranslation();
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<AccountFailure | null>(null);
  const ids = state.authorizedControllerIds ?? [];

  const label = (deviceId: string): string =>
    state.devices.find((device) => device.deviceId === deviceId)?.label ?? deviceId;

  const revoke = async (deviceId: string) => {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    try {
      await accountClient.revokeController(deviceId);
      applyAccountState(await accountClient.getState());
      setConfirming(null);
    } catch (error) {
      setFailure(toAccountFailure(error));
    } finally {
      setBusy(false);
    }
  };

  if (ids.length === 0) return null;

  return (
    <SettingsCard title={t("settings.account.hub.revoke.title")}>
      {ids.map((id) => (
        <SettingsRow
          key={id}
          title={label(id)}
          description={t("settings.account.hub.revoke.hint")}
        >
          <div className="account-hub-actions flex items-center justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              disabled={!canRevokeController(state, id) || busy}
              onClick={() => setConfirming(id)}
            >
              {t("settings.account.hub.revoke.action")}
            </Button>
          </div>
        </SettingsRow>
      ))}
      {failure ? (
        <p className="settings-row-detail" role="alert">
          {t(failure.messageKey)}
        </p>
      ) : null}
      {confirming !== null ? (
        <AccountDialog
          titleId="account-revoke-controller-title"
          title={t("settings.account.hub.revoke.confirmTitle", { label: label(confirming) })}
          busy={busy}
          onClose={() => setConfirming(null)}
          footer={
            <>
              <Button type="button" variant="ghost" disabled={busy} onClick={() => setConfirming(null)}>
                {t("settings.account.cancel")}
              </Button>
              <Button
                type="button"
                variant="danger"
                disabled={busy}
                onClick={() => void revoke(confirming)}
              >
                {busy ? t("settings.account.busy") : t("settings.account.hub.revoke.confirmAction")}
              </Button>
            </>
          }
        >
          <p className="settings-row-detail">{t("settings.account.hub.revoke.confirmBody")}</p>
        </AccountDialog>
      ) : null}
    </SettingsCard>
  );
}
