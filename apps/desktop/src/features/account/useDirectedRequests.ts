/**
 * The directed-request inbox for this machine (design §5).
 *
 * Requests are short-lived rendezvous records, not permissions: this store only
 * reads them, and every write goes through the account client. It is scoped to
 * one identity — relay, account and this device — so a late answer from the
 * previous account can never reach the next one. Polling is bounded, backs off
 * on failure, stops while the window is hidden and stops on sign-out or
 * disposal; there is no push dependency.
 */
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { accountClient, toAccountFailure, type AccountFailure } from "./account-client";
import type { DirectedRequestView } from "./account-view-model";

export type DirectedInbox = {
  readonly requests: readonly DirectedRequestView[];
  readonly status: "idle" | "loading" | "ready" | "failed";
  readonly failure: AccountFailure | null;
  /** Re-reads the inbox now; resolves once the answer (or its failure) landed. */
  readonly refresh: () => Promise<void>;
};

type Inbox = {
  identity: string | null;
  requests: readonly DirectedRequestView[];
  status: "idle" | "loading" | "ready" | "failed";
  failure: AccountFailure | null;
};

const POLL_MS = 15000;
const MAX_BACKOFF_MS = 60000;

const EMPTY: Inbox = { identity: null, requests: [], status: "idle", failure: null };

let inbox: Inbox = EMPTY;
const listeners = new Set<() => void>();
let subscribers = 0;
let timer: number | undefined;
/** Bumped by every start and stop, so a late answer cannot win. */
let generation = 0;
let delay = POLL_MS;

function publish(next: Inbox): void {
  inbox = next;
  for (const listener of listeners) listener();
}

function stop(): void {
  generation += 1;
  if (timer !== undefined) {
    window.clearTimeout(timer);
    timer = undefined;
  }
}

function hidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState !== "visible";
}

async function poll(identity: string, current: number): Promise<void> {
  try {
    const requests = await accountClient.listDirectedRequests();
    if (current !== generation || inbox.identity !== identity) return;
    publish({ identity, requests, status: "ready", failure: null });
    delay = POLL_MS;
  } catch (error) {
    if (current !== generation || inbox.identity !== identity) return;
    publish({ identity, requests: inbox.requests, status: "failed", failure: toAccountFailure(error) });
    delay = Math.min(delay * 2, MAX_BACKOFF_MS);
  }
  if (current !== generation || hidden()) return;
  timer = window.setTimeout(() => void poll(identity, current), delay);
}

function start(identity: string): void {
  stop();
  const current = generation;
  delay = POLL_MS;
  publish({ identity, requests: [], status: "loading", failure: null });
  void poll(identity, current);
}

function onVisibility(): void {
  if (hidden() || subscribers === 0 || inbox.identity === null) return;
  const identity = inbox.identity;
  stop();
  void poll(identity, generation);
}

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  subscribers += 1;
  if (subscribers === 1 && typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibility);
  }
  return () => {
    listeners.delete(listener);
    subscribers -= 1;
    if (subscribers > 0) return;
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibility);
    }
    stop();
    inbox = EMPTY;
  };
};

const getSnapshot = (): Inbox => inbox;

/**
 * The inbox for one identity. `identity` is `null` while signed out or while
 * this build has no account service; the store then holds nothing.
 */
export function useDirectedRequests(identity: string | null): DirectedInbox {
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => {
    if (identity === null) {
      stop();
      publish(EMPTY);
      return;
    }
    if (inbox.identity !== identity) start(identity);
  }, [identity]);

  const refresh = useCallback((): Promise<void> => {
    if (inbox.identity === null) return Promise.resolve();
    // Keep the rows already on screen while the re-read is in flight.
    stop();
    return poll(inbox.identity, generation);
  }, []);

  const scoped = snapshot.identity === identity && identity !== null;
  return {
    requests: scoped ? snapshot.requests : [],
    status: scoped ? snapshot.status : "idle",
    failure: scoped ? snapshot.failure : null,
    refresh,
  };
}
