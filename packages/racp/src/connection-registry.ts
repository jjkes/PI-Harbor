/**
 * Connections indexed by the principal they authenticate as (spec §4.6).
 *
 * The server keeps the connection objects; this index only answers "which
 * connection ids belong to this subject". A subject may have more than one
 * connection (a device that reconnected before its old socket was noticed, or
 * an account device with several routes), so closing by subject must handle a
 * set and stay consistent when a connection closes underneath it.
 */
export class ConnectionRegistry {
  private readonly bySubject = new Map<string, Set<string>>();

  add(subject: string, connectionId: string): void {
    const ids = this.bySubject.get(subject);
    if (ids) ids.add(connectionId);
    else this.bySubject.set(subject, new Set([connectionId]));
  }

  remove(subject: string, connectionId: string): void {
    const ids = this.bySubject.get(subject);
    if (!ids) return;
    ids.delete(connectionId);
    if (ids.size === 0) this.bySubject.delete(subject);
  }

  /** A snapshot: callers close connections and re-enter the registry while iterating. */
  idsFor(subject: string): string[] {
    return [...(this.bySubject.get(subject) ?? [])];
  }

  subjects(): string[] {
    return [...this.bySubject.keys()];
  }

  get size(): number {
    let total = 0;
    for (const ids of this.bySubject.values()) total += ids.size;
    return total;
  }

  clear(): void {
    this.bySubject.clear();
  }
}
