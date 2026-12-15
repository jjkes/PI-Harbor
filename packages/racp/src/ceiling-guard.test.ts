import { describe, expect, it } from "vitest";

import { fakeOperations, harness, OWNER_TOKEN, summary } from "./test-harness.js";

const aboveCeiling = {
  code: "FORBIDDEN",
  details: { details: { reason: "PERMISSION_MODE_ABOVE_CEILING", ceiling: "ask" } },
};

describe("persistent permission ceiling", () => {
  it("rejects an explicit create or configure above the live ceiling before writing", async () => {
    const { connect, host, sessions } = await harness();
    const { client } = await connect(OWNER_TOKEN);
    try {
      host.policy.applyCeilingToPairedDevices = true;
      await expect(client.request("session/create", { permissionMode: "auto" })).rejects.toMatchObject(aboveCeiling);
      expect(sessions.size).toBe(1);
      await expect(client.request("session/configure", {
        sessionId: "s1", mode: "goal", permissionMode: "accept-edits",
      })).rejects.toMatchObject(aboveCeiling);
      expect(sessions.get("s1")).toMatchObject({ mode: "agent", permissionMode: "ask" });
      host.policy.remoteMaxPermissionMode = "accept-edits";
      await expect(client.request("session/configure", {
        sessionId: "s1", permissionMode: "accept-edits",
      })).resolves.toMatchObject({ session: { permissionMode: "accept-edits" } });
      await expect(client.request("session/create", { permissionMode: "ask" })).resolves.toMatchObject({
        session: { permissionMode: "ask" },
      });
    } finally { await client.close(); }
  });

  it("pins the RACP default only for non-exempt creates and leaves mode-less edits alone", async () => {
    const sessions = new Map([["s1", summary("s1", "auto")]]);
    const catalog = fakeOperations(sessions).sessions;
    const { connect, host } = await harness({ operations: { sessions: {
      ...catalog,
      create: (input, principal) => catalog.create({ permissionMode: "auto", ...input }, principal),
    } } });
    const { client } = await connect(OWNER_TOKEN);
    try {
      host.policy.applyCeilingToPairedDevices = true;
      await expect(client.request("session/configure", { sessionId: "s1", mode: "plan" })).resolves.toMatchObject({
        session: { mode: "plan", permissionMode: "auto" },
      });
      await expect(client.request("session/create", {})).resolves.toMatchObject({ session: { permissionMode: "ask" } });
      host.policy.applyCeilingToPairedDevices = false;
      await expect(client.request("session/create", {})).resolves.toMatchObject({ session: { permissionMode: "auto" } });
      await expect(client.request("session/create", { permissionMode: "auto" })).resolves.toMatchObject({
        session: { permissionMode: "auto" },
      });
    } finally { await client.close(); }
  });

  it.each(["plan", "goal"] as const)("keeps a refused %s approval pending for a permitted retry", async (kind) => {
    const { connect, host } = await harness();
    host.policy.applyCeilingToPairedDevices = true;
    const { client } = await connect(OWNER_TOKEN);
    try {
      await client.request("session/attach", { sessionId: "s1" });
      host.ingest({ sessionId: "s1", ts: 1, event: {
        type: "planning_state", state: "awaiting_approval", kind, proposalId: "p1", title: "Proposal", question: "Go?",
      } });
      const approval = { approvalId: "p1", decision: "approve" };
      await expect(client.request("approval/respond", {
        ...approval, permissionMode: "auto", context: { requestId: "r1" },
      })).rejects.toMatchObject(aboveCeiling);
      await expect(client.request("approval/respond", {
        ...approval, permissionMode: "ask", context: { requestId: "r2" },
      })).resolves.toMatchObject({ status: "resolved", permissionMode: "ask", alreadyResolved: false });
    } finally { await client.close(); }
  });
});
