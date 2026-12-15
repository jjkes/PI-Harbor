/*
 * Electron Main lifecycle for the account client (detailed design §5.9).
 *
 * Construction happens after `app` is ready — `safeStorage` and `app.getPath`
 * both require it — and disposal is wired to `will-quit`, so no timer, listener
 * or in-memory key outlives the app. Signing out does not stop the client: the
 * service stays reusable (§3.13), and only quit disposes it.
 */
import { app } from "electron";
import { createPolicyStore } from "@pi-harbor/racp";
import { IPC } from "@pi-harbor/shared";
import { getActiveRemoteHostsBoot } from "../bootstrap/remote-hosts";
import type { HostProcess } from "../host-process";
import type { Logger } from "../logger";
import { createAccountController, type AccountController } from "./controller";
import { createDesktopRacpHost } from "./desktop-racp-host";
import { RELAY_CONFIG } from "./relay-config.generated";
import { createRelayTurnControl } from "./relay-turn-control";
import { createVaultCryptoPort, hostProcessAccountHost } from "./vault-crypto-port";
import { createVaultSync } from "./vault-sync";

/** What the generated build config says; narrowed so a configured build typechecks too. */
const RELAY: { relayOrigin: string | null; displayName: string | null } = RELAY_CONFIG;

/**
 * Builds the controller for this run. `userData` is the stable anchor the rest
 * of Main uses, and account files live in its `account/` directory (§5.3).
 */
export function createDesktopAccount(options: {
  logger: Logger;
  sendToRenderer: (channel: string, payload: unknown) => void;
  getHost: () => HostProcess | null;
  getBridge?: () => import("../agent-host-bridge").AgentHostBridge | null;
}): AccountController & {
  policy: ReturnType<typeof createPolicyStore>;
  authorizeDelivery: ReturnType<typeof createRelayTurnControl>["authorizeDelivery"];
  relayScopeForPrincipal: ReturnType<typeof createRelayTurnControl>["relayScopeForPrincipal"];
  resolveOrigin: ReturnType<typeof createRelayTurnControl>["resolveOrigin"];
} {
  const { logger, getHost } = options;
  const getBridge = () => getHost() === null ? null : (options.getBridge?.() ?? null);
  const policy = createPolicyStore();
  let allowDecisions = false;
  const turns = createRelayTurnControl({
    getAgentHost: () => options.getBridge?.()?.agentHost,
    onFailure: (operation, reason) => logger.app("runtime", "warn", "relay turn cleanup failed", {
      event: "account.relayTurnCleanupFailed",
      data: { operation, reason },
    }),
  });
  const vaultCrypto = createVaultCryptoPort(hostProcessAccountHost(getHost));
  const vaultSync = createVaultSync({
    relayOrigin: RELAY.relayOrigin,
    vaultCrypto,
    callHost: (method, params) => callHost(getHost, method, params),
    log: (entry) =>
      logger.app("lifecycle", entry.level, entry.message, {
        event: entry.event,
        ...(entry.data === undefined ? {} : { data: entry.data }),
      }),
  });
  const controller = createAccountController({
    dataDir: app.getPath("userData"),
    relay: RELAY,
    platform: process.platform,
    syncRelayHosts: (service) => getActiveRemoteHostsBoot()?.syncRelayHosts(service),
    onSharingPolicy: ({ ceiling, localApprovalOnly }) => {
      allowDecisions = localApprovalOnly === false;
      policy.update({ remoteMaxPermissionMode: ceiling });
    },
    onWithdrawal: turns.onWithdrawal,
    syncRelayTurns: (snapshot) => {
      if (!snapshot) policy.update({ remoteMaxPermissionMode: "ask" });
      turns(snapshot);
    },
    relayHost: {
      available: () => getBridge() !== null,
      create: () => createDesktopRacpHost(
        getBridge,
        (level, message, data) => logger.app("runtime", level, message, { data }),
        () => allowDecisions,
      ),
    },
    vaultCrypto,
    vaultSync,
    onChange: (state) => options.sendToRenderer(IPC.event.accountChanged, state),
  });
  // T-DM-12: host-core keeps the relay credential in memory only, so a restarted
  // child has to be handed the current access token again (§5.9, §6.6).
  const stopHostWatch = watchHostRestarts(getHost, () => {
    void vaultSync.repushCredentials();
    void vaultSync.refresh();
  }, logger);
  const disposeController = controller.dispose.bind(controller);
  controller.dispose = async () => {
    stopHostWatch();
    await disposeController();
  };
  if (RELAY.relayOrigin === null) {
    // Not an error: an unbuildable relay is a shipping decision, and the UI
    // reports it as unavailable instead of offering a button that cannot work.
    logger.app("lifecycle", "warn", "account is unavailable: no relay origin in this build", {
      event: "account.notConfigured",
    });
  }
  return Object.assign(controller, {
    policy,
    authorizeDelivery: turns.authorizeDelivery,
    relayScopeForPrincipal: turns.relayScopeForPrincipal,
    resolveOrigin: turns.resolveOrigin,
  });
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

/** One private host-core call for the vault-sync coordinator; a missing host is a refusal. */
function callHost(getHost: () => HostProcess | null, method: string, params?: unknown): Promise<unknown> {
  const host = getHost();
  if (host === null || !host.isAvailable()) {
    return Promise.reject(new Error("host-core is not available"));
  }
  return params === undefined ? host.call(method) : host.call(method, params);
}

/**
 * T-DM-12 (§5.9): host-core keeps the relay credential in memory only, so a
 * restarted child starts with an empty slot. This watches the current child's
 * exit and, once a fresh one answers `getHost()`, calls `onRestart` so the
 * current access token is pushed again. The poll is bounded and unref'd.
 */
function watchHostRestarts(
  getHost: () => HostProcess | null,
  onRestart: () => void,
  logger: Logger,
  timing: { pollMs?: number; deadlineMs?: number } = {},
): () => void {
  const pollMs = timing.pollMs ?? 250;
  const deadlineMs = timing.deadlineMs ?? 60_000;
  let stopped = false;
  let watched: HostProcess | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let deadline = 0;

  function stopTimer(): void {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  }
  function watchCurrent(): void {
    const host = getHost();
    if (host === null || host === watched) return;
    watched = host;
    host.onExit(() => {
      if (stopped || watched !== host) return;
      watched = null;
      beginRecovery();
    });
  }
  function beginRecovery(): void {
    if (stopped || timer !== null) return;
    deadline = Date.now() + deadlineMs;
    timer = setInterval(() => {
      if (stopped) {
        stopTimer();
        return;
      }
      const host = getHost();
      if (host !== null && host !== watched) {
        stopTimer();
        watchCurrent();
        onRestart();
        return;
      }
      if (Date.now() >= deadline) {
        stopTimer();
        logger.app("lifecycle", "warn", "host-core did not come back; relay credentials were not re-pushed", {
          event: "account.hostRestartTimeout",
        });
      }
    }, pollMs);
    timer.unref?.();
  }
  function stop(): void {
    stopped = true;
    stopTimer();
  }
  watchCurrent();
  return stop;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
