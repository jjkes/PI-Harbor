import type { ActiveNotification } from "./center";
import type { NotificationTarget, Viewing } from "./model";

/*
 * Which in-app banners the app shows, and what a tap on one does (android app
 * design §6.1, §6.5).
 *
 * Pure: the center's active notifications, what the app is doing and the Host
 * list go in; the banners to draw and the tap action come out. The component in
 * `app/NotificationBanners.tsx` only renders what this returns, and §6.5 keeps
 * v1 to “查看/关闭” — there is deliberately no allow/deny shortcut here.
 */

/**
 * How many banners are drawn at once. Older ones stay in the center and take
 * the freed slot once a visible banner is dismissed, so a pile of alerts never
 * covers the page.
 */
export const MAX_VISIBLE_BANNERS = 2;

export type VisibleBannersInput = {
  readonly banners: readonly ActiveNotification[];
  /** §6.1: banners exist only while the app is in the foreground. */
  readonly app: "foreground" | "background";
  /** The conversation on screen, if any (§6.1 “正在看这个会话”). */
  readonly viewing: Viewing | null;
};

/**
 * The banners to draw, in the center's order (oldest first) with the newest
 * `MAX_VISIBLE_BANNERS` kept: a new “needs reply” must never wait behind older
 * alerts. Nothing is shown in the background, and nothing for the conversation
 * the user is already looking at — the center suppresses new notifications for
 * it, and an existing banner for it would only repeat the card on screen.
 */
export function visibleBanners(input: VisibleBannersInput): readonly ActiveNotification[] {
  if (input.app !== "foreground") return [];
  const viewing = input.viewing;
  const unseen = viewing === null
    ? input.banners
    : input.banners.filter((entry) =>
      entry.target.hostId !== viewing.hostId || entry.target.sessionId !== viewing.sessionId);
  return unseen.slice(-MAX_VISIBLE_BANNERS);
}

/** One connectable Host, as far as opening a session needs it. */
export type BannerHost = { readonly target: { readonly deviceId: string; readonly hostId: string } };

export type BannerAction =
  | { readonly kind: "open"; readonly deviceId: string; readonly sessionId: string }
  | { readonly kind: "dismiss" };

/**
 * What a tap does. There is no deep link (§8), so a session can only be opened
 * through the Sessions stack, which addresses a Host by its device id: when the
 * notification's Host is not in the phone's current Host list there is nowhere
 * to go and the tap only closes the banner.
 */
export function bannerAction(target: NotificationTarget, hosts: readonly BannerHost[]): BannerAction {
  const host = hosts.find((entry) => entry.target.hostId === target.hostId);
  return host === undefined
    ? { kind: "dismiss" }
    : { kind: "open", deviceId: host.target.deviceId, sessionId: target.sessionId };
}
