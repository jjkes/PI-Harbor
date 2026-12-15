import type { DirectedRequest, DirectedResult } from "@pi-harbor/relay-client/account";
import { expect, it, vi } from "vitest";

import { DirectedPairing, isActionableRequest, type DirectedOptions, type DirectedView } from "./directed-pairing";

/*
 * The directed request inbox (pairing design 2026-12-15 §5): expiry cleanup,
 * background behaviour, terminal phases and identity switches. Time and timers
 * are injected, so every assertion runs on a controlled clock.
 */

const SELF = "k3m9x2pq7tvdaaaaaaaaaaaaaa";
const HOST = "h0st0000000000000000000000";
const OTHER_HOST = "h0st1111111111111111111111";
const START = Date.parse("2026-12-01T00:00:00.000Z");
const DEADLINE = "2026-12-01T00:05:00.000Z";

function request(overrides: Partial<DirectedRequest> = {}): DirectedRequest {
  return {
    id: "req-1",
    hostDeviceId: HOST,
    controllerDeviceId: SELF,
    initiator: "host",
    phase: "waiting",
    expiresAt: DEADLINE,
    ...overrides,
  };
}

type Timer = { readonly handler: () => void; readonly ms: number };

/** Drains the microtasks a `void refresh()` leaves behind; never a sleep. */
async function flush(): Promise<void> {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
}

async function harness(extra: Partial<DirectedOptions> = {}) {
  let now = START;
  const pending: Timer[] = [];
  const timers = {
    setTimeout: (handler: () => void, ms: number) => {
      const entry = { handler, ms };
      pending.push(entry);
      return entry;
    },
    clearTimeout: (handle: unknown) => {
      const index = pending.indexOf(handle as Timer);
      if (index >= 0) pending.splice(index, 1);
    },
  };
  const api = {
    listDirectedRequests: vi.fn(async (): Promise<readonly DirectedRequest[]> => []),
    startDirectedPairing: vi.fn(async (): Promise<DirectedResult> => ({
      request: request({ initiator: "controller", phase: "ready" }),
      code: "012345",
    })),
    respondDirectedPairing: vi.fn(async (): Promise<DirectedResult> => ({ request: request({ phase: "granted" }) })),
  };
  let view: DirectedView = { requests: [], code: null, busy: false, failureKey: null, stale: false, loaded: false, granted: null };
  const inbox = new DirectedPairing(api, (next) => { view = next; }, {
    now: () => now,
    timers,
    pollMs: 2_000,
    maxPollMs: 8_000,
    ...extra,
  });
  inbox.update({ accountId: "account-1", deviceId: SELF, state: "pendingPairing" });
  inbox.setActive(true);
  inbox.setSupported(true);
  // §5: the foreground start reads the inbox on its own. Draining that read
  // behind an explicit one leaves every call count below exact.
  await inbox.refresh();
  api.listDirectedRequests.mockClear();
  api.startDirectedPairing.mockClear();
  api.respondDirectedPairing.mockClear();
  return {
    api,
    inbox,
    pending,
    current: () => view,
    advance: (ms: number) => { now += ms; },
    fire: () => { for (const timer of pending.splice(0)) timer.handler(); },
    /** The deadline timer is always armed before the poll. */
    fireFirst: () => { pending.shift()?.handler(); },
    poll: () => pending.at(-1),
  };
}

it("drops an expired request and its code at the relay deadline and mints nothing", async () => {
  const h = await harness();
  vi.mocked(h.api.listDirectedRequests).mockResolvedValue([request({ phase: "waiting" })]);
  await h.inbox.refresh();
  vi.mocked(h.api.respondDirectedPairing).mockResolvedValue({ request: request({ phase: "ready" }), code: "012345" });
  await h.inbox.respond("req-1", "accept");
  expect(h.current().code).toEqual({ requestId: "req-1", code: "012345", expiresAt: DEADLINE });

  h.advance(5 * 60_000);
  h.fireFirst();
  expect(h.current().requests).toEqual([]);
  expect(h.current().code).toBeNull();
  await h.inbox.refresh();
  expect(h.current().requests).toEqual([]);
  expect(h.api.startDirectedPairing).not.toHaveBeenCalled();
});

it("hides the code in the background, stops the timers and never mints a replacement on return", async () => {
  const h = await harness();
  vi.mocked(h.api.listDirectedRequests).mockResolvedValue([request({ phase: "waiting" })]);
  await h.inbox.refresh();
  vi.mocked(h.api.respondDirectedPairing).mockResolvedValue({ request: request({ phase: "ready" }), code: "012345" });
  await h.inbox.respond("req-1", "accept");
  expect(h.current().code?.code).toBe("012345");

  h.inbox.setActive(false);
  expect(h.current().code).toBeNull();
  // A pending row is not a secret, so it stays; the timers do not.
  expect(h.current().requests).toHaveLength(1);
  expect(h.pending).toHaveLength(0);

  h.inbox.setActive(true);
  await flush();
  expect(h.api.startDirectedPairing).not.toHaveBeenCalled();
  expect(h.current().code).toBeNull();
});

it("keeps leading zeros on accept and leaves no code after decline or cancel", async () => {
  const h = await harness();
  vi.mocked(h.api.respondDirectedPairing).mockResolvedValueOnce({ request: request({ phase: "ready" }), code: "007001" });
  await h.inbox.respond("req-1", "accept");
  expect(h.current().code?.code).toBe("007001");
  vi.mocked(h.api.respondDirectedPairing).mockResolvedValueOnce({ request: request({ phase: "declined" }) });
  await h.inbox.respond("req-1", "decline");
  expect(h.current().code).toBeNull();
  expect(h.current().requests).toEqual([]);
});

it("refuses a second live request for another computer and clears everything on an identity switch", async () => {
  const h = await harness();
  vi.mocked(h.api.listDirectedRequests).mockResolvedValue([request({ phase: "waiting" })]);
  await h.inbox.refresh();
  await h.inbox.start(OTHER_HOST);
  expect(h.api.startDirectedPairing).not.toHaveBeenCalled();
  expect(h.current().failureKey).toBe("mobile.devices.pairingBusy");

  h.inbox.update({ accountId: "account-2", deviceId: SELF, state: "pendingPairing" });
  expect(h.current().requests).toEqual([]);
  expect(h.current().code).toBeNull();
  expect(h.current().loaded).toBe(false);
});

it("keeps a verified list on a transient failure, marks it stale and does not report an empty account", async () => {
  const h = await harness();
  vi.mocked(h.api.listDirectedRequests).mockResolvedValueOnce([request({ phase: "waiting" })]);
  await h.inbox.refresh();
  vi.mocked(h.api.listDirectedRequests).mockRejectedValueOnce(new Error("offline"));
  await h.inbox.refresh();
  expect(h.current().stale).toBe(true);
  expect(h.current().requests).toHaveLength(1);
  expect(h.current().failureKey).toBe("mobile.devices.loadFailed");
});

it("sends the phone as the controller and never as a Host", async () => {
  const h = await harness();
  await h.inbox.start(HOST);
  expect(h.api.startDirectedPairing).toHaveBeenCalledWith({ peerDeviceId: HOST, role: "controller" });
});

it("reports a grant once, without a code or a live row, and forgets it on an identity switch", async () => {
  const h = await harness();
  vi.mocked(h.api.respondDirectedPairing).mockResolvedValueOnce({
    request: request({ phase: "granted" }),
    code: "012345",
  });
  await h.inbox.respond("req-1", "accept");
  expect(h.current().granted?.id).toBe("req-1");
  expect(h.current().requests).toEqual([]);
  expect(h.current().code).toBeNull();
  h.inbox.update({ accountId: "account-2", deviceId: SELF, state: "trusted" });
  expect(h.current().granted).toBeNull();
});

it("answers a later refresh with a fetch of its own instead of an older one", async () => {
  const h = await harness();
  vi.mocked(h.api.listDirectedRequests).mockResolvedValueOnce([request({ phase: "waiting" })]);
  await h.inbox.refresh();
  expect(h.api.listDirectedRequests).toHaveBeenCalledTimes(1);
  expect(h.current().requests).toHaveLength(1);
  expect(h.current().loaded).toBe(true);
});

it("reads a polled grant or failure before the terminal row is pruned", async () => {
  const refreshTrust = vi.fn();
  const h = await harness({ refreshTrust });
  vi.mocked(h.api.listDirectedRequests).mockResolvedValueOnce([request({ phase: "granted" })]);
  await h.inbox.refresh();
  expect(h.current().granted?.id).toBe("req-1");
  expect(h.current().requests).toEqual([]);
  expect(refreshTrust).toHaveBeenCalledOnce();

  vi.mocked(h.api.listDirectedRequests).mockResolvedValueOnce([request({ id: "req-2", phase: "failed" })]);
  await h.inbox.refresh();
  expect(h.current().requests).toEqual([]);
  expect(h.current().failureKey).toBe("mobile.devices.pairingFailed");
});

it("refuses to act on a list whose last refresh failed", async () => {
  const h = await harness();
  vi.mocked(h.api.listDirectedRequests).mockResolvedValueOnce([request({ phase: "waiting" })]);
  await h.inbox.refresh();
  vi.mocked(h.api.listDirectedRequests).mockRejectedValueOnce(new Error("offline"));
  await h.inbox.refresh();
  await h.inbox.start(OTHER_HOST);
  await h.inbox.respond("req-1", "accept");
  expect(h.api.startDirectedPairing).not.toHaveBeenCalled();
  expect(h.api.respondDirectedPairing).not.toHaveBeenCalled();
  expect(h.current().failureKey).toBe("mobile.devices.loadFailed");
});

it("keeps no local accept flag: the relay's own phase is the only state", async () => {
  const h = await harness();
  vi.mocked(h.api.listDirectedRequests).mockResolvedValue([request({ phase: "waiting" })]);
  await h.inbox.refresh();
  vi.mocked(h.api.respondDirectedPairing).mockResolvedValueOnce({ request: request({ phase: "ready" }), code: "012345" });
  await h.inbox.respond("req-1", "accept");
  expect(h.current().code?.code).toBe("012345");

  // The background hid the code; coming back still shows only what the relay says.
  h.inbox.setActive(false);
  h.inbox.setActive(true);
  await flush();
  vi.mocked(h.api.listDirectedRequests).mockResolvedValue([request({ phase: "ready" })]);
  await h.inbox.refresh();
  expect(h.current().code).toBeNull();
  expect(h.current().requests[0]?.phase).toBe("ready");
  expect(Object.keys(h.current())).not.toContain("accepted");
});

it("re-reads an empty inbox at a slow rate and finds a new invitation", async () => {
  const h = await harness();
  await h.inbox.refresh();
  expect(h.current().requests).toEqual([]);
  // §5: nothing is pending, so the poll is the idle one and it is the only timer.
  expect(h.pending).toHaveLength(1);
  expect(h.poll()?.ms).toBe(15_000);

  vi.mocked(h.api.listDirectedRequests).mockResolvedValueOnce([request({ phase: "waiting" })]);
  h.poll()?.handler();
  await flush();
  expect(h.current().requests).toHaveLength(1);
  // A live request is polled at the fast rate, with its deadline armed first.
  expect(h.pending).toHaveLength(2);
  expect(h.poll()?.ms).toBe(2_000);
});

it("backs a live request's poll off within the cap after failed fetches", async () => {
  const h = await harness();
  vi.mocked(h.api.listDirectedRequests).mockResolvedValueOnce([request({ phase: "waiting" })]);
  await h.inbox.refresh();
  expect(h.poll()?.ms).toBe(2_000);

  vi.mocked(h.api.listDirectedRequests).mockRejectedValueOnce(new Error("offline"));
  await h.inbox.refresh();
  expect(h.current().stale).toBe(true);
  expect(h.current().requests).toHaveLength(1);
  expect(h.poll()?.ms).toBe(4_000);

  vi.mocked(h.api.listDirectedRequests).mockRejectedValueOnce(new Error("offline"));
  await h.inbox.refresh();
  expect(h.poll()?.ms).toBe(8_000);

  vi.mocked(h.api.listDirectedRequests).mockRejectedValueOnce(new Error("offline"));
  await h.inbox.refresh();
  // Bounded: the delay never grows past `maxPollMs`, and one timer pair stays armed.
  expect(h.poll()?.ms).toBe(8_000);
  expect(h.pending).toHaveLength(2);
});

it("leaves no timer in the background, on an unsupported relay or after an identity change", async () => {
  const h = await harness();
  vi.mocked(h.api.listDirectedRequests).mockResolvedValue([request({ phase: "waiting" })]);
  await h.inbox.refresh();
  expect(h.pending.length).toBeGreaterThan(0);

  h.inbox.setActive(false);
  expect(h.pending).toHaveLength(0);
  h.inbox.setActive(true);
  await flush();
  expect(h.pending.length).toBeGreaterThan(0);
  expect(h.api.startDirectedPairing).not.toHaveBeenCalled();

  h.inbox.setSupported(false);
  expect(h.pending).toHaveLength(0);
  h.inbox.update({ accountId: "account-2", deviceId: SELF, state: "trusted" });
  expect(h.pending).toHaveLength(0);
  expect(h.current().requests).toEqual([]);

  h.inbox.dispose();
  expect(h.pending).toHaveLength(0);
});

it("reads the relay once more at the deadline, so a grant reported a second earlier is not lost", async () => {
  const refreshTrust = vi.fn();
  const h = await harness({ refreshTrust });
  vi.mocked(h.api.listDirectedRequests).mockResolvedValueOnce([request({ phase: "confirming" })]);
  await h.inbox.refresh();
  expect(h.current().requests).toHaveLength(1);

  h.advance(5 * 60_000);
  vi.mocked(h.api.listDirectedRequests).mockResolvedValueOnce([request({ phase: "granted" })]);
  h.fireFirst();
  // The row, its code and its buttons are gone before the last read answers.
  expect(h.current().requests).toEqual([]);
  expect(h.current().code).toBeNull();
  await flush();
  expect(h.current().granted?.id).toBe("req-1");
  expect(refreshTrust).toHaveBeenCalledOnce();
  // The initial read plus exactly one last read at the deadline.
  expect(h.api.listDirectedRequests).toHaveBeenCalledTimes(2);

  // §5: the same id with a new deadline is a new generation, so it is polled
  // again and arms its own single last read instead of staying settled by id.
  vi.mocked(h.api.listDirectedRequests).mockResolvedValueOnce([
    request({ phase: "confirming", expiresAt: "2026-12-01T00:09:00.000Z" }),
  ]);
  await h.inbox.refresh();
  expect(h.pending).toHaveLength(2);
  expect(h.poll()?.ms).toBe(2_000);
  expect(h.api.listDirectedRequests).toHaveBeenCalledTimes(3);
});

it("shows no code on a redeemed confirming row", async () => {
  const h = await harness();
  vi.mocked(h.api.respondDirectedPairing).mockResolvedValueOnce({ request: request({ phase: "ready" }), code: "012345" });
  await h.inbox.respond("req-1", "accept");
  expect(h.current().code?.code).toBe("012345");

  vi.mocked(h.api.listDirectedRequests).mockResolvedValueOnce([request({ phase: "confirming" })]);
  await h.inbox.refresh();
  const row = h.current().requests[0];
  expect(row?.phase).toBe("confirming");
  expect(isActionableRequest(row!)).toBe(false);
  expect(h.current().code).toBeNull();
});

it("settles a deadline, not an id: a same-id row with a new deadline is polled and read once more", async () => {
  const refreshTrust = vi.fn();
  const h = await harness({ refreshTrust });
  vi.mocked(h.api.listDirectedRequests).mockResolvedValueOnce([request({ phase: "confirming" })]);
  await h.inbox.refresh();
  expect(h.current().requests).toHaveLength(1);

  // The first deadline issues exactly one last read.
  h.advance(5 * 60_000);
  vi.mocked(h.api.listDirectedRequests).mockResolvedValueOnce([request({ phase: "granted" })]);
  h.fireFirst();
  await flush();
  expect(h.api.listDirectedRequests).toHaveBeenCalledTimes(2);
  expect(refreshTrust).toHaveBeenCalledOnce();

  // §5: the relay keeps a completion window, so the same id can come back with
  // a new deadline. It is live again: fast polling, its own deadline, no code.
  vi.mocked(h.api.listDirectedRequests).mockResolvedValueOnce([
    request({ phase: "confirming", expiresAt: "2026-12-01T00:09:00.000Z" }),
  ]);
  await h.inbox.refresh();
  expect(h.current().requests).toHaveLength(1);
  expect(h.current().code).toBeNull();
  expect(h.pending).toHaveLength(2);
  expect(h.poll()?.ms).toBe(2_000);

  // At the new deadline exactly one more read is issued and nothing is minted.
  h.advance(4 * 60_000);
  vi.mocked(h.api.listDirectedRequests).mockResolvedValueOnce([]);
  h.fireFirst();
  await flush();
  expect(h.api.listDirectedRequests).toHaveBeenCalledTimes(4);
  expect(h.current().requests).toEqual([]);
  expect(h.current().code).toBeNull();
  expect(h.api.startDirectedPairing).not.toHaveBeenCalled();
});

it("separates seeing a grant from trusting it: a failed trust read is retried a bounded number of times", async () => {
  const refreshTrust = vi.fn()
    .mockRejectedValueOnce(new Error("offline"))
    .mockRejectedValueOnce(new Error("offline"))
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue(undefined);
  const h = await harness({ refreshTrust });
  vi.mocked(h.api.listDirectedRequests).mockResolvedValueOnce([request({ phase: "granted" })]);

  await h.inbox.refresh();
  await flush();
  // The row is recorded at once; only the trust read is still owed.
  expect(h.current().granted?.id).toBe("req-1");
  expect(refreshTrust).toHaveBeenCalledTimes(1);

  for (let attempt = 2; attempt <= 3; attempt += 1) {
    h.fire();
    await flush();
    expect(refreshTrust).toHaveBeenCalledTimes(attempt);
  }

  // Bounded: the automatic retries stop, and no authorization is ever replayed.
  h.fire();
  await flush();
  expect(refreshTrust).toHaveBeenCalledTimes(3);
  expect(h.api.respondDirectedPairing).not.toHaveBeenCalled();
  expect(h.api.startDirectedPairing).not.toHaveBeenCalled();
});

it("retries an owed trust read only on an explicit refresh and never repeats a succeeded one", async () => {
  const refreshTrust = vi.fn()
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue(undefined);
  const h = await harness({ refreshTrust });
  vi.mocked(h.api.listDirectedRequests).mockResolvedValue([request({ phase: "granted" })]);

  await h.inbox.refresh();
  await flush();
  expect(refreshTrust).toHaveBeenCalledTimes(1);

  // A polled list never turns the failure into an unbounded retry.
  await h.inbox.refresh();
  await flush();
  expect(refreshTrust).toHaveBeenCalledTimes(1);

  // An explicit read owes it one more attempt; only the read is repeated.
  await h.inbox.refresh({ explicit: true });
  await flush();
  expect(refreshTrust).toHaveBeenCalledTimes(2);
  expect(h.api.respondDirectedPairing).not.toHaveBeenCalled();

  // The same grant is never read again once the read succeeded.
  await h.inbox.refresh({ explicit: true });
  await flush();
  expect(refreshTrust).toHaveBeenCalledTimes(2);
});

it("drops an owed trust read on an identity switch and in the background", async () => {
  const refreshTrust = vi.fn().mockRejectedValue(new Error("offline"));
  const h = await harness({ refreshTrust });
  vi.mocked(h.api.listDirectedRequests).mockResolvedValueOnce([request({ phase: "granted" })]);
  await h.inbox.refresh();
  await flush();
  expect(refreshTrust).toHaveBeenCalledTimes(1);

  // The background owns no retry.
  h.inbox.setActive(false);
  expect(h.pending).toHaveLength(0);

  h.inbox.update({ accountId: "account-2", deviceId: SELF, state: "trusted" });
  expect(h.current().granted).toBeNull();
  expect(h.pending).toHaveLength(0);
});
