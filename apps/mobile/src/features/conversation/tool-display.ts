/*
 * Tool names -> display verbs, icons and a one-line summary (android app design
 * §5.4, mirroring Desktop's `lib/tool-display.ts`):
 *
 *   Ran  pnpm test
 *   Read src/main.ts
 *   Edited src/main.ts  +12 −4
 *
 * The reducer keeps both the raw summary and the bounded JSON arguments, so the
 * row header and the expanded detail never re-parse the full tool call.
 */

export type ToolAction =
  | "read"
  | "list"
  | "search"
  | "write"
  | "edit"
  | "run"
  | "fetch"
  | "fork"
  | "delegate"
  | "todo"
  | "use";

const SUMMARY_KEYS: Record<ToolAction, readonly string[]> = {
  read: ["path", "file_path", "filePath"],
  list: ["path", "pattern", "glob"],
  search: ["query", "pattern", "path"],
  write: ["path", "file_path", "filePath"],
  edit: ["path", "file_path", "filePath"],
  run: ["command", "cmd"],
  fetch: ["url", "query"],
  fork: ["prompt", "task", "description", "name"],
  delegate: ["description", "agent"],
  todo: [],
  use: ["command", "cmd", "path", "file_path", "filePath", "url", "query", "pattern", "prompt"],
};

/** i18n keys that already exist in the shared Desktop catalog. */
export const TOOL_LABEL_KEYS: Record<ToolAction, string> = {
  read: "chat.toolRead",
  list: "chat.toolListed",
  search: "chat.toolSearched",
  write: "chat.toolWrote",
  edit: "chat.toolEdited",
  run: "chat.toolRan",
  fetch: "chat.toolFetched",
  fork: "chat.toolUsed",
  delegate: "chat.toolDelegated",
  todo: "chat.todo.updated",
  use: "chat.toolUsed",
};

export const TOOL_RUNNING_KEYS: Record<ToolAction, string> = {
  read: "chat.toolReading",
  list: "chat.toolListing",
  search: "chat.toolSearching",
  write: "chat.toolWriting",
  edit: "chat.toolEditing",
  run: "chat.toolRunning",
  fetch: "chat.toolFetching",
  fork: "chat.toolUsing",
  delegate: "chat.toolDelegating",
  todo: "chat.todo.updating",
  use: "chat.toolUsing",
};

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function bareToolName(toolName: string): string {
  return toolName.split(".").pop()!.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

export function toolActionOf(toolName: string): ToolAction {
  const last = bareToolName(toolName);
  if (last === "task" || last === "subagent") return "delegate";
  if (last === "todowrite") return "todo";
  return "use";
}

/** The tool that starts a subagent; TaskWait/List/Stop drive an existing one. */
export function isDelegationStartTool(toolName: string): boolean {
  return toolActionOf(toolName) === "delegate";
}

export type DelegationLifecycleKind = "wait" | "list" | "stop";

export function delegationLifecycleKind(toolName: string): DelegationLifecycleKind | null {
  switch (bareToolName(toolName)) {
    case "taskwait": return "wait";
    case "tasklist": return "list";
    case "taskstop": return "stop";
    default: return null;
  }
}

/** The normalized action used for the row label and icon. */
export function actionOf(toolName: string): ToolAction {
  const normalized = toolName.toLowerCase().replace(/[^a-z0-9]+/g, "");
  const matches = (aliases: readonly string[]) =>
    aliases.some((alias) => normalized === alias || normalized.endsWith(alias));
  if (toolActionOf(toolName) === "delegate") return "delegate";
  if (bareToolName(toolName) === "todowrite") return "todo";
  if (matches(["websearch", "searchquery", "fetch", "http", "browser"])) return "fetch";
  if (matches(["read", "readfile", "fileread", "readimage", "viewimage"])) return "read";
  if (matches(["glob", "list", "listfiles", "findfiles"])) return "list";
  if (matches(["grep", "rg", "search", "searchfiles"])) return "search";
  if (matches(["write", "writefile", "createfile"])) return "write";
  if (matches(["edit", "editfile", "applypatch", "patch", "multiedit"])) return "edit";
  if (matches(["fork", "forkagent", "forktask", "forksession"])) return "fork";
  if (matches(["bash", "shell", "exec", "execcommand", "runcommand", "terminal"])) return "run";
  return "use";
}

function summaryText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) return value.join(", ");
  return "";
}

function compact(value: string, limit = 120): string {
  const singleLine = value.replace(/\s+/g, " ").trim();
  return singleLine.length > limit ? `${singleLine.slice(0, limit - 1).trimEnd()}…` : singleLine;
}

export function filePathOf(args: unknown): string | null {
  const value = record(args);
  if (!value) return null;
  for (const key of ["path", "file_path", "filePath", "file", "target_file"]) {
    const candidate = summaryText(value[key]).trim();
    if (candidate) return candidate.slice(0, 512);
  }
  return null;
}

/** The one-line argument summary shown beside the verb; never multi-line. */
export function toolSummaryOf(toolName: string, args: unknown): string {
  if (args === undefined || args === null) return "";
  const value = record(args);
  if (value) {
    for (const key of SUMMARY_KEYS[actionOf(toolName)]) {
      const candidate = summaryText(value[key]);
      if (candidate.trim()) return compact(candidate);
    }
  }
  if (typeof args === "string") return compact(args);
  try {
    return compact(JSON.stringify(args ?? null));
  } catch {
    return "";
  }
}

/** Bounded pretty arguments for the expanded tool details. */
export function toolArgumentsText(args: unknown, limit = 4096): string {
  if (args === undefined || args === null) return "";
  let text: string;
  if (typeof args === "string") text = args;
  else {
    try {
      text = JSON.stringify(args ?? null, null, 2);
    } catch {
      text = String(args ?? "");
    }
  }
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}
