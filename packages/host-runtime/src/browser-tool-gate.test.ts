import { afterEach, expect, it } from "vitest";
import { AgentSidecar, type SidecarHostLink } from "./agent-sidecar.js";

/**
 * The Browser tool is host-local, so it bypasses the host-core permission gate
 * unless the sidecar forwards it there first (ADR 0353 §9.2). These tests pin
 * that ordering, the denial path, and the Plan-mode carve-out against a real
 * stdio child speaking the production reverse RPC.
 */
const child = `const rl=require('node:readline').createInterface({input:process.stdin});
const pending=new Map(); rl.on('line',line=>{const m=JSON.parse(line);
if(m.method==='probe'){pending.set('r'+m.id,m.id);console.log(JSON.stringify({id:'r'+m.id,method:'host.proxy',params:m.params}));}
else if(pending.has(m.id)){console.log(JSON.stringify({...m,id:pending.get(m.id)}));pending.delete(m.id);}});`;

const sidecars: AgentSidecar[] = [];
afterEach(async () => {
  await Promise.all(sidecars.splice(0).map((sidecar) => sidecar.dispose()));
});

function harness(allowed = true) {
  const sidecar = new AgentSidecar({
    launch: { command: process.execPath, args: ["-e", child] },
    onStderr: () => {},
  });
  sidecars.push(sidecar);
  const calls: string[] = [];
  const host: SidecarHostLink = {
    async call<T>(): Promise<T> {
      calls.push("tools.execute");
      return { ok: allowed, content: allowed ? { authorized: true } : "denied in plan mode" } as T;
    },
    onNotification: () => () => {},
    onExit: () => () => {},
  };
  sidecar.setHost(host);
  const execute = (
    toolName = "Browser",
    mode = "agent",
    extra: Record<string, unknown> = {},
  ) =>
    sidecar.call<{ ok: boolean; content?: unknown; errorCode?: string }>("probe", {
      method: "tools.execute",
      params: {
        sessionId: "s",
        toolCallId: `c${calls.length}`,
        mode,
        toolName,
        args: { action: "snapshot" },
        ...extra,
      },
    });
  return { sidecar, calls, execute };
}

it("authorizes a Browser call through the host before running it", async () => {
  const { sidecar, calls, execute } = harness();
  sidecar.setLocalTool("Browser", async () => {
    calls.push("ran");
    return { ok: true, content: "tree" };
  });
  expect((await execute()).ok).toBe(true);
  expect(calls).toEqual(["tools.execute", "ran"]);
});

it("stops at the host decision when the gate denies the call", async () => {
  const { sidecar, calls, execute } = harness(false);
  sidecar.setLocalTool("Browser", async () => {
    calls.push("ran");
    return { ok: true, content: "tree" };
  });
  const result = await execute();
  expect(result.ok).toBe(false);
  expect(calls).toEqual(["tools.execute"]);
});

it("lets the host decide Plan-mode Browser calls instead of failing closed early", async () => {
  const { sidecar, calls, execute } = harness();
  sidecar.setLocalTool("Browser", async () => {
    calls.push("ran");
    return { ok: true, content: "tree" };
  });
  expect((await execute("Browser", "plan", { planSafeActions: ["snapshot"] })).ok).toBe(true);
  expect(calls).toEqual(["tools.execute", "ran"]);
});

it("still fails closed for other host-local tools in Plan mode", async () => {
  const { sidecar, calls, execute } = harness();
  sidecar.setLocalTool("Skill", async () => {
    calls.push("ran");
    return { ok: true, content: "skill" };
  });
  // The reverse-RPC guard rejects Skill before the gate is reached.
  await expect(execute("Skill", "plan")).rejects.toThrow(/unavailable in Plan mode/);
  expect(calls).toEqual([]);
});

it("gates the Computer tool through the host as well", async () => {
  const { sidecar, calls, execute } = harness();
  sidecar.setLocalTool("Computer", async () => {
    calls.push("ran");
    return { ok: true, content: { ok: true } };
  });
  expect((await execute("Computer")).ok).toBe(true);
  expect(calls).toEqual(["tools.execute", "ran"]);
});
