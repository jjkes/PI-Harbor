/*
 * Electron Main lifecycle for the account client (detailed design §5.9).
 *
 * Construction happens after `app` is ready — `safeStorage` and `app.getPath`
 * both require it — and disposal is wired to `will-quit`, so no timer, listener
 * or in-memory key outlives the app. Signing out does not stop the client: the
 * service stays reusable (§3.13), and only quit disposes it.
 */
import { app } from "electron";
import { IPC } from "@pi-harbor/shared";
import type { Logger } from "../logger";
import {
  createAccountController,
  EMPTY_DEVICE_PATHS,
  type AccountController,
} from "./controller";
import { RELAY_CONFIG } from "./relay-config.generated";

/** What the generated build config says; narrowed so a configured build typechecks too. */
const RELAY: { relayOrigin: string | null; displayName: string | null } = RELAY_CONFIG;

/**
 * Builds the controller for this run. `userData` is the stable anchor the rest
 * of Main uses, and account files live in its `account/` directory (§5.3).
 */
export function createDesktopAccount(options: {
  logger: Logger;
  sendToRenderer: (channel: string, payload: unknown) => void;
}): AccountController {
  const { logger } = options;
  const controller = createAccountController({
    dataDir: app.getPath("userData"),
    relay: RELAY,
    platform: process.platform,
    onChange: (state) => options.sendToRenderer(IPC.event.accountChanged, state),
    // The link layer (§2.8) will report a route per reachable device; until it
    // runs, Main knows no route and every device row reports none.
    paths: EMPTY_DEVICE_PATHS,
  });
  if (RELAY.relayOrigin === null) {
    // Not an error: an unbuildable relay is a shipping decision, and the UI
    // reports it as unavailable instead of offering a button that cannot work.
    logger.app("lifecycle", "warn", "account is unavailable: no relay origin in this build", {
      event: "account.notConfigured",
    });
  }
  return controller;
}

/** Starts the client after the handlers are registered; a failure is logged, not fatal. */
export function startDesktopAccount(controller: AccountController, logger: Logger): void {
  controller.start().catch((error: unknown) => {
    logger.app("lifecycle", "error", "account failed to start", {
      event: "account.startFailed",
      data: { message: describe(error) },
    });
  });
}

/** Stops the client at quit; the account client must never outlive the app. */
export function stopDesktopAccount(controller: AccountController | null, logger: Logger): void {
  controller?.dispose().catch((error: unknown) => {
    logger.app("lifecycle", "warn", "account did not stop cleanly", {
      event: "account.disposeFailed",
      data: { message: describe(error) },
    });
  });
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
