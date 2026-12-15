import { useState } from "react";
import { api } from "../../../lib/api";
import { isRemoteSession } from "../../../lib/remote-session-safety";
import { useAppStore } from "../../../stores/app-store";
import type { TFunction } from "i18next";
import { Button, TooltipButton } from "../../../components/ui";
import {
  IconArrowDown,
  IconArrowUp,
  IconFolder,
  IconPencil,
  IconX,
} from "../../../components/icons";
import type { ComposerDropItem } from "../../../lib/composer-drop";
import {
  isPendingQueuedPrompt,
  isPromotedQueuedPrompt,
  type QueuedPrompt,
  type QueuedPromptDirection,
} from "../../../lib/queued-prompts";

export type ComposerStatusProps = {
  t: TFunction;
  queuedPrompts: readonly QueuedPrompt[];
  removeQueuedPrompt: (id: string) => void;
  moveQueuedPrompt: (id: string, direction: QueuedPromptDirection) => Promise<void>;
  editQueuedPrompt: (id: string) => void;
  sendQueuedNow: (id: string) => Promise<void>;
  approvalPending: boolean;
  droppedDirectories: ComposerDropItem[];
  openDroppedFolderAsProject: () => Promise<void>;
  insertDroppedDirectoryPaths: () => void;
  dismissDroppedDirectories: () => void;
};

/** Non-editor composer status rows: queue and folder drops. */
export function ComposerStatus({
  t,
  queuedPrompts,
  removeQueuedPrompt,
  moveQueuedPrompt,
  editQueuedPrompt,
  sendQueuedNow,
  approvalPending,
  droppedDirectories,
  openDroppedFolderAsProject,
  insertDroppedDirectoryPaths,
  dismissDroppedDirectories,
}: ComposerStatusProps) {
  return (
    <>
      <QueueHeldBanner t={t} />
      {queuedPrompts.length ? (
        <div
          className="composer-queued-prompts"
          role="list"
          aria-label={t("chat.queuedPrompts")}
        >
          {queuedPrompts.map((item) => {
            if (item.review) {
              return <QueueReview key={`${item.sessionId}:${item.id}:${item.review}`} item={item} t={t} />;
            }
            const label =
              item.content.trim() ||
              item.draft.fileReferences.map((reference) => reference.name).join(", ") ||
              t("chat.queuedPromptEmpty");
            const promoted = isPromotedQueuedPrompt(item);
            const pending = isPendingQueuedPrompt(item);
            const actionsLocked = promoted || pending;
            const sendNowLocked = approvalPending || actionsLocked;
            // Pending rows have no Host id. Promoted rows keep their order,
            // but remain cancellable until the Host starts delivery.
            const actionLabel = (action: string) =>
              promoted
                ? `${action} · ${t("chat.sendNowPending")}`
                : pending
                  ? `${action} · ${t("common.saving")}`
                  : action;
            return (
              <div
                key={item.id}
                className="composer-queued-prompt"
                role="listitem"
                data-testid="queued-prompt"
                data-priority={promoted ? "true" : "false"}
              >
                <span className="composer-queued-prompt-text" title={label}>
                  {label}
                </span>
                <TooltipButton
                  type="button"
                  className="composer-queued-prompt-action composer-queued-prompt-move-up"
                  tooltip={actionLabel(t("chat.moveQueuedPromptUp"))}
                  ariaLabel={actionLabel(t("chat.moveQueuedPromptUp"))}
                  disabled={actionsLocked}
                  aria-disabled={actionsLocked}
                  onClick={() => void moveQueuedPrompt(item.id, "up")}
                >
                  <IconArrowUp size={13} aria-hidden />
                </TooltipButton>
                <TooltipButton
                  type="button"
                  className="composer-queued-prompt-action composer-queued-prompt-move-down"
                  tooltip={actionLabel(t("chat.moveQueuedPromptDown"))}
                  ariaLabel={actionLabel(t("chat.moveQueuedPromptDown"))}
                  disabled={actionsLocked}
                  aria-disabled={actionsLocked}
                  onClick={() => void moveQueuedPrompt(item.id, "down")}
                >
                  <IconArrowDown size={13} aria-hidden />
                </TooltipButton>
                <TooltipButton
                  type="button"
                  className="composer-queued-prompt-send-now"
                  tooltip={actionLabel(t("chat.sendNow"))}
                  ariaLabel={actionLabel(t("chat.sendNow"))}
                  disabled={sendNowLocked}
                  aria-disabled={sendNowLocked}
                  onClick={() => void sendQueuedNow(item.id)}
                >
                  {promoted
                    ? t("chat.sendNowPending")
                    : pending
                      ? t("common.saving")
                      : t("chat.sendNow")}
                </TooltipButton>
                <TooltipButton
                  type="button"
                  className="composer-queued-prompt-action composer-queued-prompt-edit"
                  tooltip={actionLabel(t("chat.editQueuedPrompt"))}
                  ariaLabel={actionLabel(t("chat.editQueuedPrompt"))}
                  disabled={actionsLocked}
                  aria-disabled={actionsLocked}
                  onClick={() => editQueuedPrompt(item.id)}
                >
                  <IconPencil size={13} aria-hidden />
                </TooltipButton>
                <TooltipButton
                  type="button"
                  className="composer-queued-prompt-action composer-queued-prompt-remove"
                  tooltip={pending ? actionLabel(t("chat.removeQueuedPrompt")) : t("chat.removeQueuedPrompt")}
                  ariaLabel={pending ? actionLabel(t("chat.removeQueuedPrompt")) : t("chat.removeQueuedPrompt")}
                  disabled={pending}
                  aria-disabled={pending}
                  onClick={() => removeQueuedPrompt(item.id)}
                >
                  <IconX size={13} aria-hidden />
                </TooltipButton>
              </div>
            );
          })}
        </div>
      ) : null}
      {droppedDirectories.length ? (
        <div className="composer-directory-drop" role="status">
          <IconFolder size={13} aria-hidden />
          <span className="composer-directory-drop-name">
            {t("project.droppedFolder", {
              count: droppedDirectories.length,
              defaultValue: "Folder dropped",
            })}
          </span>
          <button
            type="button"
            className="composer-directory-drop-action"
            data-action="open-dropped-folder-project"
            onClick={() => void openDroppedFolderAsProject()}
          >
            {t("project.openAsProject", { defaultValue: "Open as project" })}
          </button>
          <button
            type="button"
            className="composer-directory-drop-action"
            data-action="reference-dropped-folder"
            onClick={insertDroppedDirectoryPaths}
          >
            {t("project.referenceFolder", { defaultValue: "Reference folder" })}
          </button>
          <TooltipButton
            type="button"
            className="composer-directory-drop-dismiss"
            tooltip={t("nav.dismissFolderDrop")}
            ariaLabel={t("nav.dismissFolderDrop")}
            onClick={dismissDroppedDirectories}
          >
            <IconX size={13} aria-hidden />
          </TooltipButton>
        </div>
      ) : null}
    </>
  );
}

/** A restored local queue stays held until the user releases it (design §4.8, P-17). */
function QueueHeldBanner({ t }: { t: TFunction }) {
  const sessionId = useAppStore(state => state.activeSessionId);
  const held = useAppStore(state => typeof state.activeSessionId === "string" && state.queueHeld[state.activeSessionId] === true);
  const local = useAppStore(state => {
    const session = state.sessions.find(row => row.id === state.activeSessionId);
    return session !== undefined && !isRemoteSession(session) && session.source !== "pi-native";
  });
  const resumeQueue = useAppStore(state => state.resumeQueue);
  const [busy, setBusy] = useState(false);
  if (typeof sessionId !== "string" || !held || !local) return null;
  return (
    <div className="composer-queue-held" role="status" aria-busy={busy}>
      <span>{t("chat.relayHeld")}</span>
      <Button
        size="sm"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          void resumeQueue(sessionId).finally(() => setBusy(false));
        }}
      >
        {t("chat.relayResume")}
      </Button>
    </div>
  );
}

function isLocalReview(state: ReturnType<typeof useAppStore.getState>, item: QueuedPrompt) {
  const session = state.sessions.find(row => row.id === item.sessionId);
  return state.activeSessionId === item.sessionId && !state.selectingSessionId && session !== undefined &&
    !isRemoteSession(session) && session.source !== "pi-native" && !isPendingQueuedPrompt(item);
}

/** Unknown delivery and missing legacy grants can only be dismissed on the owning Desktop. */
function QueueReview({ item, t }: { item: QueuedPrompt; t: TFunction }) {
  const local = useAppStore(state => isLocalReview(state, item));
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  if (!local) return null;
  const reason = item.review === "legacy" ? t("chat.reviewLegacy") : t("chat.reviewUnknown");
  const files = item.draft.fileReferences.map(file => file.name).join(", ");
  const content = [item.content, files].filter(Boolean).join("\n") || t("chat.queuedPromptEmpty");

  async function dismiss() {
    const state = useAppStore.getState();
    if (!confirming || busy || !item.review || !isLocalReview(state, item) ||
      !state.queuedPrompts[item.sessionId]?.includes(item)) return;
    setBusy(true);
    setFailed(false);
    try {
      const result = await api.dismissReviewed(item.sessionId, item.id, item.review);
      if (result.ok !== true) {
        setFailed(true);
        return;
      }
      await state.refreshQueuedPrompts(item.sessionId);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div role="listitem" className="composer-queued-prompt" aria-busy={busy}>
      <div className="min-w-0 w-full">
        <div className="flex items-center gap-2">
          <strong>{reason}</strong>
          {!confirming && <>
            <span className="composer-queued-prompt-text" title={content}>{content}</span>
            <Button size="sm" onClick={() => setConfirming(true)}>{t("chat.reviewAction")}</Button>
          </>}
        </div>
        {confirming && <>
          <div className="max-h-32 overflow-auto whitespace-pre-wrap break-words">{content}</div>
          <p>{t("chat.reviewWarning")}</p>
          {failed && <div role="alert">{t("chat.reviewFailed")}</div>}
          <div className="flex flex-wrap justify-end gap-2">
            <Button size="sm" disabled={busy} onClick={() => setConfirming(false)}>{t("common.cancel")}</Button>
            <Button size="sm" variant="danger" disabled={busy} onClick={() => void dismiss()}>{t("chat.reviewRemove")}</Button>
          </div>
        </>}
      </div>
    </div>
  );
}
