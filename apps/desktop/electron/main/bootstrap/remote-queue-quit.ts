import { dialog, type BrowserWindow } from "electron";
import { catalogs, resolveLocale } from "@pi-harbor/i18n";
import type { PendingRemoteQueue } from "./shutdown";

/**
 * Quit confirmation for remote messages still queued on this Host (detailed
 * design §5.9, T-DM-13 / P-18). Quitting is not withdrawing consent: the
 * question never sends `bye` and never revokes anything; it only lets the user
 * keep the app open instead of dropping another device's queued messages.
 */

export type RemoteQueueQuitCopy = {
  title: string;
  message: string;
  detail?: string;
  confirm: string;
  cancel: string;
};

/**
 * Copy dedicated to this question. The locale catalogs are owned separately;
 * until these keys exist in all locales the dialog falls back to the existing
 * sharing line (with the real counts) and the existing quit question.
 */
const COPY_KEYS = {
  title: ["settings", "account", "sharing", "quitQueuedTitle"],
  body: ["settings", "account", "sharing", "quitQueuedBody"],
  confirm: ["settings", "account", "sharing", "quitQueuedConfirm"],
} as const;

function readCatalogString(root: unknown, path: readonly string[]): string | undefined {
  let cursor: unknown = root;
  for (const key of path) {
    if (typeof cursor !== "object" || cursor === null) return undefined;
    if (!Object.prototype.hasOwnProperty.call(cursor, key)) return undefined;
    cursor = (cursor as Record<string, unknown>)[key];
  }
  return typeof cursor === "string" && cursor.length > 0 ? cursor : undefined;
}

/** Fill `{{queued}}` / `{{running}}` placeholders the way the renderer's i18n would. */
export function interpolateRemoteQueueCounts(template: string, pending: PendingRemoteQueue): string {
  return template.replace(/\{\{\s*(queued|running)\s*\}\}/g, (_match, key: string) =>
    String(key === "queued" ? pending.queued : pending.running));
}

export function remoteQueueQuitCopy(
  locale: string,
  pending: PendingRemoteQueue,
): RemoteQueueQuitCopy {
  const labels = catalogs[resolveLocale(locale)];
  const dedicatedBody = readCatalogString(labels, COPY_KEYS.body);
  const title = readCatalogString(labels, COPY_KEYS.title) ?? labels.tray.confirmQuitTitle;
  const confirm = readCatalogString(labels, COPY_KEYS.confirm) ?? labels.tray.confirmQuit;
  const message = interpolateRemoteQueueCounts(
    dedicatedBody ?? labels.settings.account.sharing.inbound,
    pending,
  );
  const detail = dedicatedBody === undefined ? labels.tray.confirmQuitBody : undefined;
  return {
    title,
    message,
    ...(detail === undefined ? {} : { detail }),
    confirm,
    cancel: labels.common.cancel,
  };
}

export type RemoteQueueQuitDialog = (pending: PendingRemoteQueue) => Promise<boolean>;

export function createRemoteQueueQuitDialog(options: {
  getLocale: () => string;
  getParentWindow: () => BrowserWindow | undefined;
}): RemoteQueueQuitDialog {
  return async (pending) => {
    const copy = remoteQueueQuitCopy(options.getLocale(), pending);
    const parent = options.getParentWindow();
    const messageBox = {
      type: "warning" as const,
      title: copy.title,
      message: copy.message,
      ...(copy.detail === undefined ? {} : { detail: copy.detail }),
      // Cancel is the default and the escape action: keep the app running.
      buttons: [copy.cancel, copy.confirm],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    };
    const { response } = parent
      ? await dialog.showMessageBox(parent, messageBox)
      : await dialog.showMessageBox(messageBox);
    return response === 1;
  };
}
