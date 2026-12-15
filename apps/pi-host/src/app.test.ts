import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentHost } from "@pi-harbor/agent-host";
import { AgentSidecar, HostProcess } from "@pi-harbor/host-runtime";
import { bindRacpWebSocket } from "@pi-harbor/racp";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startPiHost } from "./app.js";
import { resolveConfig } from "./config.js";

const queueList = vi.fn<(params: unknown) => Promise<unknown>>();

// Replace process and socket boundaries, keeping the real Agent Host, event
// wiring, queue restore and shutdown logic.
vi.mock("@pi-harbor/host-runtime", async (importOriginal) => {
  const runtime = await importOriginal<typeof import("@pi-harbor/host-runtime")>();
  class ProcessStub {
    onExit() { return () => {}; }
    onNotification() { return () => {}; }
  }
  return {
    ...runtime,
    HostProcess: class extends ProcessStub {
      async handshake() {}
      async call(method: string, params?: unknown) {
        if (method === "session.recoverInflightMessages") return { ok: true, count: 0 };
        if (method === "session.queueList") return queueList(params);
        if (method === "plans.queuedExecutions") return { executions: [] };
        throw new Error(`Unexpected host RPC: ${method}`);
      }
      async dispose() {}
    },
    AgentSidecar: class extends ProcessStub {
      async call(method: string) {
        if (method === "sidecar.configure") return { ok: true, mode: "host-proxy" };
        throw new Error(`Unexpected sidecar RPC: ${method}`);
      }
      setProjectInstructionResolver() {}
      setLocalTool() {}
      setTrustedExtensionBridge() {}
      setHost() {}
      async dispose() {}
    },
  };
});
vi.mock("@pi-harbor/racp", async (importOriginal) => ({
  ...await importOriginal<typeof import("@pi-harbor/racp")>(),
  bindRacpWebSocket: vi.fn(async () => ({ address: { host: "127.0.0.1", port: 1 }, close: async () => {} })),
}));
vi.mock("./admin-socket.js", () => ({
  prepareAdminDirectory: async () => {},
  startAdminSocket: async () => ({ close: async () => {} }),
}));

let dataDir: string;
const disposed: string[] = [];
beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "pi-host-stop-"));
  disposed.length = 0;
  queueList.mockReset().mockResolvedValue({ entries: [] });
  vi.mocked(bindRacpWebSocket).mockClear();
  const dispose = AgentHost.prototype.dispose;
  vi.spyOn(AgentHost.prototype, "dispose").mockImplementation(function (this: AgentHost) {
    disposed.push("agentHost");
    dispose.call(this);
  });
  vi.spyOn(AgentSidecar.prototype, "dispose").mockImplementation(async () => { disposed.push("sidecar"); });
  vi.spyOn(HostProcess.prototype, "dispose").mockImplementation(async () => { disposed.push("host"); });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dataDir, { recursive: true, force: true });
});

function start() {
  return startPiHost(resolveConfig({ "data-dir": dataDir, "host-core": "stub", sidecar: "stub" }, {}));
}

it("stops Agent Host retries once before either backend closes", async () => {
  const app = await start();
  expect(queueList).toHaveBeenCalledWith({});
  expect(disposed).toEqual([]);
  await Promise.all([app.stop(), app.stop()]);
  expect(disposed).toEqual(["agentHost", "sidecar", "host"]);
});

it("releases the Agent Host before a failed initial host handshake is torn down", async () => {
  vi.spyOn(HostProcess.prototype, "handshake").mockRejectedValueOnce(new Error("handshake failed"));
  await expect(start()).rejects.toThrow("handshake failed");
  expect(disposed).toEqual(["agentHost", "host"]);
});

it("rejects an incomplete queue snapshot before binding the socket", async () => {
  queueList.mockResolvedValueOnce({});
  await expect(start()).rejects.toMatchObject({
    code: "AGENT_UNAVAILABLE",
    message: "invalid host queue response",
    retriable: true,
  });
  expect(bindRacpWebSocket).not.toHaveBeenCalled();
  expect(disposed).toEqual(["agentHost", "sidecar", "host"]);
});

it.each(["queue restore", "socket bind"])("stops retries when %s fails", async (stage) => {
  const failure = new Error(stage);
  if (stage === "queue restore") queueList.mockRejectedValueOnce(failure);
  else vi.mocked(bindRacpWebSocket).mockRejectedValueOnce(failure);
  await expect(start()).rejects.toBe(failure);
  expect(disposed).toEqual(["agentHost", "sidecar", "host"]);
});
