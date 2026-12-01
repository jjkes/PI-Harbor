import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { AgentEventEnvelope } from "@pi-harbor/shared";
import { Type } from "typebox";
import { MAX_SUBAGENT_REPORT_CHARS, SubagentRun, type SubagentRunOptions } from "./subagent.js";
import type { RuntimeProviderConfig } from "./provider-binding.js";
import { PROVIDER_TRANSIENT_MAX_RETRIES } from "./provider-retry.js";
import {
  isSameModelRecoverable,
  sameModelRecoveryNotice,
  SUBAGENT_SAME_MODEL_RECOVERY_ATTEMPTS,
  subagentRecoveryDelayMs,
  withCoordinatorFallback,
} from "./subagent-recovery.js";

type Request = { model: string };
type Reply =
  | { kind: "text"; text: string; finish?: "stop" | "length" }
  | { kind: "tool"; name: string; args: Record<string, unknown> }
  | { kind: "status"; status: number };

/** Requests one provider-retry budget allows: the first plus its retries. */
const BUDGET = PROVIDER_TRANSIENT_MAX_RETRIES + 1;
const RETRY_NOTE = "before retrying the same model";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function done(text = "Finished after recovery."): Reply {
  return { kind: "text", text };
}

function stream(
  res: ServerResponse,
  model: string,
  reply: Extract<Reply, { kind: "text" | "tool" }>,
  call: number,
): void {
  const delta =
    reply.kind === "tool"
      ? {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: `call-${call}`,
              type: "function",
              function: { name: reply.name, arguments: JSON.stringify(reply.args) },
            },
          ],
        }
      : { role: "assistant", content: reply.text };
  const base = { id: "fixture", object: "chat.completion.chunk", created: 1, model };
  const finish = reply.kind === "tool" ? "tool_calls" : (reply.finish ?? "stop");
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
  res.write(
    `data: ${JSON.stringify({
      ...base,
      choices: [{ index: 0, delta: {}, finish_reason: finish }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    })}\n\n`,
  );
  res.end("data: [DONE]\n\n");
}

/** A provider whose nth request to a model gets `script(model, n)`. */
async function fixture(script: (model: string, nth: number) => Reply) {
  const requests: Request[] = [];
  const perModel = new Map<string, number>();
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const part of req) raw += part;
    const request = JSON.parse(raw) as Request;
    requests.push(request);
    const nth = (perModel.get(request.model) ?? 0) + 1;
    perModel.set(request.model, nth);
    const reply = script(request.model, nth);
    if (reply.kind === "status") {
      res.writeHead(reply.status, { "content-type": "application/json", "retry-after": "0" });
      res.end(JSON.stringify({ error: { message: `Fixture HTTP ${reply.status}` } }));
    } else {
      stream(res, request.model, reply, requests.length);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  );
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing fixture address");
  const provider = (modelId: string): RuntimeProviderConfig => ({
    id: modelId,
    name: modelId,
    modelId,
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    apiKey: `fixture-${modelId}`,
    authKind: "api_key_and_base_url",
    apiStyle: "openai-chat",
    supportsReasoning: false,
    supportedThinkingLevels: ["off"],
  });
  const events: AgentEventEnvelope[] = [];
  const executed: string[] = [];
  const tool = (name: string): AgentTool => ({
    name,
    label: name,
    description: `Fixture ${name}.`,
    parameters: Type.Object({
      path: Type.Optional(Type.String()),
      command: Type.Optional(Type.String()),
    }),
    execute: async () => {
      executed.push(name);
      return { content: [{ type: "text", text: `${name} done` }], details: {} };
    },
  });
  const run = (overrides: Partial<SubagentRunOptions> = {}) =>
    new SubagentRun({
      definition: {
        name: "worker",
        description: "Fixture",
        tools: ["Edit", "Bash"],
        prompt: "Finish.",
        source: "user",
      },
      sessionId: "s",
      parentToolCallId: "task",
      delegationId: "del-1",
      task: "Finish the work.",
      systemPrompt: "Finish the work.",
      provider: provider("primary"),
      thinkingLevel: "off",
      tools: [tool("Edit"), tool("Bash")],
      recoverFailures: true,
      recoveryDelayMs: () => 0,
      onEvent: (event) => events.push(event),
      ...overrides,
    }).run();
  return { run, provider, requests, events, executed };
}

function isRetryRow(event: AgentEventEnvelope): boolean {
  return (
    event.event.type === "message_end" &&
    event.event.message.content.includes(RETRY_NOTE)
  );
}

describe("same-model recovery policy (ADR 0352)", () => {
  it("retries only failures that can clear on their own", () => {
    for (const code of [
      "PROVIDER_RATE_LIMITED",
      "PROVIDER_ERROR",
      "NETWORK_ERROR",
      "TIMEOUT",
      "STREAM_FAILED",
    ]) {
      expect(isSameModelRecoverable({ code, retriable: true })).toBe(true);
    }
    expect(isSameModelRecoverable({ code: "PROVIDER_ERROR", retriable: false })).toBe(false);
    for (const code of [
      "PROVIDER_UNAUTHORIZED",
      "MODEL_NOT_CONFIGURED",
      "CONTEXT_TOO_LARGE",
      "TURN_ABORTED",
    ]) {
      expect(isSameModelRecoverable({ code, retriable: true })).toBe(false);
    }
    expect(
      isSameModelRecoverable({ code: "PROVIDER_ERROR", retriable: true, details: { providerStatus: 503 } }),
    ).toBe(true);
    for (const providerStatus of [301, 409, 410]) {
      expect(
        isSameModelRecoverable({ code: "PROVIDER_ERROR", retriable: true, details: { providerStatus } }),
      ).toBe(false);
    }
    expect(
      isSameModelRecoverable({ code: "TIMEOUT", retriable: true, details: { providerStatus: 408 } }),
    ).toBe(true);
  });

  it("pauses longer before the second attempt and holds the last pause after it", () => {
    expect(SUBAGENT_SAME_MODEL_RECOVERY_ATTEMPTS).toBe(2);
    expect(subagentRecoveryDelayMs(1)).toBe(10_000);
    expect(subagentRecoveryDelayMs(2)).toBe(30_000);
    expect(subagentRecoveryDelayMs(3)).toBe(30_000);
  });

  it("names the model, the failure, and the attempt still ahead", () => {
    expect(
      sameModelRecoveryNotice({
        model: "acme/fast",
        error: { code: "PROVIDER_ERROR", message: "Bad gateway." },
        attempt: 1,
        delayMs: 10_000,
      }),
    ).toBe(
      "Model acme/fast failed (PROVIDER_ERROR): Bad gateway. Waiting 10s before retrying the same model (attempt 1 of 2).",
    );
    const long = sameModelRecoveryNotice({
      model: "acme/fast",
      error: { code: "PROVIDER_ERROR", message: "x".repeat(5_000) },
      attempt: 2,
      delayMs: 30_000,
    });
    expect(long.length).toBeLessThan(500);
    expect(long).toContain("Waiting 30s before retrying the same model (attempt 2 of 2).");
  });

  it("ends a fallback chain on the coordinator's model exactly once", () => {
    const model = (id: string): RuntimeProviderConfig => ({
      id,
      name: id,
      modelId: `${id}-model`,
      baseUrl: "http://127.0.0.1:9/v1",
      apiKey: "fixture",
      authKind: "api_key_and_base_url",
      apiStyle: "openai-chat",
      supportsReasoning: false,
      supportedThinkingLevels: ["off"],
    });
    const member = model("member");
    const coordinator = model("lead");
    const backup = { key: "backup/backup-model", provider: model("backup") };
    expect(withCoordinatorFallback(member, [backup], coordinator)).toEqual([
      backup,
      { key: "lead/lead-model", provider: coordinator },
    ]);
    expect(withCoordinatorFallback(coordinator, [backup], coordinator)).toEqual([backup]);
    const listed = [{ key: "alias", provider: coordinator }];
    expect(withCoordinatorFallback(member, listed, coordinator)).toEqual(listed);
  });
});

describe("Team delegate recovery over real transport (ADR 0352)", () => {
  it("retries the same model once its retry budget is spent and finishes there", async () => {
    const f = await fixture((_model, nth) =>
      nth <= BUDGET ? { kind: "status", status: 503 } : done(),
    );
    const result = await f.run();
    expect(result.status).toBe("completed");
    expect(result.modelId).toBe("primary");
    expect(result.modelFailures).toBeUndefined();
    expect(f.requests.map((request) => request.model)).toEqual(
      Array(BUDGET + 1).fill("primary"),
    );
    expect(result.report).toContain(`${RETRY_NOTE} (attempt 1 of 2)`);
    expect(result.report).toContain("Finished after recovery.");
    expect(f.events.some(isRetryRow)).toBe(true);
  });

  it("moves to the next model with a fresh budget after both same-model attempts fail", async () => {
    const f = await fixture((model) =>
      model === "primary" ? { kind: "status", status: 503 } : done("Finished on the backup."),
    );
    const result = await f.run({
      fallbackModels: [{ key: "secondary/secondary", provider: f.provider("secondary") }],
    });
    expect(result.status).toBe("completed");
    expect(result.modelId).toBe("secondary");
    expect(f.requests.map((request) => request.model)).toEqual([
      ...Array(BUDGET * (SUBAGENT_SAME_MODEL_RECOVERY_ATTEMPTS + 1)).fill("primary"),
      "secondary",
    ]);
    expect(result.modelFailures).toEqual([
      expect.objectContaining({ model: "primary/primary", code: "PROVIDER_ERROR" }),
    ]);
    const notes = result.report.split("\n\n").slice(0, 3);
    expect(notes[0]).toContain(`${RETRY_NOTE} (attempt 1 of 2)`);
    expect(notes[1]).toContain(`${RETRY_NOTE} (attempt 2 of 2)`);
    expect(notes[2]).toContain("Model primary/primary failed (PROVIDER_ERROR)");
    expect(notes[2]).not.toContain(RETRY_NOTE);
  });

  it("skips same-model attempts for a failure that would repeat", async () => {
    const f = await fixture((model) =>
      model === "primary" ? { kind: "status", status: 401 } : done(),
    );
    const result = await f.run({
      fallbackModels: [{ key: "secondary/secondary", provider: f.provider("secondary") }],
    });
    expect(result.status).toBe("completed");
    expect(f.requests.map((request) => request.model)).toEqual(["primary", "secondary"]);
    expect(result.report).not.toContain(RETRY_NOTE);
  });

  it("skips same-model attempts for a provider error below 500", async () => {
    const f = await fixture((model) =>
      model === "primary" ? { kind: "status", status: 409 } : done(),
    );
    const result = await f.run({
      fallbackModels: [{ key: "secondary/secondary", provider: f.provider("secondary") }],
    });
    expect(result.status).toBe("completed");
    expect(result.modelId).toBe("secondary");
    expect(
      f.requests.filter((request) => request.model === "primary").length,
    ).toBeLessThanOrEqual(BUDGET);
    expect(result.report).not.toContain(RETRY_NOTE);
  });

  it("keeps a delegate outside Team mode on its existing behavior", async () => {
    const f = await fixture(() => ({ kind: "status", status: 503 }));
    const result = await f.run({ recoverFailures: false });
    expect(result.status).toBe("failed");
    expect(f.requests).toHaveLength(BUDGET);
    expect(result.report).not.toContain(RETRY_NOTE);
  });

  it("stops during the recovery pause without sending another request", async () => {
    const f = await fixture(() => ({ kind: "status", status: 503 }));
    const controller = new AbortController();
    const result = await f.run({
      signal: controller.signal,
      recoveryDelayMs: () => 60_000,
      onEvent: (event) => {
        if (isRetryRow(event)) controller.abort();
      },
    });
    expect(result.status).toBe("aborted");
    expect(f.requests).toHaveLength(BUDGET);
  });

  it("reports the progress a failed run made and how to continue it", async () => {
    const f = await fixture((_model, nth) =>
      nth === 1
        ? { kind: "tool", name: "Edit", args: { path: "src/feature.ts" } }
        : nth === 2
          ? { kind: "tool", name: "Bash", args: { command: "pnpm test" } }
          : { kind: "status", status: 401 },
    );
    const result = await f.run({ resumable: true });
    expect(result.status).toBe("failed");
    expect(result.error?.code).toBe("PROVIDER_UNAUTHORIZED");
    expect(f.executed).toEqual(["Edit", "Bash"]);
    expect(result.report).toContain("Progress the runtime recorded before the failure:");
    expect(result.report).toContain("- Files edited or written: src/feature.ts.");
    expect(result.report).toContain("  [ok] pnpm test");
    expect(result.report).toContain('Task(resume: "del-1")');
  });

  it("names no resume for a run the parent cannot continue", async () => {
    const f = await fixture((_model, nth) =>
      nth === 1
        ? { kind: "tool", name: "Edit", args: { path: "a.ts" } }
        : { kind: "status", status: 401 },
    );
    const result = await f.run({ resumable: false });
    expect(result.report).toContain("Progress the runtime recorded before the failure:");
    expect(result.report).not.toContain("Task(resume");
  });

  it("adds nothing to a completed report", async () => {
    const f = await fixture((_model, nth) =>
      nth === 1 ? { kind: "tool", name: "Edit", args: { path: "a.ts" } } : done("All done."),
    );
    const result = await f.run();
    expect(result.status).toBe("completed");
    expect(result.report).toBe("All done.");
  });

  it("saves a failed report to scratch before cutting it to make room for its progress", async () => {
    const scratchDir = mkdtempSync(join(tmpdir(), "subagent-recovery-"));
    cleanups.push(async () => rmSync(scratchDir, { recursive: true, force: true }));
    const body = "z".repeat(11_650);
    const f = await fixture((_model, nth) =>
      nth === 1
        ? { kind: "tool", name: "Edit", args: { path: "src/a.ts" } }
        : { kind: "text", text: body, finish: "length" },
    );
    const result = await f.run({ scratchDir });
    expect(result.status).toBe("failed");
    expect(result.error?.code).toBe("SUBAGENT_OUTPUT_TRUNCATED");
    expect(result.scratchReportPath).toBeDefined();
    const saved = readFileSync(result.scratchReportPath ?? "", "utf8");
    // Within the cap on its own, so the old threshold kept it inline and cut it.
    expect(saved.length).toBeLessThanOrEqual(MAX_SUBAGENT_REPORT_CHARS);
    expect(saved).toContain(body);
    expect(result.report).toContain("Complete subagent report (");
    expect(result.report).toContain("Progress the runtime recorded before the failure:");
    expect(result.report.length).toBeLessThanOrEqual(MAX_SUBAGENT_REPORT_CHARS);
  });
});
