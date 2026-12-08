import { describe, expect, it } from "vitest";
import { isProgressOnlyAssistantTurn } from "./runtime";

describe("isProgressOnlyAssistantTurn", () => {
  it("detects forward-looking text without tool calls", () => {
    expect(
      isProgressOnlyAssistantTurn({
        role: "assistant",
        content: [{ type: "text", text: "Staged YAML complete. Writing Owner Note now." }],
      }),
    ).toBe(true);
    expect(
      isProgressOnlyAssistantTurn({
        role: "assistant",
        content: "Writing the remaining note.",
      }),
    ).toBe(true);
  });

  it("does not flag tool-call turns", () => {
    expect(
      isProgressOnlyAssistantTurn({
        role: "assistant",
        content: [
          { type: "text", text: "Reading file" },
          { type: "toolCall", name: "Read", id: "t1" },
        ],
      }),
    ).toBe(false);
  });

  it("does not flag ordinary final reports", () => {
    expect(
      isProgressOnlyAssistantTurn({
        role: "assistant",
        content: [{ type: "text", text: "Implemented the approved plan." }],
      }),
    ).toBe(false);
    expect(
      isProgressOnlyAssistantTurn({
        role: "assistant",
        content: [{ type: "text", text: "All acceptance criteria are met; tests passed." }],
      }),
    ).toBe(false);
  });

  it("does not flag empty or thinking-only shapes", () => {
    expect(isProgressOnlyAssistantTurn({ role: "assistant", content: [] })).toBe(false);
    expect(
      isProgressOnlyAssistantTurn({
        role: "assistant",
        content: [{ type: "text", text: "   " }],
      }),
    ).toBe(false);
    expect(isProgressOnlyAssistantTurn(undefined)).toBe(false);
  });

  it("treats a report that mentions the next step in passing as an answer", () => {
    // A real answer: the next step is something the user does, not work the
    // model announced it is doing (ADR 0356).
    expect(
      isProgressOnlyAssistantTurn({
        role: "assistant",
        content: [
          {
            type: "text",
            text: "已改好并跑通全部测试。接下来你可以直接在 app 里验证。",
          },
        ],
      }),
    ).toBe(false);
    expect(
      isProgressOnlyAssistantTurn({
        role: "assistant",
        content: [
          { type: "text", text: "Implemented it. Next you can run the suite." },
        ],
      }),
    ).toBe(false);
  });

  it("treats a closing question or completion claim as the end of the turn", () => {
    expect(
      isProgressOnlyAssistantTurn({
        role: "assistant",
        content: [
          { type: "text", text: "修复完成，472 个测试全绿。需要我把分支合并吗？" },
        ],
      }),
    ).toBe(false);
    expect(
      isProgressOnlyAssistantTurn({
        role: "assistant",
        content: [
          { type: "text", text: "已提交并合并到 main，接下来不需要其它操作。" },
        ],
      }),
    ).toBe(false);
  });

  it("continues a closing statement that announces work still to do", () => {
    expect(
      isProgressOnlyAssistantTurn({
        role: "assistant",
        content: [{ type: "text", text: "接下来我把判定改成尾句判断。" }],
      }),
    ).toBe(true);
  });

  it("ignores a bare next step or forward word with no action of its own", () => {
    // Only the agent's own announced action counts (ADR 0356); a plan-shaped
    // closing sentence that names no action of its own is still an answer.
    expect(
      isProgressOnlyAssistantTurn({
        role: "assistant",
        content: [{ type: "text", text: "The next step is to run the suite." }],
      }),
    ).toBe(false);
    expect(
      isProgressOnlyAssistantTurn({
        role: "assistant",
        content: [{ type: "text", text: "Then the remaining tests pass." }],
      }),
    ).toBe(false);
    expect(
      isProgressOnlyAssistantTurn({
        role: "assistant",
        content: [{ type: "text", text: "接下来需要你确认识别结果。" }],
      }),
    ).toBe(false);
  });

  it("continues a first-person Chinese announcement", () => {
    expect(
      isProgressOnlyAssistantTurn({
        role: "assistant",
        content: [{ type: "text", text: "我正在改判定，先跑一遍单测。" }],
      }),
    ).toBe(true);
  });
});
