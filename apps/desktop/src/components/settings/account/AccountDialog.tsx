/**
 * The one dialog shell for the account settings surface.
 *
 * It composes the shared overlay backdrop, the shared `.dialog` surface, and the
 * behaviour every account confirmation needs: a blocking overlay so a native
 * plugin view cannot show through, Escape to dismiss, and a focus loop that
 * stays inside the dialog until it closes. Sections supply the copy and the
 * footer buttons; nothing here decides what a dialog says.
 */
import { useEffect, useRef, type ReactNode } from "react";
import { useBlockingOverlay } from "../../../lib/blocking-overlay";
import { portalToBody } from "../../../lib/portal-visibility";
import { useTranslation } from "react-i18next";
import { OverlayBackdrop, TooltipButton } from "../../ui";
import { IconClose } from "../../icons";

export function AccountDialog({
  titleId,
  title,
  busy = false,
  footer,
  children,
  onClose,
}: {
  /** Stable id so the caller can point `aria-labelledby` at its heading. */
  titleId: string;
  title: string;
  /** While a write is in flight the dialog refuses to close and traps focus. */
  busy?: boolean;
  footer?: ReactNode;
  children: ReactNode;
  onClose: () => void;
}) {
  useBlockingOverlay();
  const { t } = useTranslation();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const busyRef = useRef(busy);
  busyRef.current = busy;

  useEffect(() => {
    const previouslyFocused = document.activeElement as HTMLElement | null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    requestAnimationFrame(() => dialogRef.current?.focus());

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        if (!busyRef.current) onClose();
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = dialogRef.current?.querySelectorAll<HTMLElement>(
        "button:not([disabled]), input:not([disabled]), select:not([disabled]), [href]",
      );
      if (!focusable?.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = previousOverflow;
      if (previouslyFocused?.isConnected) previouslyFocused.focus();
    };
  }, [onClose]);

  const node = (
    <OverlayBackdrop
      className="overlay"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget && !busyRef.current) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="project-instructions-dialog-head">
          <h2 id={titleId} className="project-instructions-dialog-title">
            {title}
          </h2>
          <TooltipButton
            type="button"
            className="project-instructions-dialog-close"
            tooltip={t("settings.account.cancel")}
            ariaLabel={t("settings.account.cancel")}
            disabled={busy}
            onClick={onClose}
          >
            <IconClose size={16} />
          </TooltipButton>
        </div>
        <div className="project-delete-dialog-body">{children}</div>
        {footer ? <div className="project-instructions-dialog-actions">{footer}</div> : null}
      </div>
    </OverlayBackdrop>
  );

  return typeof document === "undefined" ? node : portalToBody(node);
}
