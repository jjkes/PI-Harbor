import { createHash } from "node:crypto";
import type { QueuedTurnRecord } from "@pi-harbor/agent-host";
import type { AccountSnapshot } from "@pi-harbor/relay-client/account";
import { RELAY_SUBJECT_PREFIX, parseAccountDeviceSubject } from "@pi-harbor/shared";
import type { AgentHostBridge } from "../agent-host-bridge";

type Operation = "cancelQueuedByPrincipal" | "abortRunningByPrincipal";
type Reason = "host_sharing_disabled" | "device_removed" | "consent_withdrawn";
type Cancellation = { subject: string; relayScope: string; reason: Reason; pending: boolean };

type GrantScope = {
  accountId: string;
  relayScope: string;
  localDeviceId: string;
  sharing: boolean;
  ready: boolean;
  controllers: Set<string>;
  removed: Set<string>;
  /** Signed device descriptors of this ledger: deviceId → label (`§3`). */
  labels: ReadonlyMap<string, string>;
};

function grants(snapshot: AccountSnapshot | null): GrantScope | null {
  if (snapshot?.state !== "trusted") return null;
  const { accountId, genesisHash, deviceId, head, trust, authorizedControllerIds } = snapshot;
  if (!accountId || !genesisHash || !deviceId || trust?.account !== accountId ||
      trust.genesisHash !== genesisHash || !trust.devices.has(deviceId) ||
      !head?.headHash || head.seq !== trust.headSeq || head.headHash !== trust.headHash) return null;
  return {
    accountId,
    relayScope: createHash("sha256").update(JSON.stringify([genesisHash, deviceId])).digest("hex"),
    localDeviceId: deviceId,
    sharing: snapshot.sharingEnabled === true,
    ready: snapshot.relayHostReady === true && snapshot.relayReachable === true,
    controllers: new Set(authorizedControllerIds?.filter(id => id !== deviceId && trust.devices.has(id))),
    removed: new Set([...(trust.everSeen ?? [])].filter(id => !trust.devices.has(id))),
    labels: new Map([...trust.devices.values()].map(({ descriptor }) => [descriptor.deviceId, descriptor.label])),
  };
}

function sameScope(before: GrantScope, after: GrantScope): boolean {
  return before.accountId === after.accountId && before.relayScope === after.relayScope;
}

function subjectOf(scope: GrantScope, id: string): string {
  return `${RELAY_SUBJECT_PREFIX}${scope.accountId}:${id}`;
}

function fenceKey(subject: string, relayScope: string): string {
  return `${relayScope}:${subject}`;
}

/** Observe Main's uncoalesced snapshots. Link readiness and presence are not revocation signals. */
export function createRelayTurnControl(options: {
  getAgentHost(): (Pick<AgentHostBridge["agentHost"], Operation> & { kickDeferredQueues?(): void }) | undefined;
  onFailure(operation: Operation, reason: Reason): void;
}) {
  let current: GrantScope | null = null;
  let lastTrusted: GrantScope | null = null;
  // A temporary loss of grants must not hide a later sharing or removal transition.
  const knownControllers = new Set<string>();
  // A controller subject can recur on another ledger or target device.
  const blocked = new Map<string, Cancellation>();

  function authorizeDelivery(record: Pick<QueuedTurnRecord, "principalSubject" | "relayScope">): "deliver" | "defer" | "cancel" {
    const subject = record.principalSubject;
    if (!subject.startsWith(RELAY_SUBJECT_PREFIX)) return "deliver";
    if (!current || record.relayScope !== current.relayScope) return "defer";
    const peer = parseAccountDeviceSubject(subject);
    if (!peer || current.accountId !== peer.accountId || current.localDeviceId === peer.deviceId) return "defer";
    if (current.removed.has(peer.deviceId)) return "cancel";
    return current.sharing && current.ready && current.controllers.has(peer.deviceId) && !blocked.has(fenceKey(subject, current.relayScope))
      ? "deliver" : "defer";
  }

  function relayScopeForPrincipal(subject: string): string | undefined {
    if (!current || !subject.startsWith(RELAY_SUBJECT_PREFIX)) return undefined;
    const { relayScope } = current;
    return authorizeDelivery({ principalSubject: subject, relayScope }) === "deliver" ? relayScope : undefined;
  }

  /**
   * The device that started a turn (detailed design §4.12). Labels come from
   * the signed ledger descriptors, never from a request or a Principal. A
   * transiently missing snapshot keeps the last trusted labels; signing out
   * clears them, so no account means no origin.
   */
  function resolveOrigin(subject: string): { deviceId: string; label: string } | undefined {
    if (!subject.startsWith(RELAY_SUBJECT_PREFIX)) return undefined;
    const peer = parseAccountDeviceSubject(subject);
    if (!peer) return undefined;
    const scope = current ?? lastTrusted;
    if (!scope || scope.accountId !== peer.accountId) return undefined;
    const label = scope.labels.get(peer.deviceId);
    return label === undefined ? undefined : { deviceId: peer.deviceId, label };
  }

  function fence(subject: string, relayScope: string, reason: Reason): Cancellation {
    const request = { subject, relayScope, reason, pending: true };
    blocked.set(fenceKey(subject, relayScope), request);
    return request;
  }

  async function cancel(request: Cancellation): Promise<boolean> {
    const { subject, relayScope, reason } = request;
    try {
      const host = options.getAgentHost();
      if (!host) throw new Error("Agent host unavailable");
      await host.cancelQueuedByPrincipal(subject, reason, relayScope);
    } catch {
      request.pending = false;
      // The underlying error and principal can contain private account data.
      options.onFailure("cancelQueuedByPrincipal", reason);
      return false;
    }
    const key = fenceKey(subject, relayScope);
    if (blocked.get(key) !== request) return false;
    blocked.delete(key);
    // Sharing may have reopened while the durable removal was in flight.
    if (relayScopeForPrincipal(subject) === relayScope) options.getAgentHost()?.kickDeferredQueues?.();
    return true;
  }

  async function abortRemoved({ subject, relayScope }: Cancellation): Promise<void> {
    try {
      const host = options.getAgentHost();
      if (!host) throw new Error("Agent host unavailable");
      await host.abortRunningByPrincipal(subject, "device_removed", relayScope);
    } catch {
      options.onFailure("abortRunningByPrincipal", "device_removed");
    }
  }

  async function onWithdrawal(subject: string): Promise<void> {
    const peer = parseAccountDeviceSubject(subject);
    if (!peer || !current || peer.accountId !== current.accountId || !current.controllers.has(peer.deviceId) ||
        blocked.get(fenceKey(subject, current.relayScope))?.pending) throw new Error("Relay withdrawal conflict");
    const scope = current;
    if (!await cancel(fence(subject, scope.relayScope, "consent_withdrawn")) || !current || !sameScope(scope, current)) {
      throw new Error("Relay withdrawal failed");
    }
  }

  function sync(snapshot: AccountSnapshot | null): void {
    const before = current;
    const after = grants(snapshot);
    current = after;
    // Missing evidence suspends delivery; it is not a sign-out or a verified removal.
    if (!after && snapshot && snapshot.state === "trusted") return;
    const previous = lastTrusted;
    const continuing = previous && after && sameScope(previous, after);
    const cancellations: Cancellation[] = [];
    if (previous) {
      for (const id of knownControllers) {
        const subject = subjectOf(previous, id);
        if (continuing && after.removed.has(id)) {
          knownControllers.delete(id);
          cancellations.push(fence(subject, previous.relayScope, "device_removed"));
        } else if (previous.sharing && (!continuing || !after.sharing)) {
          cancellations.push(fence(subject, previous.relayScope, "host_sharing_disabled"));
        }
      }
    }
    if (!continuing) knownControllers.clear();
    if (after) for (const id of after.controllers) knownControllers.add(id);
    lastTrusted = after;

    // Install every fence before the first AgentHost call can synchronously re-enter.
    for (const request of cancellations) {
      void cancel(request);
      if (request.reason === "device_removed") void abortRemoved(request);
    }
    if (!after || current !== after) return;
    const same = before && sameScope(before, after);
    const newlyReady = after.sharing && after.ready && [...after.controllers].some(id =>
      !blocked.has(fenceKey(subjectOf(after, id), after.relayScope)) &&
      (!same || !before.sharing || !before.ready || !before.controllers.has(id)));
    const newlyRemoved = [...after.removed].some(id => !same || !before.removed.has(id));
    if (newlyReady || newlyRemoved) options.getAgentHost()?.kickDeferredQueues?.();
  }

  return Object.assign(sync, { authorizeDelivery, relayScopeForPrincipal, onWithdrawal, resolveOrigin });
}
