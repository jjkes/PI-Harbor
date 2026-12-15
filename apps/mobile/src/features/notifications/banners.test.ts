import { describe, expect, it } from "vitest";

import { type ActiveNotification } from "./center";
import { bannerAction, MAX_VISIBLE_BANNERS, visibleBanners } from "./banners";

/*
 * §6.1/§6.5: which banners the app draws (foreground only, never for the
 * conversation on screen, a capped stack in the center's order) and where a tap
 * goes when there is no deep link (§8).
 */

function banner(id: string, hostId: string, sessionId: string, postedAt: number): ActiveNotification {
  return {
    id,
    category: "approval",
    channel: "reply",
    presentation: "banner",
    copy: { titleKey: "notifications.title", bodyKey: "notifications.permissionBody" },
    target: { hostId, sessionId, cardId: id },
    postedAt,
  };
}

const first = banner("approval:host-1:a1", "host-1", "s1", 1);
const second = banner("approval:host-1:a2", "host-1", "s2", 2);
const third = banner("approval:host-2:a3", "host-2", "s1", 3);

describe("visible banners", () => {
  it("shows nothing while the app is in the background", () => {
    expect(visibleBanners({ banners: [first], app: "background", viewing: null })).toEqual([]);
  });

  it("shows the center's order while the app is in the foreground", () => {
    expect(visibleBanners({ banners: [first, second], app: "foreground", viewing: null }))
      .toEqual([first, second]);
  });

  it("hides the banner of the conversation on screen and keeps the others", () => {
    expect(visibleBanners({ banners: [first, second], app: "foreground", viewing: { hostId: "host-1", sessionId: "s1" } }))
      .toEqual([second]);
    // Watching one Host's session leaves another Host's session visible.
    expect(visibleBanners({ banners: [first, third], app: "foreground", viewing: { hostId: "host-1", sessionId: "s1" } }))
      .toEqual([third]);
  });

  it("caps the stack at the newest banners, still in the center's order", () => {
    const visible = visibleBanners({ banners: [first, second, third], app: "foreground", viewing: null });
    expect(visible).toHaveLength(MAX_VISIBLE_BANNERS);
    expect(visible).toEqual([second, third]);
  });
});

describe("a tap on a banner", () => {
  const hosts = [
    { target: { deviceId: "pc", hostId: "host-1" } },
    { target: { deviceId: "mac", hostId: "host-2" } },
  ];

  it("opens the session through the Host's device id", () => {
    expect(bannerAction(second.target, hosts)).toEqual({ kind: "open", deviceId: "pc", sessionId: "s2" });
    expect(bannerAction(third.target, hosts)).toEqual({ kind: "open", deviceId: "mac", sessionId: "s1" });
  });

  it("only dismisses when the Host is not on this phone any more", () => {
    expect(bannerAction({ hostId: "host-9", sessionId: "s1", cardId: null }, hosts)).toEqual({ kind: "dismiss" });
    expect(bannerAction(second.target, [])).toEqual({ kind: "dismiss" });
  });
});
