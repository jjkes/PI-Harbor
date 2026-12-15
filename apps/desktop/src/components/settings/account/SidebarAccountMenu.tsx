/**
 * The account entry in the sidebar footer (design §2).
 *
 * A compact button beside Settings: a person icon while signed out, an initial
 * while signed in, and a small count of actionable requests — never the number
 * of online devices. The menu navigates; no entry authorizes anything, toggles
 * sharing or mints a code. The collapsed rail keeps the icon, the accessible
 * name and the tooltip, and never shows an address.
 */
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { IconUser } from "../../icons";
import { useAppStore } from "../../../stores/app-store";
import {
  accountHubTabKey,
  accountMenuModel,
  type AccountMenuEntry,
} from "../../../features/account/account-view-model";
import { useAccountState } from "../../../features/account/useAccountState";
import { useDirectedRequests } from "../../../features/account/useDirectedRequests";
import { SignOutDialog } from "./SignOutDialog";

/**
 * The row the recovery entry lands on: the reset-password row of the signed-out
 * column. `AccountSettingsPage` focuses the row whose title is `t(anchor)`, so
 * the entry lands on the recovery option instead of the top of the page.
 */
const RECOVERY_ANCHOR = "settings.account.hub.resetPassword.title";

/**
 * The anchor `AccountSettingsPage` consumes to open the pairing selector. The
 * pair entry carries it instead of the devices tab key, so the selector opens
 * and nothing else: no request is started and no code is minted.
 */
const PAIR_DEVICE_ANCHOR = "settings.account.hub.pairDevice";

export function SidebarAccountMenu() {
  const { t } = useTranslation();
  const snapshot = useAccountState();
  const state = snapshot.state;
  const identity =
    state !== null && state.email !== null && state.relay.configured
      ? JSON.stringify([state.relay.origin, state.email, state.self?.deviceId])
      : null;
  const inbox = useDirectedRequests(identity);
  const model = accountMenuModel(state, inbox.requests);
  const [open, setOpen] = useState(false);
  const [signOutOpen, setSignOutOpen] = useState(false);
  const setPage = useAppStore((store) => store.setPage);
  const setSettingsTab = useAppStore((store) => store.setSettingsTab);
  const setSettingsAnchor = useAppStore((store) => store.setSettingsAnchor);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (target === null) return;
      if (menuRef.current?.contains(target) || buttonRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setOpen(false);
      buttonRef.current?.focus();
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const label =
    model.count > 0
      ? t("settings.account.hub.menu.buttonWithCount", { count: model.count })
      : t("settings.account.hub.menu.button");

  /**
   * Every entry performs only what it names. Sign-in, pairing, sharing and
   * security select and focus the destination they name; recovery lands on the
   * recovery option itself; sign-out opens its own confirmation. Nothing here
   * starts a pairing, mints a code, toggles sharing or grants anything.
   */
  const openEntry = (entry: AccountMenuEntry) => {
    setOpen(false);
    if (entry.id === "signOut") {
      setSignOutOpen(true);
      return;
    }
    setSettingsAnchor(
      entry.id === "pairDevice"
        ? PAIR_DEVICE_ANCHOR
        : entry.id === "recover"
          ? RECOVERY_ANCHOR
          : entry.subview === null
            ? null
            : accountHubTabKey(entry.subview),
    );
    setSettingsTab("account");
    setPage("settings");
  };

  return (
    <>
      <div className="account-hub-menu-anchor">
        <button
          ref={buttonRef}
          type="button"
          className={`footer-action account-hub-menu-button${open ? " is-open" : ""}`}
          data-nav="account"
          title={label}
          aria-label={label}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          {model.signedIn && model.initial !== "" ? (
            <span className="account-hub-menu-initial" aria-hidden>
              {model.initial}
            </span>
          ) : (
            <IconUser size={14} aria-hidden />
          )}
          {model.count > 0 ? (
            <span className="account-hub-menu-count" aria-hidden>
              {model.count}
            </span>
          ) : null}
        </button>

        {open ? (
          <div className="account-hub-menu" role="menu" aria-label={label} ref={menuRef}>
            {model.signedIn ? (
              <div className="account-hub-row account-hub-menu-header" role="presentation">
                {t("settings.account.hub.menu.header", { count: model.deviceCount })}
              </div>
            ) : null}
            {model.entries.map((entry) => (
              <button
                key={entry.id}
                type="button"
                role="menuitem"
                className="account-hub-row"
                onClick={() => openEntry(entry)}
              >
                {entry.id === "devices"
                  ? t(entry.key, { count: model.deviceCount })
                  : t(entry.key)}
              </button>
            ))}
          </div>
        ) : null}
      </div>

      {signOutOpen ? <SignOutDialog onClose={() => setSignOutOpen(false)} /> : null}
    </>
  );
}
