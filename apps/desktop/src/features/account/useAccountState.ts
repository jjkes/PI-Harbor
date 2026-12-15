/**
 * One shared snapshot of `AccountState` for every account surface.
 *
 * The store lives at module scope so the page and its sections read the same
 * object through `useSyncExternalStore`, and so a mutation elsewhere (a pairing
 * accepted on another screen) reaches this page through the same event main
 * pushes. The first reader fetches `accountGetState`; every later change
 * arrives as `accountChanged`. Nothing here retries on its own: a failed read
 * stays failed until the user asks again, because a retry loop against an
 * unreachable service would hide the real state.
 */
import { useSyncExternalStore } from "react";
import type { AccountState } from "@pi-harbor/shared";
import { accountClient, toAccountFailure, type AccountFailure } from "./account-client";

export type AccountSnapshot = {
  status: "loading" | "ready" | "failed";
  state: AccountState | null;
  failure: AccountFailure | null;
};

const INITIAL: AccountSnapshot = { status: "loading", state: null, failure: null };

let snapshot: AccountSnapshot = INITIAL;
const listeners = new Set<() => void>();
let eventUnsubscribe: (() => void) | null = null;
/** Bumped by every load and by teardown, so a late answer cannot win. */
let generation = 0;

function publish(next: AccountSnapshot): void {
  snapshot = next;
  for (const listener of listeners) listener();
}

function getSnapshot(): AccountSnapshot {
  return snapshot;
}

/** Replaces the snapshot with the state a mutation answered. */
export function applyAccountState(state: AccountState): void {
  publish({ status: "ready", state, failure: null });
}

/**
 * Runs one account mutation and publishes the whole snapshot it answers.
 * Vault sync and alert dismissal both follow this shape (design §7.2).
 */
export async function mutateAccountState(
  run: () => Promise<AccountState>,
): Promise<AccountState> {
  const state = await run();
  applyAccountState(state);
  return state;
}

async function load(): Promise<void> {
  const current = ++generation;
  if (snapshot.state === null) publish({ ...snapshot, status: "loading", failure: null });
  let failure: AccountFailure | null = null;
  try {
    const state = await accountClient.getState();
    if (current !== generation) return;
    applyAccountState(state);
  } catch (error) {
    if (current !== generation) return;
    failure = toAccountFailure(error);
    publish({ status: "failed", state: null, failure });
  }
  // Subscribe only after the first read, so an event that lands mid-flight
  // cannot be overwritten by the older snapshot this read returns.
  if (current !== generation || listeners.size === 0 || eventUnsubscribe) return;
  eventUnsubscribe = accountClient.subscribe((state) => {
    if (current === generation) applyAccountState(state);
  });
}

/** Re-reads the account state; the settings page offers this after a failure. */
export function refreshAccountState(): Promise<void> {
  if (listeners.size === 0) return Promise.resolve();
  return load();
}

function teardown(): void {
  generation += 1;
  if (eventUnsubscribe) {
    eventUnsubscribe();
    eventUnsubscribe = null;
  }
  snapshot = INITIAL;
}

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  if (listeners.size === 1) void load();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) teardown();
  };
};

/** The current snapshot; the caller renders `loading` / `failed` itself. */
export function useAccountState(): AccountSnapshot {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
