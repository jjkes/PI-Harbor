import type { RacpProjectSummary, RacpProjectWorkspace, RacpSession } from "@pi-harbor/shared";

import type { HostLink, HostLinkState } from "./host-link";
import type { HostManagement } from "./host-management";

/*
 * The phone's live connections, one per Host (android app design §3.2, §5.1).
 *
 * `HostConnections` is the in-process owner of those connections: it diffs the
 * account's Host list into open links, refreshes what A-04 and A-05 render, and
 * closes a link the moment its Host leaves the list. Keeping it out of React means
 * a re-render never opens or closes a connection; the hook above it only reads
 * `view()`.
 */

export type HostTarget = {
  readonly deviceId: string;
  readonly hostId: string;
  readonly label: string;
  readonly online: boolean;
};

/** One project and its project workspaces as reported by a manageable Host. */
export type HostProjectInventory = {
  readonly project: RacpProjectSummary;
  readonly workspaces: readonly RacpProjectWorkspace[];
};

/** What one Host contributes to A-04, A-05 and the task view. */
export type HostSessions = {
  readonly target: HostTarget;
  readonly state: HostLinkState;
  readonly sessions: readonly RacpSession[];
  /** Project/workspace inventory, present only when `relayManage` is negotiated. */
  readonly projects?: readonly HostProjectInventory[];
  /** Copy key when this Host's list could not be read. */
  readonly failureKey: string | null;
};

/**
 * What the registry needs from a link: enough to list sessions and to close. The
 * conversation methods (§5.3–§5.5) are deliberately not part of this type, so the
 * registry — and its tests — stay independent of A-07.
 */
export type ConnectedLink = Pick<
  HostLink,
  "deviceId" | "hostId" | "state" | "policy" | "listSessions" | "listProjects" | "close"
> & {
  connect(): Promise<void>;
  readonly management?: HostManagement | null;
};

/** Builds the link for one Host; `null` means the phone cannot reach it (§3.12). */
export type HostLinkFactory<L extends ConnectedLink = ConnectedLink> = (target: HostTarget) => L | null;

export type HostConnectionsOptions<L extends ConnectedLink = ConnectedLink> = {
  readonly create: HostLinkFactory<L>;
  /** Called after any state change; the hook schedules a render from it. */
  readonly onChange?: () => void;
};

/** The one copy key a failed listing shows: the reason is in the log, not the UI. */
export const HOST_UNREACHABLE_KEY = "mobile.hosts.unreachable";

export class HostConnections<L extends ConnectedLink = ConnectedLink> {
  private readonly links = new Map<string, L>();
  private readonly sessions = new Map<string, readonly RacpSession[]>();
  private readonly inventories = new Map<string, readonly HostProjectInventory[]>();
  private readonly failures = new Map<string, string | null>();
  private targets: readonly HostTarget[] = [];
  private disposed = false;

  constructor(private readonly options: HostConnectionsOptions<L>) {}

  /** Align the open links with the account's Host list. */
  async sync(next: readonly HostTarget[]): Promise<void> {
    if (this.disposed) return;
    this.targets = next;
    const wanted = new Map(next.map((target) => [target.deviceId, target]));
    const closing: Promise<void>[] = [];
    for (const id of this.failures.keys()) if (!wanted.has(id)) this.failures.delete(id);

    for (const [deviceId, link] of [...this.links]) {
      const target = wanted.get(deviceId);
      if (target?.online && target.hostId === link.hostId) continue;
      this.links.delete(deviceId);
      this.sessions.delete(deviceId);
      this.inventories.delete(deviceId);
      this.failures.delete(deviceId);
      closing.push(link.close().catch(() => console.warn("Host link could not be closed")));
    }

    for (const target of next) {
      if (this.links.has(target.deviceId)) continue;
      const link = this.options.create(target);
      if (link === null) {
        this.failures.set(target.deviceId, HOST_UNREACHABLE_KEY);
        continue;
      }
      this.links.set(target.deviceId, link);
      this.failures.set(target.deviceId, null);
    }

    this.options.onChange?.();
    await Promise.all(closing);
  }

  /** Connect every link that is not connected yet and re-read its session list. */
  async refresh(): Promise<void> {
    if (this.disposed) return;
    await Promise.all(
      this.targets.map(async (target) => {
        const link = this.links.get(target.deviceId);
        if (link === undefined) {
          if (!this.failures.has(target.deviceId)) this.failures.set(target.deviceId, HOST_UNREACHABLE_KEY);
          return;
        }
        try {
          if (link.state !== "connected") await link.connect();
          if (this.links.get(target.deviceId) !== link) return;
          const sessions = await link.listSessions();
          if (this.links.get(target.deviceId) !== link) return;
          this.sessions.set(target.deviceId, sessions);
          this.failures.set(target.deviceId, null);
          const management = link.management ?? null;
          if (!management) {
            this.inventories.delete(target.deviceId);
          } else {
            try {
              const projects = (await management.listProjects()).filter(({ archived }) => !archived);
              const rows = await Promise.all(projects.map(async (project) => {
                try {
                  return { project, workspaces: await management.listProjectWorkspaces(project.id) };
                } catch {
                  return { project, workspaces: [] as const };
                }
              }));
              if (this.links.get(target.deviceId) !== link) return;
              this.inventories.set(target.deviceId, rows);
            } catch {
              if (this.links.get(target.deviceId) !== link) return;
              this.inventories.delete(target.deviceId);
            }
          }
        } catch {
          if (this.links.get(target.deviceId) !== link) return;
          // A Host that fails to connect or list stays in the model with its last
          // known sessions and an explicit failure, never silently empty (§5.1).
          this.failures.set(target.deviceId, HOST_UNREACHABLE_KEY);
        }
      }),
    );
    if (!this.disposed) this.options.onChange?.();
  }

  /** The model A-04 and A-05 render, in the account's Host order. */
  view(): readonly HostSessions[] {
    return this.targets.map((target) => {
      const link = this.links.get(target.deviceId);
      return {
        target,
        state: link?.state ?? "offline",
        sessions: this.sessions.get(target.deviceId) ?? [],
        ...(this.inventories.has(target.deviceId) ? { projects: this.inventories.get(target.deviceId) } : {}),
        failureKey: this.failures.get(target.deviceId) ?? null,
      };
    });
  }

  /** The focused conversation reads from the registry's existing link. */
  link(deviceId: string): L | null {
    return this.links.get(deviceId) ?? null;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const open = [...this.links.values()];
    this.links.clear();
    this.sessions.clear();
    this.inventories.clear();
    this.failures.clear();
    this.targets = [];
    await Promise.all(open.map((link) => link.close().catch(() => undefined)));
  }
}
