/**
 * Builtin `Computer` tool (ADR 0352 §7).
 *
 * Transport only: it validates the action batch, refuses to run against the
 * deterministic fixture desk unless this build explicitly allows that, forwards
 * everything to the native controller, and shapes the observation for the model.
 * Every policy decision — action classes, sensitive apps, confirmation classes —
 * lives in the Rust controller, so there is exactly one implementation of it.
 */

import type { LocalToolHandler } from "../agent-sidecar";
import type { ComputerController, ControllerInfo } from "./controller";
import type { AgentAuditSink } from "../agent-audit";

/** The action vocabulary the controller accepts (design §7.2). */
export const COMPUTER_ACTIONS = [
  "screenshot",
  "move",
  "click",
  "drag",
  "scroll",
  "type",
  "keypress",
  "wait",
  "press_element",
  "set_value",
  "focus_element",
  "select_row",
  "list_windows",
  "focus_window",
  "launch_app",
] as const;

export type ComputerToolOptions = {
  /**
   * Run against the fixture backend. Only a test build sets this; a packaged
   * app must never claim a fake desktop is the user's desktop.
   */
  allowFixture?: boolean;
  /** Where each completed attempt is reported; host-core owns the storage. */
  audit?: AgentAuditSink;
};

type Image = { mimeType: string; data: string; path?: string };

function readRecord(args: unknown): Record<string, unknown> {
  return args && typeof args === "object" ? (args as Record<string, unknown>) : {};
}

function readActions(args: unknown): unknown[] | null {
  const value = readRecord(args).actions;
  return Array.isArray(value) ? value : null;
}

function invalid(message: string) {
  return {
    ok: false,
    isError: true,
    errorCode: "COMPUTER_ACTION_BLOCKED",
    content: `Computer: ${message}`,
  };
}

function failure(error: unknown) {
  const code =
    error && typeof error === "object" && "code" in error
      ? String((error as { code?: unknown }).code ?? "")
      : "";
  const hint =
    error && typeof error === "object" && "hint" in error
      ? String((error as { hint?: unknown }).hint ?? "")
      : "";
  const message = error instanceof Error ? error.message : String(error);
  return {
    ok: false,
    isError: true,
    errorCode: code || "COMPUTER_ACTION_FAILED",
    content: `Computer: ${message}${hint ? `\n${hint}` : ""}`,
  };
}

function isImage(value: unknown): value is Image {
  return (
    !!value &&
    typeof value === "object" &&
    typeof (value as Image).mimeType === "string" &&
    typeof (value as Image).data === "string"
  );
}

/**
 * `getController` is read per call: a runtime that starts before the controller
 * is wired still serves the tool once it exists.
 */
export function createComputerTool(
  getController: () => ComputerController | null,
  options: ComputerToolOptions = {},
): LocalToolHandler {
  return async ({ sessionId, args, signal }) => {
    const report = (
      outcome: "ok" | "failed" | "blocked",
      errorCode?: string,
      batchSize?: number,
    ): void => {
      options.audit?.({
        sessionId,
        surface: "computer",
        action: "perform",
        outcome,
        ...(errorCode ? { errorCode } : {}),
        ...(batchSize ? { actions: batchSize } : {}),
      });
    };
    const actions = readActions(args);
    if (!actions || actions.length === 0) {
      return invalid("`actions` requires 1–4 actions.");
    }
    if (actions.length > 4) {
      return invalid("`actions` accepts at most 4 actions per call.");
    }
    for (const action of actions) {
      const type = readRecord(action).type;
      if (typeof type !== "string" || !(COMPUTER_ACTIONS as readonly string[]).includes(type)) {
        return invalid(
          `unknown action ${typeof type === "string" ? `"${type}"` : "(missing type)"}; use ${COMPUTER_ACTIONS.join(", ")}.`,
        );
      }
    }
    if (signal.aborted) return invalid("the turn was cancelled before the action ran.");

    const controller = getController();
    if (!controller) {
      return {
        ok: false,
        isError: true,
        errorCode: "COMPUTER_DISABLED",
        content:
          "Computer: the native controller is not available in this build. Use Bash, the file tools, or the Browser tool instead.",
      };
    }

    let info: ControllerInfo;
    try {
      info = await controller.ensureReady();
    } catch (error) {
      const failed = failure(error);
      report("failed", String(failed.errorCode), actions.length);
      return failed;
    }
    if (info.platform === "fixture" && options.allowFixture !== true) {
      return {
        ok: false,
        isError: true,
        errorCode: "COMPUTER_DISABLED",
        content:
          "Computer: this build only ships the fixture controller, so it cannot drive the desktop. Use Bash, the file tools, or the Browser tool instead.",
      };
    }

    const input = readRecord(args);
    try {
      const result = (await controller.call("cu.perform", {
        ...(typeof input.surface === "string" ? { surface: input.surface } : {}),
        ...(typeof input.displayIndex === "number" ? { displayIndex: input.displayIndex } : {}),
        ...(typeof input.windowId === "string" ? { windowId: input.windowId } : {}),
        actions,
        ...(typeof input.observation === "string" ? { observation: input.observation } : {}),
      })) as { observation?: { images?: unknown } } & Record<string, unknown>;
      const images = Array.isArray(result.observation?.images)
        ? result.observation.images.filter(isImage)
        : [];
      report("ok", undefined, actions.length);
      return {
        ok: true,
        content: {
          ok: true,
          ...result,
          ...(images.length > 0 ? { images } : {}),
        },
      };
    } catch (error) {
      const failed = failure(error);
      report("failed", String(failed.errorCode), actions.length);
      return failed;
    }
  };
}
