import { describe, expect, it } from "vitest";

import {
  pickWorkspaceBranch,
  probeErrorKey,
  workspaceBranchProblem,
  workspaceErrorCode,
  workspaceErrorKey,
  workspaceNameProblem,
} from "./workspace-form";

describe("workspace form", () => {
  it("reads the Host's workspace error code from RACP details or a plain error", () => {
    expect(workspaceErrorCode({ details: { code: "WORKSPACE_NAME_EXISTS" } })).toBe("WORKSPACE_NAME_EXISTS");
    expect(workspaceErrorCode({ errorCode: "WORKTREE_NOT_GIT" })).toBe("WORKTREE_NOT_GIT");
    expect(workspaceErrorCode({ code: "WORKSPACE_BRANCH_INVALID" })).toBe("WORKSPACE_BRANCH_INVALID");
    expect(workspaceErrorCode({ code: "NOT_FOUND" })).toBeUndefined();
    expect(workspaceErrorCode(new Error("network"))).toBeUndefined();
  });

  it("maps Host codes to existing localized copy", () => {
    expect(workspaceErrorKey({ details: { code: "WORKSPACE_BRANCH_IN_USE" } }))
      .toBe("projectWorkspace.errors.branchInUse");
    expect(workspaceErrorKey({ details: { code: "WORKSPACE_NOT_FOUND" } }))
      .toBe("projectWorkspace.errors.notFound");
    expect(workspaceErrorKey(new Error("unknown"))).toBe("projectWorkspace.errors.generic");
    expect(probeErrorKey("WORKTREE_NOT_GIT")).toBe("projectWorkspace.probe.notGit");
    expect(probeErrorKey("UNKNOWN")).toBe("projectWorkspace.probe.unavailable");
  });

  it("keeps a valid choice, otherwise prefers last-used then default then first", () => {
    const list = {
      branches: ["main", "release", "feature/x"],
      defaultBranch: "main",
      lastUsedBranch: "release",
    };
    expect(pickWorkspaceBranch("feature/x", list)).toBe("feature/x");
    expect(pickWorkspaceBranch("", list)).toBe("release");
    expect(pickWorkspaceBranch("stale", { ...list, lastUsedBranch: null })).toBe("main");
    expect(pickWorkspaceBranch("stale", { ...list, lastUsedBranch: null, defaultBranch: null })).toBe("main");
    expect(pickWorkspaceBranch("", { branches: [], defaultBranch: null, lastUsedBranch: null })).toBe("");
  });

  it("rejects names the Host cannot turn into a safe folder", () => {
    expect(workspaceNameProblem("my-feature")).toBeNull();
    expect(workspaceNameProblem("")).toBe("required");
    expect(workspaceNameProblem("   ")).toBe("required");
    expect(workspaceNameProblem("a".repeat(65))).toBe("tooLong");
    expect(workspaceNameProblem("a/b")).toBe("separator");
    expect(workspaceNameProblem("a\\b")).toBe("separator");
    expect(workspaceNameProblem("a..b")).toBe("relative");
    expect(workspaceNameProblem(".hidden")).toBe("leadingDot");
    expect(workspaceNameProblem(" trailing")).toBe("whitespace");
    expect(workspaceNameProblem("trailing.")).toBe("trailingDot");
    expect(workspaceNameProblem("bad:name")).toBe("forbidden");
    expect(workspaceNameProblem("CON")).toBe("reserved");
    expect(workspaceNameProblem("a\u0007b")).toBe("control");
  });

  it("rejects branch names Git refuses", () => {
    expect(workspaceBranchProblem("feature/new-thing")).toBeNull();
    expect(workspaceBranchProblem("")).toBe("required");
    expect(workspaceBranchProblem("-bad")).toBe("invalid");
    expect(workspaceBranchProblem("HEAD")).toBe("invalid");
    expect(workspaceBranchProblem("has space")).toBe("invalid");
    expect(workspaceBranchProblem("a..b")).toBe("invalid");
    expect(workspaceBranchProblem("a.lock")).toBe("invalid");
    expect(workspaceBranchProblem("/leading")).toBe("invalid");
    expect(workspaceBranchProblem("trailing/")).toBe("invalid");
    expect(workspaceBranchProblem("a//b")).toBe("invalid");
  });
});
