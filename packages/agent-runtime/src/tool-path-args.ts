/**
 * Argument names models reach for instead of `path`, mapped to it (D273).
 * Every strong model has `file_path` burned in from pretraining and sends it
 * regardless of what the schema says, so the schema accepts both spellings and
 * `normalizeToolParams` (runtime.ts) folds the alias away before the host sees
 * the call. Weaker models — issue #454 pinned longcat 2.0 — reach for
 * `filepath` / `filename` / `filePath` / `file` instead; folding those the same
 * way rescues the turn before the model gives up on the tool and silently falls
 * back to Bash.
 */
export const PATH_ARG_ALIASES = {
  file_path: "path",
  filepath: "path",
  filePath: "path",
  filename: "path",
  fileName: "path",
  file: "path",
} as const;

const PATH_ARG_NAMES: readonly string[] = ["path", ...Object.keys(PATH_ARG_ALIASES)];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * The path a file tool call names, read from the arguments the model sent.
 * Tool lifecycle events carry those before `normalizeToolParams` runs, so any
 * alias may still be present.
 */
export function toolPathArg(args: unknown): string | undefined {
  if (!isRecord(args)) return undefined;
  for (const name of PATH_ARG_NAMES) {
    const value = args[name];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}
