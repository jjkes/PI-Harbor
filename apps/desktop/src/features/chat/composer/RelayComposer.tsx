import type { AgentStatus, SessionSummary } from "@pi-harbor/shared";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Textarea } from "../../../components/ui";
import { api } from "../../../lib/api";
import { isRelayMessage, relayControls, relayTargetHost } from "../../../lib/remote-session-safety";
import { RelayDecisions } from "./RelayDecisions";
import { useAppStore } from "../../../stores/app-store";

type QueueSnapshot = { count: number; held: boolean };
type Snapshot = { status: AgentStatus; queue?: QueueSnapshot };

function needsQueue({ status, queue }: Snapshot) {
  return status.isRunning || status.pendingToolConfirmations > 0 || Boolean(queue?.held || queue?.count);
}

async function readSnapshot(sessionId: string, hostKey: string, canList: boolean): Promise<Snapshot | undefined> {
  const { hosts } = await api.listRemoteHosts();
  if (!hosts.some(host => host.hostKey === hostKey && host.transport === "relay" && host.connected === true)) return;
  const { status } = await api.getStatus(sessionId);
  if (status?.sessionId !== sessionId || typeof status.isRunning !== "boolean") return;
  if (!canList) return { status };
  try {
    const { entries, queueHeld } = await api.listQueuedPrompts(sessionId);
    if (entries.every(entry => entry.sessionId === sessionId)) {
      return { status, queue: { count: entries.length, held: queueHeld === true } };
    }
  } catch {
    // Never infer an empty queue from a failed read. Exact-turn stop remains available.
  }
  return { status };
}

function runningTurn(status: AgentStatus | undefined): string | undefined {
  const turnId = status?.currentTurnId;
  if (status && (status.isRunning || status.pendingToolConfirmations > 0) &&
      typeof turnId === "string" && turnId && turnId.trim() === turnId) return turnId;
}

/** Relay controls never enter local draft, command, approval or queue-editing workflows. */
export function RelayComposer({ session, variant, visible }: { session: SessionSummary; variant: "docked" | "home"; visible: boolean }) {
  const { t } = useTranslation();
  const { id, remoteHostKey } = session;
  const caps = relayControls(session);
  const active = useAppStore(state => state.page === "chat" && !state.selectingSessionId && state.activeSessionId === id);
  const event = useAppStore(state => state.agentStatuses[id]);
  const running = useAppStore(state => state.runningSessions[id]);
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const status = snapshot?.status;
  const [content, setContent] = useState("");
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [readFailed, setReadFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const key = useRef<string | undefined>(undefined);
  const flight = useRef(false);
  const mounted = useRef(true);
  const eligible = Boolean(caps && remoteHostKey);
  const canList = caps?.canQueue === true;
  const generation = useRef(0);
  const refresh = () => {
    generation.current++;
    setRevision(value => value + 1);
  };

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (!eligible || !remoteHostKey) {
      setSnapshot(undefined);
      setReadFailed(false);
      setFailed(false);
      return;
    }
    let stale = false;
    const read = generation.current;
    const unsubscribe = canList ? api.onAgentQueueChanged(change => {
      if (stale || "entries" in change || change.reason !== "remote.queue.changed") return;
      if (change.sessionId === id && change.hostKey === remoteHostKey && useAppStore.getState().activeSessionId === id) refresh();
    }) : undefined;
    void readSnapshot(id, remoteHostKey, canList).then(next => {
      if (stale || read !== generation.current) return;
      setSnapshot(next);
      setReadFailed(Boolean(next && canList && !next.queue));
    }).catch(() => {
      if (stale || read !== generation.current) return;
      setSnapshot(undefined);
      setReadFailed(true);
    });
    window.addEventListener("focus", refresh);
    return () => {
      stale = true;
      unsubscribe?.();
      window.removeEventListener("focus", refresh);
    };
  }, [id, remoteHostKey, eligible, canList, event?.isRunning, event?.currentTurnId, event?.pendingToolConfirmations, running, revision]);

  const queue = canList ? snapshot?.queue : undefined;
  const busy = snapshot && needsQueue(snapshot);
  const snapshotTurn = runningTurn(status);
  const turnId = caps?.canStop === true && (!event || (event.sessionId === id && runningTurn(event) === snapshotTurn))
    ? snapshotTurn : undefined;
  const allowText = (!canList || !!queue) && (busy ? canList : caps?.canPrompt === true);
  const resume = caps?.canResumeQueue === true && queue?.held === true;

  async function perform(action: "send" | "stop" | "resume") {
    if (flight.current || !remoteHostKey || !status) return;
    flight.current = true;
    setPending(true);
    setFailed(false);
    try {
      // A click on a stale button must not target a different session, turn or admission mode.
      const actionGeneration = ++generation.current;
      const current = await readSnapshot(id, remoteHostKey, canList);
      if (actionGeneration !== generation.current) return;
      const state = useAppStore.getState();
      if (!mounted.current || state.activeSessionId !== id || state.selectingSessionId || state.page !== "chat") return;
      const allowed = relayControls(state.sessions.find(row => row.id === id));
      setSnapshot(current);
      if (!allowed || !current || (allowed.canQueue === true) !== canList) return;
      let ok = false;
      if (action === "stop") {
        const latest = state.agentStatuses[id];
        if (allowed.canStop !== true || !turnId || runningTurn(current.status) !== turnId ||
          (latest && (latest.sessionId !== id || runningTurn(latest) !== turnId))) return;
        ok = (await api.stop(id, turnId)).requested;
      } else if (action === "resume") {
        if (allowed.canResumeQueue !== true || !resume || !current.queue?.held) return;
        ok = (await api.resumeQueue(id)).released;
      } else {
        if (!isRelayMessage(content) || (canList && !current.queue) || needsQueue(current) !== busy ||
          (busy ? allowed.canQueue : allowed.canPrompt) !== true) return;
        key.current ??= crypto.randomUUID();
        const input = { sessionId: id, content, idempotencyKey: key.current };
        ok = busy ? (await api.queuePrompt(input)).sessionId === id : (await api.prompt(input)).accepted;
        if (ok) {
          setContent("");
          key.current = undefined;
        }
      }
      setFailed(!ok);
    } catch {
      setFailed(true);
    } finally {
      flight.current = false;
      setPending(false);
      refresh();
    }
  }

  const writable = caps && status && (allowText || turnId || resume);
  const label = busy ? t("chat.relayQueue") : t("chat.send");
  return (
    <div className={`composer-dock composer-dock-${variant}`} data-composer-dock={variant}>
      <div className="composer-stack" aria-busy={pending}>
        {visible && active && remoteHostKey && remoteHostKey === relayTargetHost(id) && !session.readOnlyReason &&
          session.capabilities?.canRefresh === true && <RelayDecisions sessionId={id} hostKey={remoteHostKey} />}
        {queue && <div role="status" className="composer-status">
          {t("chat.queuedPrompts")}: {queue.count}{queue.held && ` · ${t("chat.relayHeld")}`}
        </div>}
        {(failed || readFailed) && <div role="alert">
          {t("chat.relayFailed")}
          {readFailed && <Button size="sm" disabled={pending} onClick={refresh}>{t("errors.action.retry")}</Button>}
        </div>}
        {writable ? (
          <div className="composer-shell p-3">
            {allowText && (
              <Textarea
                aria-label={label}
                placeholder={t("chat.relayText")}
                rows={2}
                disabled={pending}
                value={content}
                onDrop={event => event.preventDefault()}
                onChange={event => {
                  setContent(event.currentTarget.value);
                  key.current = undefined;
                  setFailed(false);
                }}
              />
            )}
            <div className="mt-2 flex flex-wrap justify-end gap-2">
              {resume && <Button disabled={pending} onClick={() => void perform("resume")}>{t("chat.relayResume")}</Button>}
              {turnId && <Button disabled={pending} onClick={() => void perform("stop")}>{t("chat.stopGenerating")}</Button>}
              {allowText && (
                <Button variant="primary" disabled={pending || !isRelayMessage(content)} onClick={() => void perform("send")}>
                  {label}
                </Button>
              )}
            </div>
          </div>
        ) : <span role="status">{t("team.readOnly")}</span>}
      </div>
    </div>
  );
}
