/**
 * Download policy for the work-panel browser (ADR 0353 section 8.3).
 *
 * Kept in its own module and typed against `Session` only, so the policy can be
 * exercised without loading Electron's runtime.
 */

import type { Session } from "electron";

/** Sessions whose download guard is already installed (one per partition). */
const downloadGuarded = new WeakSet<object>();

/**
 * Downloads are denied (ADR 0353 section 8.3). A page must not be able to drop
 * files on disk, and until Settings grows an approved download directory there
 * is no place a download could honestly land. The guard is installed once per
 * session partition, so recreating the view cannot stack listeners.
 */
export function denyDownloads(target: Pick<Session, "on">): void {
  if (downloadGuarded.has(target)) return;
  downloadGuarded.add(target);
  target.on("will-download", (event, item) => {
    event.preventDefault();
    item.cancel();
    console.warn("[browser] blocked a download", item.getURL());
  });
}
