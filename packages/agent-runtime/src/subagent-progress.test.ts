import { describe, expect, it } from "vitest";
import {
  MAX_SUBAGENT_PROGRESS_CHARS,
  SubagentProgress,
} from "./subagent-progress.js";

function finished(
  progress: SubagentProgress,
  id: string,
  name: string,
  args: unknown,
  outcome: { isError?: boolean; exitCode?: number } = {},
): void {
  progress.toolStarted(id, name, args);
  progress.toolEnded(
    id,
    outcome.exitCode === undefined ? {} : { details: { exitCode: outcome.exitCode } },
    outcome.isError === true,
  );
}

describe("subagent progress record (ADR 0352)", () => {
  it("has nothing to report before any tool call or message", () => {
    expect(
      new SubagentProgress().format({ status: "failed", includeLastMessage: true }),
    ).toBeUndefined();
  });

  it("lists each completed write once, in first-seen order, and skips failed writes", () => {
    const progress = new SubagentProgress();
    finished(progress, "1", "Edit", { path: "src/a.ts" });
    finished(progress, "2", "Write", { file_path: "src/b.ts" });
    finished(progress, "3", "Edit", { path: "src/a.ts" });
    finished(progress, "4", "Edit", { path: "src/c.ts" }, { isError: true });
    const text = progress.format({ status: "failed", includeLastMessage: false });
    expect(text).toContain("- Tool calls: 4 (3 completed, 1 returned an error).");
    expect(text).toContain("- Files edited or written: src/a.ts, src/b.ts.");
    expect(text).not.toContain("src/c.ts");
  });

  it("records each command with its outcome and marks a call that never ended", () => {
    const progress = new SubagentProgress();
    finished(progress, "1", "Bash", { command: "pnpm   install\n--offline" });
    finished(progress, "2", "Bash", { command: "pnpm test" }, { isError: true, exitCode: 1 });
    finished(progress, "3", "Bash", { command: "git diff" }, { isError: true });
    progress.toolStarted("4", "Bash", { command: "pnpm build" });
    const text = progress.format({ status: "failed", includeLastMessage: false }) ?? "";
    expect(text).toContain("  [ok] pnpm install --offline");
    expect(text).toContain("  [exit 1] pnpm test");
    expect(text).toContain("  [error] git diff");
    expect(text).toContain("  [unfinished] pnpm build");
    expect(text).toContain("1 did not finish");
  });

  it("keeps only the most recent commands", () => {
    const progress = new SubagentProgress();
    for (let index = 1; index <= 10; index += 1) {
      finished(progress, String(index), "Bash", { command: `step ${index}` });
    }
    const text = progress.format({ status: "failed", includeLastMessage: false }) ?? "";
    expect(text).toContain("- Commands run (last 8 of 10):");
    expect(text).not.toContain("[ok] step 2");
    expect(text).toContain("[ok] step 3");
    expect(text).toContain("[ok] step 10");
  });

  it("tallies other tools and quotes the last message only when asked", () => {
    const progress = new SubagentProgress();
    finished(progress, "1", "Read", { path: "a.ts" });
    finished(progress, "2", "Read", { path: "b.ts" });
    finished(progress, "3", "Grep", { pattern: "x" });
    progress.assistantText("Found the bug in a.ts.\nFixing it next.");
    progress.assistantText("   ");
    const quoted = progress.format({ status: "failed", includeLastMessage: true }) ?? "";
    expect(quoted).toContain("- Other tools: Read x2, Grep.");
    expect(quoted).toContain(
      "- Last message written by the subagent model (not checked by the runtime, may be cut off):\n  > Found the bug in a.ts.\n  > Fixing it next.",
    );
    expect(
      progress.format({ status: "failed", includeLastMessage: false }),
    ).not.toContain("Last message written by");
  });

  it("tells a failed run's caller how to continue and adds no instruction to a stopped run", () => {
    const progress = new SubagentProgress();
    finished(progress, "1", "Write", { path: "notes.md" });
    const failed =
      progress.format({ status: "failed", includeLastMessage: false, resumeId: "del-1" }) ?? "";
    expect(failed.startsWith("Progress the runtime recorded before the failure:")).toBe(true);
    expect(failed).toContain(
      "Continue the remaining work from this point instead of repeating the steps above.",
    );
    expect(failed).toContain('call Task(resume: "del-1")');
    const stopped =
      progress.format({ status: "aborted", includeLastMessage: false, resumeId: "del-1" }) ?? "";
    expect(stopped.startsWith("Progress the runtime recorded before the run stopped:")).toBe(true);
    expect(stopped).not.toContain("Continue the remaining work");
    expect(stopped).not.toContain("Task(resume");
  });

  it("stays within its cap and keeps the continuation lines", () => {
    const progress = new SubagentProgress();
    for (let index = 0; index < 40; index += 1) {
      finished(progress, `w${index}`, "Write", { path: `${"deep/".repeat(30)}file-${index}.ts` });
      finished(progress, `b${index}`, "Bash", { command: `run ${"x".repeat(300)} ${index}` });
    }
    progress.assistantText("y".repeat(5_000));
    const text =
      progress.format({ status: "failed", includeLastMessage: true, resumeId: "del-2" }) ?? "";
    expect(text.length).toBeLessThanOrEqual(MAX_SUBAGENT_PROGRESS_CHARS);
    expect(text).toContain("and 25 more");
    expect(text).toContain('Task(resume: "del-2")');
  });

  it("reads the path from any argument name a model uses for it", () => {
    const progress = new SubagentProgress();
    finished(progress, "1", "Write", { filePath: "src/camel.ts" });
    finished(progress, "2", "Edit", { filename: "src/name.ts" });
    finished(progress, "3", "Write", { file: "src/bare.ts" });
    const text = progress.format({ status: "failed", includeLastMessage: false }) ?? "";
    expect(text).toContain("- Files edited or written: src/camel.ts, src/name.ts, src/bare.ts.");
  });

  it("masks credentials in recorded commands and paths", () => {
    const progress = new SubagentProgress();
    const commands = [
      "curl -u admin:hunter2 https://api.example.com/v1",
      "GITHUB_TOKEN=ghp_abc123 gh pr list",
      "psql postgres://app:s3cret@db.internal/app",
      "deploy --password p4ss --token=t0k",
      'curl -H "Authorization: Bearer sk-live-xyz" https://api.example.com',
    ];
    commands.forEach((command, index) => finished(progress, `c${index}`, "Bash", { command }));
    finished(progress, "w", "Write", { path: "logs/api_key=SECRET123/out.txt" });
    const text = progress.format({ status: "failed", includeLastMessage: false }) ?? "";
    for (const secret of ["hunter2", "ghp_abc123", "s3cret", "p4ss", "t0k", "sk-live-xyz", "SECRET123"]) {
      expect(text).not.toContain(secret);
    }
    expect(text).toContain("[REDACTED]");
    expect(text).toContain("gh pr list");
    expect(text).toContain("db.internal/app");
  });
});
