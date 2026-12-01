import { afterEach, expect, it } from "vitest";
import { SIDECAR_HOST_PROXY_METHODS } from "@pi-harbor/shared";
import { AgentSidecar, type SidecarHostLink } from "./agent-sidecar.js";

/**
 * A child that relays each `probe` request as a `host.proxy` call, as the
 * agent runtime's `ParentHostProxy` does, and returns the parent's answer.
 */
const relayChild = `const rl=require('node:readline').createInterface({input:process.stdin});
const pending=new Map();rl.on('line',line=>{const m=JSON.parse(line);
if(m.method==='probe'){pending.set('r'+m.id,m.id);console.log(JSON.stringify({id:'r'+m.id,method:'host.proxy',params:m.params}));}
else if(pending.has(m.id)){console.log(JSON.stringify({...m,id:pending.get(m.id)}));pending.delete(m.id);}});`;

/**
 * The built `ParentHostProxy` the agent runtime runs in its sidecar. Like the
 * launch-resolver tests, this needs the agent-runtime build (`pnpm test` builds
 * first).
 */
const PARENT_HOST_PROXY = new URL(
  "../../agent-runtime/dist/parent-host-proxy.js",
  import.meta.url,
).href;

/**
 * A child that drives the real `ParentHostProxy`: it runs the calls a `probe`
 * names through the proxy, one after another, and answers with each outcome.
 */
const proxyChild = `const { ParentHostProxy } = await import(process.env.PI_PARENT_HOST_PROXY);
const { createInterface } = await import("node:readline");
const proxy = new ParentHostProxy();
createInterface({ input: process.stdin }).on("line", async (line) => {
  const message = JSON.parse(line);
  if (proxy.handleParentMessage(message) || message.method !== "probe") return;
  const outcomes = [];
  for (const step of message.params.steps) {
    try {
      outcomes.push({ result: await proxy.call(step.method, step.params) });
    } catch (error) {
      outcomes.push({ error: { code: error.code, errorCode: error.data?.errorCode } });
    }
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: outcomes }) + "\\n");
});`;

let sidecar: AgentSidecar | undefined;
afterEach(async () => {
  await sidecar?.dispose();
  sidecar = undefined;
});

/** A host-core refusal as `HostProcess` surfaces it to the gate. */
function hostCoreError(code: number, errorCode: string, message: string) {
  return Object.assign(new Error(message), { code, data: { errorCode }, errorCode });
}

function recordingHost(answer: (method: string, params: unknown) => unknown) {
  const calls: Array<{ method: string; params: unknown }> = [];
  const host: SidecarHostLink = {
    call: async <T>(method: string, params?: unknown) => {
      calls.push({ method, params });
      return answer(method, params) as T;
    },
    onNotification: () => () => {},
    onExit: () => () => {},
  };
  return { host, calls };
}

/**
 * Host-core's answers to a writing subagent's calls. The `workspace-session`
 * is bound to a project workspace, so it has no isolated worktree.
 */
function worktreeHostCore(method: string, params: unknown): unknown {
  const { sessionId } = (params ?? {}) as { sessionId?: string };
  if (method === "worktree.delegate.create") {
    if (sessionId === "workspace-session") {
      throw hostCoreError(1025, "WORKTREE_NOT_ISOLATED", "session has no isolated worktree");
    }
    return { worktree: { branch: "pi-desktop/s-d", status: "active" } };
  }
  if (method === "worktree.delegate.settle") {
    return { settlement: { result: "merged", commits: 1 } };
  }
  return { ok: true, content: {} };
}

function relaySidecar(): AgentSidecar {
  return new AgentSidecar({
    launch: { command: process.execPath, args: ["-e", relayChild] },
    onStderr: () => {},
  });
}

it("forwards a writing subagent's worktree methods and keeps host-core's refusal code (ADR 0329)", async () => {
  sidecar = relaySidecar();
  const { host, calls } = recordingHost(worktreeHostCore);
  sidecar.setHost(host);
  const create = { sessionId: "session", delegationId: "delegation" };
  const settle = { ...create, merge: true };
  const workspace = { sessionId: "workspace-session", delegationId: "delegation-2" };

  await expect(sidecar.call("probe", { method: "worktree.delegate.create", params: create }))
    .resolves.toEqual({ worktree: { branch: "pi-desktop/s-d", status: "active" } });
  await expect(sidecar.call("probe", { method: "worktree.delegate.settle", params: settle }))
    .resolves.toEqual({ settlement: { result: "merged", commits: 1 } });
  // The runtime runs a project-workspace session's subagent in the session's
  // own root only when this exact code comes back.
  await expect(sidecar.call("probe", { method: "worktree.delegate.create", params: workspace }))
    .rejects.toMatchObject({ code: 1025, data: { errorCode: "WORKTREE_NOT_ISOLATED" } });

  expect(calls).toEqual([
    { method: "worktree.delegate.create", params: create },
    { method: "worktree.delegate.settle", params: settle },
    { method: "worktree.delegate.create", params: workspace },
  ]);
});

it("forwards every listed method and refuses the rest before host-core", async () => {
  sidecar = relaySidecar();
  const { host, calls } = recordingHost(() => ({ ok: true }));
  sidecar.setHost(host);
  for (const method of SIDECAR_HOST_PROXY_METHODS) {
    // A method the embedding host answers itself can fail here for lack of a
    // resolver or bridge, but never with the gate's refusal.
    const refused = await sidecar
      .call("probe", { method, params: { sessionId: "session" } })
      .then(
        () => false,
        (error: { code?: number }) => error.code === -32601,
      );
    expect(refused, method).toBe(false);
  }
  const forwarded = calls.length;
  // Real host-core methods that stay off the list: the user's own merge and
  // sync of a session worktree, and the project's setup-command setting.
  for (const method of ["worktree.merge", "worktree.sync", "worktree.setupCommand.set", "settings.set"]) {
    await expect(sidecar.call("probe", { method, params: {} }))
      .rejects.toMatchObject({ code: -32601 });
  }
  expect(calls).toHaveLength(forwarded);
});

it("carries a writing subagent's worktree calls through the real ParentHostProxy (ADR 0329)", async () => {
  sidecar = new AgentSidecar({
    launch: {
      command: process.execPath,
      args: ["--input-type=module", "-e", proxyChild],
      env: { ...process.env, PI_PARENT_HOST_PROXY: PARENT_HOST_PROXY },
    },
    onStderr: () => {},
  });
  const { host, calls } = recordingHost(worktreeHostCore);
  sidecar.setHost(host);
  const create = { sessionId: "session", delegationId: "delegation" };
  const write = {
    sessionId: "session",
    toolCallId: "call-1",
    toolName: "Write",
    args: { path: "a.txt", content: "x" },
    delegationId: "delegation",
  };
  const settle = { ...create, merge: true };
  const workspace = { sessionId: "workspace-session", delegationId: "delegation-2" };

  const outcomes = await sidecar.call("probe", {
    steps: [
      { method: "worktree.delegate.create", params: create },
      { method: "tools.execute", params: write },
      { method: "worktree.delegate.settle", params: settle },
      { method: "worktree.delegate.create", params: workspace },
      { method: "worktree.merge", params: { sessionId: "session" } },
    ],
  });

  expect(outcomes).toEqual([
    { result: { worktree: { branch: "pi-desktop/s-d", status: "active" } } },
    { result: { ok: true, content: {} } },
    { result: { settlement: { result: "merged", commits: 1 } } },
    // The runtime reads this as "run the subagent in the session's own root".
    { error: { code: 1025, errorCode: "WORKTREE_NOT_ISOLATED" } },
    // A method off the list never reaches host-core.
    { error: { code: -32601 } },
  ]);
  expect(calls.map((call) => call.method)).toEqual([
    "worktree.delegate.create",
    "tools.execute",
    "worktree.delegate.settle",
    "worktree.delegate.create",
  ]);
  expect(calls[1]?.params).toEqual(write);
});
