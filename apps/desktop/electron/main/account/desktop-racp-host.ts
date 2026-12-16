import { RacpServer, type RacpHostOperations, type ServerConnectionTransport as RelayTransportConnection } from "@pi-harbor/racp";
import type { RelayPeer } from "@pi-harbor/relay-client/account";
import { APP_VERSION, NATIVE_PI_SESSION_PREFIX, REMOTE_SESSION_PREFIX, RacpError } from "@pi-harbor/shared";
import type { AgentHostBridge, AgentHostBridgeOptions } from "../agent-host-bridge.ts";

function unavailable(): never {
  throw new RacpError("FORBIDDEN", "operation not available to a relay viewer");
}

function viewerOperations(bridge: AgentHostBridge): RacpHostOperations {
  return {
    sessions: {
      async list() {
        const sessions = await bridge.sessions.list();
        return sessions.filter(({ id }) => !id.startsWith(NATIVE_PI_SESSION_PREFIX) && !id.startsWith(REMOTE_SESSION_PREFIX));
      },
      create: (input, principal) => bridge.relayManagement.sessions.create(input, principal),
      archive: (sessionId) => bridge.relayManagement.sessions.archive(sessionId),
      configure: unavailable,
      configureModel: (sessionId, input) => bridge.sessions.configureModel(sessionId, input),
      configurePermission: (sessionId, input) => bridge.sessions.configurePermission(sessionId, input),
      fork: unavailable,
      rename: unavailable,
      deriveTitle: unavailable,
      delete: unavailable,
      compact: unavailable,
    },
    projects: {
      list: () => bridge.relayManagement.projects.list(),
      register: unavailable,
      browse: unavailable,
    },
    projectWorkspaces: bridge.relayManagement.projectWorkspaces,
    sessionTeam: bridge.relayManagement.sessionTeam,
    workspace: { list: unavailable, read: unavailable, diff: unavailable },
    models: { list: () => bridge.listModels() },
  };
}

/** Accept only authenticated, locally authorized relay routes. The bridge owns the AgentHost. */
export function createDesktopRacpHost(
  getBridge: () => AgentHostBridge | null,
  log: AgentHostBridgeOptions["log"],
  allowDecisions: () => boolean = () => false,
) {
  let active: { bridge: AgentHostBridge; accountId: string; hostId: string; server: RacpServer } | undefined;
  let disposed = false;

  function release(): void {
    const previous = active;
    active = undefined;
    previous?.server.close();
  }

  return {
    accept(peer: RelayPeer, transport: RelayTransportConnection): void {
      if (disposed) {
        transport.close(1001, "server closing");
        return;
      }
      const { accountId, deviceId, hostId, routeId } = peer;
      const bridge = getBridge();
      if (active && (active.bridge !== bridge || active.hostId !== hostId || active.accountId !== accountId)) release();
      if (!bridge) {
        transport.close(1013, "AGENT_UNAVAILABLE");
        return;
      }
      if (!active) {
        const server = new RacpServer({
          agentHost: bridge.agentHost,
          authorizeRelayControl: (subject) => getBridge() === bridge && bridge.authorizeRelayControl(subject),
          authorizeRelayDecisions: (subject) => !disposed && active?.bridge === bridge && getBridge() === bridge &&
            allowDecisions() === true && bridge.authorizeRelayControl(subject),
          operations: viewerOperations(bridge),
          hostId,
          serverName: "pi-harbor-desktop",
          serverVersion: APP_VERSION,
          log: (level, message, data) => log(level === "error" ? "warn" : level, message, data),
        });
        active = { bridge, accountId, hostId, server };
      }
      active.server.accept({
        kind: "account-device",
        accountId,
        deviceId,
        routeId,
        principal: { subject: `relay:${accountId}:${deviceId}`, roles: ["viewer"], pairedDevice: false },
      }, transport);
    },
    dispose(): void {
      disposed = true;
      release();
    },
  };
}
