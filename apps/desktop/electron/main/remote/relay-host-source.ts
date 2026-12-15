import type { ClientTransportFactory } from "@pi-harbor/racp";
import type { AccountSnapshot } from "@pi-harbor/relay-client/account";
import { IPC, RELAY_HOST_PREFIX, type RemoteHostSummary } from "@pi-harbor/shared";
import type { BackendRouter } from "./backend-router.js";
import { createRacpRemoteHostClient, type RacpRemoteHostClient } from "./racp-remote-host-client.js";
import { createRemoteHostConnection, type RemoteHostConnection } from "./remote-host-connection.js";
import { createRemoteSessionCatalog } from "./remote-session-catalog.js";

/** Main-only: account tokens and ledger records never enter the paired registry. */
export interface RelayHostAccount {
  getSnapshot(): Pick<AccountSnapshot, "state" | "accountId" | "deviceId" | "genesisHash" | "hosts" |
    "sharingEnabled" | "relayReachable" | "devicePresence">;
  transportFactory(deviceId: string): ClientTransportFactory;
}

type Target = {
  key: string;
  deviceId: string;
  hostId: string;
  label: string;
  transport?: ClientTransportFactory;
  live?: { adapter: RacpRemoteHostClient; connection: RemoteHostConnection };
  opening?: Promise<RemoteHostSummary>;
  failed?: boolean;
};

function unavailable() {
  return Object.assign(new Error("Relay host unavailable"), { errorCode: "AGENT_UNAVAILABLE" });
}

/** Account-owned connections have no workspace, provider transfer or terminal port. */
export function createRelayHostSource(options: {
  router: BackendRouter;
  clientInfo: { name: string; version: string };
  emit(channel: string, payload: unknown): void;
  log(level: "info" | "warn" | "error", message: string, data?: unknown): void;
}) {
  const targets = new Map<string, Target>();
  const closing = new Set<Promise<void>>();
  let currentAccount: RelayHostAccount | null = null;
  let scope: string | undefined;
  let disposed = false;
  const changed = () => {
    if (!disposed) options.emit(IPC.event.sessionsChanged, { reason: "remote.host.changed" });
  };
  const catalog = createRemoteSessionCatalog({
    getHost(key) {
      const target = targets.get(key);
      const live = target?.live;
      if (!target || !live || live.adapter.state() !== "connected") return;
      return { hostKey: key, label: target.label, client: live.adapter.client, connection: live.connection };
    },
  });

  function summary(target: Target): RemoteHostSummary {
    const state = target.live?.adapter.state();
    const status = target.failed || state === "error" ? "action-required"
      : target.opening ? "connecting" : state ?? "disconnected";
    return {
      hostKey: target.key, label: target.label, url: `pi-relay://${target.deviceId}`,
      transport: "relay", status, connected: status === "connected",
    };
  }

  function disconnect(target: Target) {
    const live = target.live;
    delete target.live;
    delete target.opening;
    delete target.failed;
    catalog.forget(target.key);
    if (!live) return;
    // Remove router registrations synchronously before a replacement can start.
    const task = Promise.allSettled([live.connection.close(), live.adapter.close()]).then(results => {
      closing.delete(task);
      if (results.some(result => result.status === "rejected")) options.log("warn", "relay reader close failed");
    });
    closing.add(task);
  }

  function connect(target: Target): Promise<RemoteHostSummary> {
    if (target.opening) return target.opening;
    if (disposed || !target.transport || targets.get(target.key) !== target) return Promise.reject(unavailable());
    disconnect(target);
    const current = () => !disposed && targets.get(target.key) === target && target.live?.adapter === adapter;
    const adapter = createRacpRemoteHostClient({
      transport: target.transport, expectedHostId: target.hostId, clientInfo: options.clientInfo, relayControl: true,
      reconnect: { enabled: true, baseDelayMs: 500, maxDelayMs: 15_000, maxAttempts: 10 },
      onStateChange: state => {
        if (!current()) return;
        if (state !== "connected") catalog.forget(target.key);
        changed();
      },
    });
    const connection = createRemoteHostConnection({
      hostKey: target.key, hostLabel: target.label, router: options.router, client: adapter.client,
      confirmTerminalOpen: async () => false,
      emit(channel, payload) {
        if (!current()) return;
        if (channel !== IPC.event.sessionsChanged) return options.emit(channel, payload);
        if (adapter.state() !== "connected") return changed();
        void catalog.sessions(target.key).then(() => { if (current()) changed(); }, () => {
          if (current()) options.log("warn", "relay session refresh failed");
        });
      },
      log: (level, message) => options.log(level, message),
    });
    target.live = { adapter, connection };
    const check = () => { if (!current() || adapter.state() !== "connected") throw unavailable(); };
    target.opening = Promise.resolve().then(async () => {
      if (!current()) throw unavailable();
      await adapter.connect();
      check();
      await connection.open();
      check();
      await catalog.sessions(target.key);
      check();
      delete target.opening;
      changed();
      return summary(target);
    }).catch(() => {
      if (current()) {
        disconnect(target);
        target.failed = true;
        changed();
      }
      throw unavailable();
    });
    return target.opening;
  }

  function sync(account: RelayHostAccount | null) {
    if (disposed) return;
    const snapshot = account?.getSnapshot();
    const nextScope = snapshot?.state === "trusted" && snapshot.sharingEnabled === true &&
      snapshot.accountId && snapshot.genesisHash && snapshot.deviceId
      ? JSON.stringify([snapshot.accountId, snapshot.genesisHash, snapshot.deviceId]) : undefined;
    const candidates = new Map<string, Target>();
    if (account && nextScope && snapshot) {
      // `hosts` comes from the persisted, verified ledger. Presence alone can
      // neither add a host nor change its identity, even after a restart.
      for (const host of snapshot.hosts) {
        const { deviceId, hostId, label } = host;
        if (deviceId === snapshot.deviceId || !deviceId || deviceId.includes(":") || !hostId?.trim()) continue;
        const presence = snapshot.devicePresence?.get(deviceId);
        const online = snapshot.relayReachable === true && host.online && presence?.online && presence.sharing;
        const key = RELAY_HOST_PREFIX + deviceId;
        const previous = targets.get(key);
        if (currentAccount === account && scope === nextScope && previous?.hostId === hostId &&
            previous.label === label && Boolean(previous.transport) === Boolean(online)) {
          candidates.set(key, previous);
        } else {
          candidates.set(key, { key, deviceId, hostId, label,
            ...(online ? { transport: account.transportFactory(deviceId) } : {}),
          });
        }
      }
    }
    scope = nextScope;
    currentAccount = account;
    let dirty = false;
    for (const [key, target] of targets) {
      if (candidates.get(key) === target) continue;
      targets.delete(key);
      disconnect(target);
      dirty = true;
    }
    for (const [key, target] of candidates) {
      if (targets.has(key)) continue;
      targets.set(key, target);
      dirty = true;
      // A peer may not have granted this controller access. Do not retry on
      // unrelated account events; retry on explicit request or a new presence.
      if (target.transport) void connect(target).catch(() => options.log("info", "relay reader unavailable"));
    }
    if (dirty) changed();
  }

  return {
    sync,
    list: () => [...targets.values()].map(summary),
    summaries: catalog.summaries,
    async sessions(key: string) {
      const target = targets.get(key);
      if (!target || !summary(target).connected) throw unavailable();
      return catalog.sessions(key);
    },
    async reconnect(key: string) {
      const target = targets.get(key);
      if (!target) throw unavailable();
      return connect(target);
    },
    async close() {
      disposed = true;
      currentAccount = null;
      for (const target of targets.values()) disconnect(target);
      targets.clear();
      await Promise.all(closing);
    },
  };
}
