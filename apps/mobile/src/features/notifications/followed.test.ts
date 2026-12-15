import { describe, expect, it } from "vitest";

import { followedKey, followedList, isFollowed, withFollowed } from "./followed";

/*
 * The per-session “关注” bell (§6.1): what is stored, what a damaged or
 * pre-bell document reads as, and that toggling never duplicates a session.
 */

describe("the followed-session list", () => {
  it("keys a session by its Host and its session id", () => {
    expect(followedKey("host-1", "s1")).toBe("host-1:s1");
    expect(isFollowed(["host-1:s1"], "host-1", "s1")).toBe(true);
    // The same session id on another Host is another session.
    expect(isFollowed(["host-1:s1"], "host-2", "s1")).toBe(false);
    expect(isFollowed([], "host-1", "s1")).toBe(false);
  });

  it("reads a missing, damaged or foreign field as following nothing", () => {
    expect(followedList(undefined)).toEqual([]);
    expect(followedList(null)).toEqual([]);
    expect(followedList("host-1:s1")).toEqual([]);
    expect(followedList({ 0: "host-1:s1" })).toEqual([]);
    expect(followedList([null, 7, "", { key: "host-1:s1" }])).toEqual([]);
  });

  it("keeps the usable entries and collapses duplicates", () => {
    expect(followedList(["host-1:s1", "host-1:s1", "host-2:s2"])).toEqual(["host-1:s1", "host-2:s2"]);
  });

  it("adds a session once and removes it again", () => {
    const once = withFollowed([], "host-1", "s1", true);
    expect(once).toEqual(["host-1:s1"]);
    expect(withFollowed(once, "host-1", "s1", true)).toEqual(["host-1:s1"]);
    expect(withFollowed(once, "host-1", "s2", true)).toEqual(["host-1:s1", "host-1:s2"]);
    expect(withFollowed(["host-1:s1", "host-1:s2"], "host-1", "s1", false)).toEqual(["host-1:s2"]);
    // Removing a session that was never followed leaves the list alone.
    expect(withFollowed(["host-1:s2"], "host-1", "s1", false)).toEqual(["host-1:s2"]);
  });

  it("repairs a damaged list while toggling", () => {
    const repaired = withFollowed(["host-1:s1", "host-1:s1"], "host-1", "s1", false);
    expect(repaired).toEqual([]);
  });
});
