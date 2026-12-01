/**
 * Browser storage partitions (ADR 0353 §8.2).
 *
 * Cookies, `localStorage`, and IndexedDB must not leak between projects, so the
 * partition is derived from the project the session belongs to. A session with
 * no project (scratch/temporary) gets an in-memory partition that is destroyed
 * with the app run, and the same session keeps the same partition across its
 * tabs.
 */

import { createHash, randomUUID } from "node:crypto";

/** Partition the shipped browser used before per-project isolation. */
export const LEGACY_BROWSER_PARTITION = "persist:work-browser";

const scratchPartitions = new Map<string, string>();

/**
 * `persist:browser-<project hash>` for a project session, an `ephemeral:`
 * partition for a scratch one. Stable for the same project and for the same
 * scratch session within one app run.
 */
export function browserPartitionFor(
  projectPath: string | null | undefined,
  sessionId: string,
): string {
  const project = projectPath?.trim();
  if (project) {
    const hash = createHash("sha256").update(project).digest("hex").slice(0, 16);
    return `persist:browser-${hash}`;
  }
  const existing = scratchPartitions.get(sessionId);
  if (existing) return existing;
  const created = `ephemeral:browser-${randomUUID()}`;
  scratchPartitions.set(sessionId, created);
  return created;
}

/** Test hook: forget the scratch partition assigned to a session. */
export function forgetScratchPartition(sessionId: string): void {
  scratchPartitions.delete(sessionId);
}
