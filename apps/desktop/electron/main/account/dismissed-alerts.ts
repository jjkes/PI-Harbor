/*
 * Locally dismissed account alerts (detailed design §5.4 `dismissAlert`, §7.2).
 *
 * The account client's `state.json` belongs to relay-client and Main never
 * writes it, so read notice ids live in their own small JSON file inside the
 * account directory. The file holds ids only: no token, key or account secret
 * ever reaches it. Writes go to a temporary file in the same directory and are
 * renamed into place, with mode 0600, and this store serialises them so two
 * dismissals in a row cannot drop one id.
 */
import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const FORMAT_VERSION = 1;
const MAX_ALERT_ID_LENGTH = 128;
const MAX_DISMISSED = 1_000;

/** What the file on disk looks like; `version` lets a later format migrate. */
type DismissedAlertsFile = { version: number; alerts: string[] };

export interface DismissedAlertsStore {
  /** The ids known right now; empty before `load()` finishes. */
  ids(): ReadonlySet<string>;
  /** Read the file once; a missing file means nothing was dismissed yet. */
  load(): Promise<void>;
  /** Record one id and persist the whole set atomically. */
  add(alertId: string): Promise<void>;
}

export function createDismissedAlertsStore(options: {
  file: string;
  /** Receives a fixed message when the file cannot be read or written. */
  log?: (message: string) => void;
}): DismissedAlertsStore {
  const { file, log } = options;
  const known = new Set<string>();
  let writes: Promise<void> = Promise.resolve();

  function parse(text: string): string[] | null {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return null;
    }
    const record = parsed as Partial<DismissedAlertsFile> | null;
    if (record === null || typeof record !== "object" || record.version !== FORMAT_VERSION) return null;
    if (!Array.isArray(record.alerts)) return null;
    const ids = record.alerts.filter(
      (id): id is string => typeof id === "string" && id.length > 0 && id.length <= MAX_ALERT_ID_LENGTH,
    );
    return ids.slice(-MAX_DISMISSED);
  }

  async function persist(): Promise<void> {
    const directory = dirname(file);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
    const body: DismissedAlertsFile = { version: FORMAT_VERSION, alerts: [...known] };
    await writeFile(temporary, `${JSON.stringify(body)}\n`, { encoding: "utf8", mode: 0o600 });
    await chmod(temporary, 0o600);
    await rename(temporary, file);
  }

  return {
    ids: () => known,
    async load() {
      let text: string;
      try {
        text = await readFile(file, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        log?.("dismissed alerts file could not be read; treating every notice as unread");
        return;
      }
      const ids = parse(text);
      if (ids === null) {
        log?.("dismissed alerts file is unreadable; treating every notice as unread");
        return;
      }
      for (const id of ids) known.add(id);
    },
    async add(alertId) {
      if (known.has(alertId)) return;
      known.add(alertId);
      writes = writes.then(
        () => persist(),
        () => persist(),
      );
      try {
        await writes;
      } catch {
        // The id stays in memory so the notice stays dismissed for this run; the
        // caller is told the write failed rather than the failure being hidden.
        throw new Error("dismissed alerts file could not be written");
      }
    },
  };
}
