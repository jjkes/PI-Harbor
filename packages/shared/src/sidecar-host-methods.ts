/**
 * Host methods the agent sidecar may call through its parent's `host.proxy`.
 *
 * The sidecar runs model-directed code paths, so the embedding host forwards
 * only these methods and refuses every other one with JSON-RPC -32601 (the
 * `AgentSidecar` gate in `@pi-harbor/host-runtime`). None of them may hand the
 * sidecar a secret its session was not launched with, or change providers,
 * settings, or plugins.
 *
 * The same list types the agent runtime's host client (`RuntimeHost`,
 * `ParentHostProxy`), so a host call the gate would refuse does not compile.
 * Add a method here, not in the gate.
 */
export const SIDECAR_HOST_PROXY_METHODS = [
  "tools.execute",
  "tools.fileBatchCapabilities",
  "tools.fileBatchRegister",
  "tools.fileBatchSeal",
  "tools.fileBatchAbandon",
  "tools.fileBatchClose",
  "tools.abort",
  "tools.list",
  "session.get",
  "session.appendMessage",
  "session.appendCompaction",
  "session.replaceMessages",
  "workspace.get",
  "plans.enter",
  "plans.submit",
  "plans.pending",
  "plans.abort",
  "project.instructions.resolve",
  // Answered by the embedding host itself, never forwarded to host-core, and
  // only for a provider row bound to that same session, so it cannot reach a
  // credential the session was not launched with.
  "provider.resolveAuth",
  "provider.resolveSubagentModel",
  "app.health",
  // Subagent worktrees (ADR 0329): a `Write`/`Edit` delegate of an isolated
  // session gets its own worktree before its first turn, and the run is
  // settled back into the session's worktree when it ends. Creating one also
  // commits a checkpoint of the session's work, copies the files
  // `.worktreeinclude` selects (as for the session's own worktree), and starts
  // the project's setup command if one is set. Neither method takes a path or
  // a command from the caller.
  "worktree.delegate.create",
  "worktree.delegate.settle",
  // Trusted extensions (D387): answered by the embedding host, plus the
  // session methods the ExtensionAPI reaches (spec 16 §10.1).
  "extensions.commands.publish",
  "extensions.ui.request",
  "extensions.diagnostics.publish",
  "extensions.model.configure",
  "session.rename",
  "session.create",
  "session.fork",
  "session.queuePush",
  "session.queuePrioritize",
] as const;

/** One method the sidecar's `host.proxy` gate forwards. */
export type SidecarHostProxyMethod = (typeof SIDECAR_HOST_PROXY_METHODS)[number];
