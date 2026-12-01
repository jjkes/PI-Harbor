/**
 * What a delegate actually did, recorded from its own tool executions
 * (ADR 0352).
 *
 * A failed or stopped delegate's report carries this record so the caller
 * continues from real progress instead of redoing finished work. It is built
 * from runtime events only: a model that has just failed cannot be relied on
 * to summarize its own run, and the record must never claim work that did not
 * happen. The one model-written part is the delegate's last message, which is
 * quoted as-is.
 */

import { SUBAGENT_FILE_WRITING_TOOLS } from "@pi-harbor/shared";
import { redactSensitiveErrorText } from "./agent-errors.js";
import { toolPathArg } from "./tool-path-args.js";

/** Hard cap on the section, so it never crowds out the report itself. */
export const MAX_SUBAGENT_PROGRESS_CHARS = 4_000;
const MAX_LISTED_FILES = 15;
const MAX_LISTED_COMMANDS = 8;
const MAX_PATH_CHARS = 120;
const MAX_COMMAND_CHARS = 120;
const MAX_LAST_MESSAGE_CHARS = 600;
/** Text a value is cut to before masking, then clipping for display. */
const REDACTION_WINDOW_CHARS = 400;
const OMITTED_LINE = "- (more progress omitted)";

const FILE_WRITING_TOOLS: ReadonlySet<string> = new Set<string>(
  SUBAGENT_FILE_WRITING_TOOLS,
);
const COMMAND_TOOLS: ReadonlySet<string> = new Set<string>(["Bash"]);

type RecordedCall = {
  name: string;
  state: "running" | "ok" | "error";
  path?: string;
  command?: string;
  exitCode?: number;
};

export type SubagentProgressFormat = {
  status: "failed" | "aborted";
  /** Quote the last message; off when the report body shows it. */
  includeLastMessage: boolean;
  /** Delegation to name in a resume hint; omitted when the run cannot resume. */
  resumeId?: string;
};

export class SubagentProgress {
  private readonly calls: RecordedCall[] = [];
  /** Calls that started and have not ended, by tool-call id. */
  private readonly open = new Map<string, RecordedCall>();
  private lastMessage = "";

  toolStarted(toolCallId: string, toolName: string, args: unknown): void {
    const call: RecordedCall = { name: toolName, state: "running" };
    if (FILE_WRITING_TOOLS.has(toolName)) {
      const path = toolPathArg(args);
      if (path) call.path = recordedPath(path);
    } else if (COMMAND_TOOLS.has(toolName)) {
      const command = stringArg(args, "command");
      if (command) call.command = recordedCommand(command);
    }
    this.calls.push(call);
    this.open.set(toolCallId, call);
  }

  toolEnded(toolCallId: string, result: unknown, isError: boolean): void {
    const call = this.open.get(toolCallId);
    if (!call) return;
    this.open.delete(toolCallId);
    call.state = isError ? "error" : "ok";
    const exitCode = readExitCode(result);
    if (exitCode !== undefined) call.exitCode = exitCode;
  }

  /** The delegate's latest message text; blank text never replaces it. */
  assistantText(text: string): void {
    if (text.trim()) this.lastMessage = text;
  }

  /** The report section, or `undefined` when nothing was recorded. */
  format(options: SubagentProgressFormat): string | undefined {
    const lastMessage = options.includeLastMessage ? this.lastMessage.trim() : "";
    if (this.calls.length === 0 && !lastMessage) return undefined;
    const header =
      options.status === "failed"
        ? "Progress the runtime recorded before the failure:"
        : "Progress the runtime recorded before the run stopped:";
    const blocks = [
      this.countsLine(),
      this.filesLine(),
      this.commandsBlock(),
      this.otherToolsLine(),
      lastMessage ? quoteBlock(lastMessage) : undefined,
    ].filter((block): block is string => block !== undefined);
    const footer =
      options.status === "failed"
        ? [
            "Continue the remaining work from this point instead of repeating the steps above.",
            ...(options.resumeId
              ? [
                  `To have the same subagent continue, call Task(resume: "${options.resumeId}").`,
                ]
              : []),
          ]
        : [];
    return fitSection(header, blocks, footer);
  }

  private countsLine(): string | undefined {
    if (this.calls.length === 0) return undefined;
    const count = (state: RecordedCall["state"]) =>
      this.calls.filter((call) => call.state === state).length;
    const parts = [`${count("ok")} completed`];
    const failed = count("error");
    const unfinished = count("running");
    if (failed > 0) parts.push(`${failed} returned an error`);
    if (unfinished > 0) parts.push(`${unfinished} did not finish`);
    return `- Tool calls: ${this.calls.length} (${parts.join(", ")}).`;
  }

  /** Files a write or edit actually completed on, once each, first seen first. */
  private filesLine(): string | undefined {
    const files = [
      ...new Set(
        this.calls.flatMap((call) =>
          call.state === "ok" && call.path
            ? [call.path]
            : [],
        ),
      ),
    ];
    if (files.length === 0) return undefined;
    const listed = files.slice(0, MAX_LISTED_FILES).join(", ");
    const more =
      files.length > MAX_LISTED_FILES
        ? ` and ${files.length - MAX_LISTED_FILES} more`
        : "";
    return `- Files edited or written: ${listed}${more}.`;
  }

  /** The most recent commands, oldest first, each with its outcome. */
  private commandsBlock(): string | undefined {
    const commands = this.calls.filter((call) => COMMAND_TOOLS.has(call.name));
    if (commands.length === 0) return undefined;
    const shown = commands.slice(-MAX_LISTED_COMMANDS);
    const heading =
      shown.length < commands.length
        ? `- Commands run (last ${shown.length} of ${commands.length}):`
        : "- Commands run:";
    const lines = shown.map(
      (call) =>
        `  [${commandOutcome(call)}] ${call.command ?? "(command not recorded)"}`,
    );
    return [heading, ...lines].join("\n");
  }

  private otherToolsLine(): string | undefined {
    const counts = new Map<string, number>();
    for (const call of this.calls) {
      if (FILE_WRITING_TOOLS.has(call.name) || COMMAND_TOOLS.has(call.name)) {
        continue;
      }
      counts.set(call.name, (counts.get(call.name) ?? 0) + 1);
    }
    if (counts.size === 0) return undefined;
    const listed = [...counts].map(([name, total]) =>
      total > 1 ? `${name} x${total}` : name,
    );
    return `- Other tools: ${listed.join(", ")}.`;
  }
}

function commandOutcome(call: RecordedCall): string {
  if (call.state === "running") return "unfinished";
  if (call.exitCode !== undefined && call.exitCode !== 0) {
    return `exit ${call.exitCode}`;
  }
  return call.state === "error" ? "error" : "ok";
}

function quoteBlock(text: string): string {
  const clipped =
    text.length > MAX_LAST_MESSAGE_CHARS
      ? `…${text.slice(-MAX_LAST_MESSAGE_CHARS)}`
      : text;
  return [
    "- Last message written by the subagent model (not checked by the runtime, may be cut off):",
    ...clipped.split("\n").map((line) => `  > ${line}`),
  ].join("\n");
}

/** Keep the header and footer whole; drop detail blocks from the end to fit. */
function fitSection(header: string, blocks: string[], footer: string[]): string {
  const compose = (details: string[]) =>
    [header, ...details, ...footer].join("\n");
  let text = compose(blocks);
  for (
    let keep = blocks.length - 1;
    text.length > MAX_SUBAGENT_PROGRESS_CHARS && keep >= 0;
    keep -= 1
  ) {
    text = compose([...blocks.slice(0, keep), OMITTED_LINE]);
  }
  return text.length > MAX_SUBAGENT_PROGRESS_CHARS
    ? text.slice(0, MAX_SUBAGENT_PROGRESS_CHARS)
    : text;
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function clipEnd(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/** Paths keep their tail, where the file name is. */
function clipStart(value: string, max: number): string {
  return value.length > max ? `…${value.slice(-(max - 1))}` : value;
}

/** A path as the report shows it: credentials masked, the tail kept. */
function recordedPath(path: string): string {
  return clipStart(redactSecrets(path.slice(-REDACTION_WINDOW_CHARS)), MAX_PATH_CHARS);
}

/** A command as the report shows it: one line, credentials masked, clipped. */
function recordedCommand(command: string): string {
  return clipEnd(
    redactSecrets(oneLine(command.slice(0, REDACTION_WINDOW_CHARS))),
    MAX_COMMAND_CHARS,
  );
}

/**
 * Recorded tool arguments reach the coordinator's model, which may run on a
 * different provider than the member, so credentials a member passed on a
 * command line are masked before they are stored. Every pattern is bounded,
 * so a long argument cannot make it backtrack.
 */
function redactSecrets(value: string): string {
  return redactSensitiveErrorText(value)
    .replace(/(\bbearer\s+)[A-Za-z0-9._~+\/=-]+/gi, "$1[REDACTED]")
    .replace(
      /(--?(?:password|passwd|pass|token|secret|api[-_]?key|access[-_]?token|auth[-_]?token|client[-_]?secret)(?:=|\s+))(?:"[^"]*"|'[^']*'|\S+)/gi,
      "$1[REDACTED]",
    )
    .replace(
      /\b([A-Za-z0-9_]{0,40}(?:token|secret|password|passwd|api[_-]?key|access[_-]?key|private[_-]?key|credentials?)[A-Za-z0-9_]{0,40}=)(?:"[^"]*"|'[^']*'|[^\s&]+)/gi,
      "$1[REDACTED]",
    )
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s\/@]+@/gi, "$1[REDACTED]@")
    .replace(
      /((?:^|\s)(?:-u|--user)(?:=|\s+))(?:"[^"]*"|'[^']*'|[^\s:]+:\S+)/g,
      "$1[REDACTED]",
    );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function stringArg(args: unknown, key: string): string | undefined {
  if (!isRecord(args)) return undefined;
  const value = args[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Host shell results carry `details.exitCode`; other tools have none. */
function readExitCode(result: unknown): number | undefined {
  const details = isRecord(result) ? result.details : undefined;
  const code = isRecord(details) ? details.exitCode : undefined;
  return typeof code === "number" && Number.isFinite(code) ? code : undefined;
}
