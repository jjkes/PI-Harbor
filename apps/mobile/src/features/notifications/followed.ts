/*
 * The phone's per-session “关注” bell (android app design §6.1): the sessions
 * whose finished turns notify this phone even when another device started the
 * turn.
 *
 * Pure on purpose: the stored list goes in, the next list comes out, so the
 * rules (what a key looks like, what a damaged document reads as, what adding
 * the same session twice does) are tested in Node. `center.ts` reads the list
 * through its `followed` resolver and the sealed settings document persists it.
 */

/**
 * The stable key one followed session is stored under. Keys are only ever
 * compared as a whole, like the §6.4 notification id, so a Host id containing
 * a colon would be the one way two different pairs could collide.
 */
export function followedKey(hostId: string, sessionId: string): string {
  return `${hostId}:${sessionId}`;
}

function dedupe(entries: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const entry of entries) {
    if (seen.has(entry)) continue;
    seen.add(entry);
    unique.push(entry);
  }
  return unique;
}

/**
 * Total read of a stored list, field-level like the rest of the settings
 * document: anything that is not an array of non-empty strings reads as an
 * empty list, and duplicates collapse. A document written before the bell
 * existed has no field at all and therefore follows nothing (§6.1: off unless
 * the phone stored it).
 */
export function followedList(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  const entries = value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
  return dedupe(entries);
}

/** Whether this phone's bell is on for one session. */
export function isFollowed(list: readonly string[], hostId: string, sessionId: string): boolean {
  return list.includes(followedKey(hostId, sessionId));
}

/** Adding or removing one session, keeping the stored list free of duplicates. */
export function withFollowed(
  list: readonly string[],
  hostId: string,
  sessionId: string,
  followed: boolean,
): readonly string[] {
  const key = followedKey(hostId, sessionId);
  const rest = dedupe(list.filter((entry) => typeof entry === "string" && entry.length > 0 && entry !== key));
  return followed ? [...rest, key] : rest;
}
