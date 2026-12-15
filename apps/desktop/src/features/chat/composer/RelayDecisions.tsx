import type {
  RelayApprovalDecision, RelayPendingApproval, RelayPendingDecisions, RelayPendingInput,
  RelayRespondApproval, RelayRespondInput,
} from "@pi-harbor/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, CheckboxGroup, Input, Panel, Select } from "../../../components/ui";
import { api } from "../../../lib/api";
import { relayTargetHost } from "../../../lib/remote-session-safety";
import { useAppStore } from "../../../stores/app-store";

type Props = { sessionId: string; hostKey: string };
type Response = RelayRespondApproval | RelayRespondInput;

function active({ sessionId, hostKey }: Props) {
  const state = useAppStore.getState();
  const session = state.sessions.find(row => row.id === sessionId);
  return state.page === "chat" && !state.selectingSessionId && state.activeSessionId === sessionId &&
    session?.remoteHostKey === hostKey && !session.readOnlyReason && session.capabilities?.canRefresh === true &&
    relayTargetHost(sessionId) === hostKey;
}

/** Each mount owns exactly one visible session. No local permission, planning or Ask queues are involved. */
function useDecisions({ sessionId, hostKey }: Props) {
  const [snapshot, setSnapshot] = useState<RelayPendingDecisions>();
  const [readFailed, setReadFailed] = useState(false);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reading, setReading] = useState(false);
  const generation = useRef(0);
  const mounted = useRef(false);
  const writing = useRef(false);
  const current = useCallback(() => mounted.current && active({ sessionId, hostKey }), [sessionId, hostKey]);

  const refresh = useCallback(async () => {
    if (!current()) return;
    const token = ++generation.current;
    setReading(true);
    setReadFailed(false);
    try {
      const result = await api.relayPendingDecisions(sessionId);
      if (token !== generation.current || !current()) return;
      if (result?.sessionId !== sessionId || !Array.isArray(result.approvals) || !Array.isArray(result.inputs)) {
        setReadFailed(true);
        setSnapshot(undefined);
        return;
      }
      setSnapshot(result);
    } catch {
      if (token !== generation.current || !current()) return;
      setSnapshot(undefined);
      setReadFailed(true);
    } finally {
      if (token === generation.current && current()) setReading(false);
    }
  }, [current, sessionId]);

  useEffect(() => {
    mounted.current = true;
    const off = api.onRelayDecisionsChanged(event => {
      if (event.hostKey === hostKey && event.sessionId === sessionId) void refresh();
    });
    const offSessions = api.onSessionsChanged(event => {
      if (event.hostKey !== hostKey) return;
      if (event.reason === "remote.disconnected" || event.reason === "remote.recovery.failed") {
        generation.current++;
        setSnapshot(undefined);
        setReading(false);
      } else if (event.reason === "remote.resync" || event.reason === "remote.reconnected") void refresh();
    });
    window.addEventListener("focus", refresh);
    void refresh();
    return () => {
      mounted.current = false;
      generation.current++;
      window.removeEventListener("focus", refresh);
      offSessions();
      off();
    };
  }, [hostKey, sessionId, refresh]);

  useEffect(() => {
    if (!snapshot) return;
    const deadlines = [...snapshot.approvals, ...snapshot.inputs].map(row => Date.parse(row.expiresAt)).filter(Number.isFinite);
    if (!deadlines.length) return;
    const timer = window.setTimeout(() => {
      const live = (row: { expiresAt: string }) => Date.parse(row.expiresAt) > Date.now();
      setSnapshot(previous => previous && { ...previous, approvals: previous.approvals.filter(live), inputs: previous.inputs.filter(live) });
    }, Math.min(2_147_483_647, Math.max(0, Math.min(...deadlines) - Date.now())));
    return () => window.clearTimeout(timer);
  }, [snapshot]);

  async function submit(request: Response, expiresAt: string) {
    if (writing.current || reading || !current() || request.sessionId !== sessionId || !(Date.parse(expiresAt) > Date.now())) return;
    writing.current = true;
    setBusy(true);
    setFailed(false);
    try {
      const result = "approvalId" in request ? await api.relayRespondApproval(request) : await api.relayRespondInput(request);
      if (current()) setFailed(result?.ok !== true);
    } catch {
      if (current()) setFailed(true);
    } finally {
      // A lost response is ambiguous. Refresh the pending set, never resubmit the mutation.
      if (current()) await refresh();
      writing.current = false;
      if (current()) setBusy(false);
    }
  }
  return { snapshot, failed, readFailed, busy: busy || reading, refresh, submit };
}

function ApprovalCard({ row, disabled, respond }: {
  row: RelayPendingApproval;
  disabled: boolean;
  respond?: (decision: RelayApprovalDecision) => void;
}) {
  const { t } = useTranslation();
  const actions: [RelayApprovalDecision, string][] = row.kind === "tool"
    ? [["allow-once", t("permission.allowOnce")], ["deny", t("permission.deny")]]
    : [["reject", t("plan.reject")]];
  const offered = actions.filter(([decision]) => row.allowedDecisions.includes(decision));
  const title = row.kind === "tool" ? t("permission.title") : t(`${row.kind}.approvalRegion`);
  return <Panel className="space-y-2 p-3">
    <strong>{title}</strong>
    {row.risk && <span className="ml-2 text-text-secondary">{t(`permission.risk.${row.risk}`)}</span>}
    {[...new Set([row.toolName, row.title, row.summary, row.question])].map(text => text &&
      <p className="whitespace-pre-wrap" key={text}>{text}</p>)}
    {respond && offered.length ? <div className="flex flex-wrap items-center justify-end gap-2">
      {row.kind !== "tool" && <span className="text-text-secondary">{t("chat.relayApproveOnHost")}</span>}
      {offered.map(([decision, label]) => <Button key={decision} disabled={disabled} onClick={() => respond(decision)}>
        {label}
      </Button>)}
    </div> : <p className="text-text-secondary">{t("chat.relayOnHost")}</p>}
  </Panel>;
}

function InputCard({ row, disabled, respond }: {
  row: RelayPendingInput;
  disabled: boolean;
  respond?: (answers: RelayRespondInput["answers"]) => void;
}) {
  const { t } = useTranslation();
  const [drafts, setDrafts] = useState<string[][]>(() => row.questions.map(() => []));
  const edit = (index: number, next: string[]) => setDrafts(previous => previous.map((draft, at) => at === index ? next : draft));
  const answers = drafts.map((draft, index) => {
    const values = row.questions[index].options.length ? draft : draft.map(text => text.trim()).filter(Boolean);
    return values.length ? values : null;
  });
  return <Panel className="space-y-3 p-3">
    <strong>{t("askTool.title")}</strong>
    {row.questions.map(({ id, question, multiSelect, options }, index) => {
      const draft = drafts[index];
      return <fieldset key={`${index}:${id}`} className="min-w-0 space-y-2" disabled={disabled}>
        <legend>{question}</legend>
        {!respond ? <p className="text-text-secondary">{options.join(" · ")}</p> : !options.length ? (
          <Input aria-label={question} value={draft[0] ?? ""} autoComplete="off" placeholder={t("askTool.customPlaceholder")}
            onChange={event => edit(index, [event.currentTarget.value])} />
        ) : multiSelect ? (
          <CheckboxGroup className="flex-wrap" label={question} values={draft} disabled={disabled}
            options={[...new Set(options)].map(value => ({ label: value, value }))}
            onChange={choices => edit(index, choices)} />
        ) : (
          <Select aria-label={question} value={draft[0] ?? ""} onChange={event => {
            const choice = event.currentTarget.value;
            edit(index, choice ? [choice] : []);
          }}>
            <option value="">{t("askTool.skip")}</option>
            {[...new Set(options)].map(value => <option key={value} value={value}>{value}</option>)}
          </Select>
        )}
      </fieldset>;
    })}
    {respond ? <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="text-text-secondary">{t("chat.relaySkipBlank")}</span>
      <Button disabled={disabled} variant="primary" onClick={() => respond(answers)}>{t("askTool.submit")}</Button>
    </div> : <p className="text-text-secondary">{t("chat.relayOnHost")}</p>}
  </Panel>;
}

export function RelayDecisions(props: Props) {
  const { t } = useTranslation();
  const { snapshot, failed, readFailed, busy, submit, refresh } = useDecisions(props);
  if (!failed && !readFailed && !snapshot?.approvals.length && !snapshot?.inputs.length) return null;
  const { sessionId } = props;
  return <div className="max-h-[40vh] space-y-2 overflow-y-auto text-sm [overflow-wrap:anywhere]" aria-busy={busy}>
    {(failed || readFailed) && <div role="alert">
      {t("chat.relayDecisionFailed")}
      {readFailed && <Button size="sm" disabled={busy} onClick={() => void refresh()}>{t("errors.action.retry")}</Button>}
    </div>}
    {snapshot?.approvals.map(row => <ApprovalCard key={row.id} row={row} disabled={busy}
      respond={snapshot.canApprove === true ? decision => void submit({ sessionId, approvalId: row.id, turnId: row.turnId, decision }, row.expiresAt) : undefined} />)}
    {snapshot?.inputs.map(row => <InputCard key={JSON.stringify([row.id, row.turnId, row.questions, snapshot.canAnswer])} row={row} disabled={busy}
      respond={snapshot.canAnswer === true ? answers => void submit({ sessionId, inputId: row.id, turnId: row.turnId, answers }, row.expiresAt) : undefined} />)}
  </div>;
}
