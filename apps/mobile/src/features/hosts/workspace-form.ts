import type { RacpProjectWorkspaceBranches } from "@pi-harbor/shared";

/*
 * Pure form/error logic for A-05's project-workspace creation on the phone.
 * The Host owns git and path validation; these helpers only keep the mobile
 * form readable and map Host error codes to existing catalog copy.
 */

const ERROR_KEYS: Record<string, string> = {
  WORKSPACE_NAME_INVALID: "projectWorkspace.errors.nameInvalid",
  WORKSPACE_NAME_EXISTS: "projectWorkspace.errors.nameExists",
  WORKSPACE_PATH_EXISTS: "projectWorkspace.errors.pathExists",
  WORKSPACE_BRANCH_INVALID: "projectWorkspace.errors.branchInvalid",
  WORKSPACE_BRANCH_IN_USE: "projectWorkspace.errors.branchInUse",
  WORKSPACE_BRANCH_EXISTS: "projectWorkspace.errors.branchExists",
  WORKSPACE_SOURCE_NOT_FOUND: "projectWorkspace.errors.sourceNotFound",
  WORKSPACE_NO_REMOTE: "projectWorkspace.errors.noRemote",
  WORKSPACE_FETCH_FAILED: "projectWorkspace.errors.fetchFailed",
  WORKSPACE_NOT_FOUND: "projectWorkspace.errors.notFound",
  WORKSPACE_NOT_READY: "projectWorkspace.errors.notReady",
  WORKSPACE_MISSING: "projectWorkspace.errors.missing",
  WORKSPACE_HAS_RUNNING_SESSIONS: "projectWorkspace.errors.hasRunningSessions",
  WORKSPACE_ISOLATED_CONFLICT: "projectWorkspace.errors.isolatedConflict",
  WORKSPACE_REMOTE_UNSUPPORTED: "projectWorkspace.errors.remoteUnsupported",
  WORKSPACE_REPAIR_FAILED: "projectWorkspace.errors.repairFailed",
};

const PROBE_KEYS: Record<string, string> = {
  WORKTREE_NOT_GIT: "projectWorkspace.probe.notGit",
  WORKTREE_NO_COMMITS: "projectWorkspace.probe.noCommits",
  WORKTREE_DETACHED_HEAD: "projectWorkspace.probe.detachedHead",
  WORKTREE_GIT_MISSING: "projectWorkspace.probe.gitMissing",
  WORKTREE_GIT_TOO_OLD: "projectWorkspace.probe.gitTooOld",
  WORKTREE_REMOTE_UNSUPPORTED: "projectWorkspace.probe.remoteUnsupported",
  WORKSPACE_NO_REMOTE: "projectWorkspace.probe.noRemote",
  WORKSPACE_REMOTE_UNSUPPORTED: "projectWorkspace.probe.remoteUnsupported",
};

/** Host error code nested by RACP (`details.code`), or a plain error code. */
export function workspaceErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const value = error as { code?: unknown; errorCode?: unknown; details?: unknown };
  const details = value.details && typeof value.details === "object"
    ? value.details as { code?: unknown }
    : null;
  if (typeof details?.code === "string" && details.code) return details.code;
  if (typeof value.errorCode === "string" && value.errorCode) return value.errorCode;
  if (typeof value.code === "string" && value.code.startsWith("WORKSPACE_")) return value.code;
  return undefined;
}

export function workspaceErrorKey(error: unknown): string {
  const code = workspaceErrorCode(error);
  return (code ? ERROR_KEYS[code] : undefined) ?? "projectWorkspace.errors.generic";
}

export function probeErrorKey(code: string): string {
  return PROBE_KEYS[code] ?? "projectWorkspace.probe.unavailable";
}

/** Preselect the remembered/default branch, keeping a valid current choice. */
export function pickWorkspaceBranch(
  current: string,
  list: Pick<RacpProjectWorkspaceBranches, "branches" | "defaultBranch" | "lastUsedBranch">,
): string {
  if (current && list.branches.includes(current)) return current;
  const preferred = list.lastUsedBranch ?? list.defaultBranch;
  if (preferred && list.branches.includes(preferred)) return preferred;
  return list.branches[0] ?? "";
}

const WINDOWS_RESERVED_NAMES = new Set([
  "con", "prn", "aux", "nul",
  "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
  "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
]);

export type WorkspaceNameProblem =
  | "required" | "tooLong" | "separator" | "relative" | "control"
  | "leadingDot" | "whitespace" | "trailingDot" | "forbidden" | "reserved";

export function workspaceNameProblem(value: string): WorkspaceNameProblem | null {
  const name = value.normalize("NFC");
  if (!name || !name.trim()) return "required";
  if ([...name].length > 64) return "tooLong";
  if (name.includes("/") || name.includes("\\")) return "separator";
  if (name.includes("..")) return "relative";
  if (/[\u0000-\u001f\u007f-\u009f]/.test(name)) return "control";
  if (name.startsWith(".")) return "leadingDot";
  if (name !== name.trim()) return "whitespace";
  if (name.endsWith(".")) return "trailingDot";
  if (/[:*?"<>|]/.test(name)) return "forbidden";
  if (WINDOWS_RESERVED_NAMES.has(name.split(".")[0]?.toLowerCase() ?? "")) return "reserved";
  return null;
}

export type WorkspaceBranchProblem = "required" | "invalid";

export function workspaceBranchProblem(value: string): WorkspaceBranchProblem | null {
  const branch = value.normalize("NFC");
  if (!branch.trim()) return "required";
  if (branch.startsWith("-") || branch === "HEAD") return "invalid";
  if (branch.startsWith("/") || branch.endsWith("/") || branch.includes("//")) return "invalid";
  if (branch.endsWith(".") || branch.endsWith(".lock")) return "invalid";
  if (branch.includes("..") || branch.includes("@{") || branch === "@") return "invalid";
  if (/[\u0000-\u001f\u007f ~^:?*[\\]/.test(branch)) return "invalid";
  for (const part of branch.split("/")) {
    if (!part || part.startsWith(".") || part.endsWith(".lock")) return "invalid";
  }
  return null;
}
