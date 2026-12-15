import {
  NATIVE_PI_SESSION_PREFIX,
  parseRemoteSessionId,
  RELAY_HOST_PREFIX,
  REMOTE_SESSION_PREFIX,
  type SessionCapabilities,
  type SessionSummary,
} from "@pi-harbor/shared";

export function isRelaySessionId(id: string | undefined): id is string {
  return id?.startsWith(REMOTE_SESSION_PREFIX + RELAY_HOST_PREFIX) === true;
}

export function isRemoteSession(session?: Pick<SessionSummary, "id" | "source"> | null): boolean {
  return session?.source === "remote" || session?.id?.startsWith("remote:") === true;
}

/** A relay target must belong to the selected peer, not another remote or native session. */
export function relayTargetHost(id: string): string | undefined {
  if (!isRelaySessionId(id)) return;
  const target = parseRemoteSessionId(id);
  if (!target || target.hostKey === RELAY_HOST_PREFIX) return;
  const local = target.hostSessionId;
  if (local.trim() !== local || local.startsWith(REMOTE_SESSION_PREFIX) || local.startsWith(NATIVE_PI_SESSION_PREFIX)) return;
  return target.hostKey;
}

export function relayControls(session?: SessionSummary): SessionCapabilities | undefined {
  if (!session?.remoteHostKey || session.remoteHostKey !== relayTargetHost(session.id) || session.readOnlyReason) return;
  const caps = session.capabilities;
  if (caps?.canPrompt === true || caps?.canStop === true || caps?.canQueue === true || caps?.canResumeQueue === true) return caps;
}

export function isRelayMessage(content: unknown): content is string {
  return typeof content === "string" && /^[^\s/!]/u.test(content.trimStart());
}

/** Missing capabilities preserve local behavior, but never grant remote local access. */
export function sessionAllows(
  session: Pick<SessionSummary, "id" | "source" | "capabilities"> | undefined,
  capability: keyof SessionCapabilities,
): boolean {
  if (isRemoteSession(session)) {
    // Only the scoped relay composer may submit a turn or stop one by exact id.
    if (isRelaySessionId(session?.id) && capability !== "canRefresh") return false;
    return ["canPrompt", "canStop", "canRefresh", "canReadWorkspace", "canUseTerminal"].includes(capability)
      && session?.capabilities?.[capability] === true;
  }
  return session?.capabilities?.[capability] !== false;
}

/** A remote path is display data, not an Electron workspace activation target. */
export function safeSessionSummary<T extends SessionSummary>(session: T): T {
  if (!isRemoteSession(session)) return session;
  const { projectPath: _localPath, ...safe } = session;
  if (isRelaySessionId(session.id)) {
    delete safe.remoteProjectId;
    delete safe.remoteWorkspace;
    if (safe.capabilities) {
      const allowed = relayControls(session);
      safe.capabilities = {
        canRefresh: safe.capabilities.canRefresh === true,
        canPrompt: allowed?.canPrompt === true,
        canStop: allowed?.canStop === true,
        canQueue: allowed?.canQueue === true,
        canResumeQueue: allowed?.canResumeQueue === true,
        canReadWorkspace: false,
        canUseTerminal: false,
      };
    }
  }
  return { ...safe, source: "remote" } as T;
}
