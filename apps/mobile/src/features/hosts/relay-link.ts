import type { ClientTransportFactory } from "@pi-harbor/racp/client";
import { version } from "../../../app.json";
import type { ConversationLink } from "../conversation/reader";
import type { ConnectedLink, HostLinkFactory } from "./connections";
import { type HostLink, createHostLink } from "./host-link";

export type ReaderLink = ConnectedLink & ConversationLink & Pick<HostLink, "capabilities" | "roles" | "subscribeHost" | "management">;

/** Only the active, opted-in account can supply a relay route. */
export function relayHostLinkFactory(
  service: { transportFactory(targetDeviceId: string): ClientTransportFactory } | null,
): HostLinkFactory<ReaderLink> {
  return ({ deviceId, hostId, online }) => {
    if (!service || !online || !hostId?.trim()) return null;
    const link = createHostLink({
      deviceId,
      hostId,
      client: { name: "pi-harbor-mobile", version },
      transport: () => service.transportFactory(deviceId)(),
    });
    // The only mutations exposed to a conversation belong to the current handshake.
    return {
      get controls() { return link.controls; },
      deviceId,
      hostId,
      get state() { return link.state; },
      get policy() { return link.policy; },
      get capabilities() { return link.capabilities; },
      get roles() { return link.roles; },
      get management() { return link.management; },
      connect: link.connect,
      close: link.close,
      listProjects: link.listProjects,
      listSessions: link.listSessions,
      attach: link.attach,
      subscribe: link.subscribe,
      subscribeHost: link.subscribeHost,
      onEvent: link.onEvent,
      onStateChange: link.onStateChange,
    };
  };
}
