import type {
  AccountSnapshot,
  DefaultAccountService,
  DirectedRequest,
  DirectedResult,
} from "@pi-harbor/relay-client/account";

/*
 * The phone's directed-pairing inbox (pairing design 2026-12-15 §5).
 *
 * A request is a short-lived rendezvous record, not a permission: it names one
 * Host and one controller, it expires, and only the relay's own confirmation
 * plus the Host's local grant change anything. This class therefore owns three
 * things and nothing else:
 *
 * - the rows the Devices destination draws, pruned by the relay deadline;
 * - the single six-digit code this phone shows, hidden whenever the app is not
 *   in the foreground and never minted again on resume;
 * - foreground-only polling with backoff, stopped on background, sign-out,
 *   identity change, an unsupported relay and disposal.
 *
 * The phone is always the controller, so `start` refuses the `host` role.
 */

type Owner = Pick<AccountSnapshot, "accountId" | "deviceId" | "state">;
type Service = Pick<
  DefaultAccountService,
  "listDirectedRequests" | "startDirectedPairing" | "respondDirectedPairing"
>;

export type DirectedAction = "accept" | "decline" | "cancel";

export type DirectedCodeView = {
  readonly requestId: string;
  readonly code: string;
  readonly expiresAt: string;
};

export type DirectedView = {
  readonly requests: readonly DirectedRequest[];
  readonly code: DirectedCodeView | null;
  readonly busy: boolean;
  readonly failureKey: string | null;
  /** A refresh failed: only a previously verified list is kept, and actions wait. */
  readonly stale: boolean;
  /** False until one list call succeeded, so an incomplete fetch is not “no requests”. */
  readonly loaded: boolean;
  /** The last request the relay reported as granted for this identity, if any. */
  readonly granted: DirectedRequest | null;
};

export const idleDirectedView: DirectedView = {
  requests: [],
  code: null,
  busy: false,
  failureKey: null,
  stale: false,
  loaded: false,
  granted: null,
};

export type DirectedTimers = {
  setTimeout(handler: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

export type DirectedOptions = {
  readonly now?: () => number;
  readonly timers?: DirectedTimers;
  readonly pollMs?: number;
  readonly maxPollMs?: number;
  /** §5: how often an empty inbox is re-read, so a new invitation is found. */
  readonly idlePollMs?: number;
  /**
   * §5: re-read this phone's own trust after the relay reports a grant. The
   * inbox awaits it, so a failure is retried instead of being swallowed.
   */
  readonly refreshTrust?: () => Promise<void> | void;
};

const POLL_MS = 2_000;
const MAX_POLL_MS = 15_000;
/** §5: an empty inbox is re-read at this rate, so a new invitation is found. */
const IDLE_POLL_MS = 15_000;
/** §5: a failed trust re-read is retried on its own at most this many times. */
const MAX_TRUST_ATTEMPTS = 3;

const systemTimers: DirectedTimers = {
  setTimeout: (handler, ms) => setTimeout(handler, ms),
  clearTimeout: (handle) => { clearTimeout(handle as ReturnType<typeof setTimeout>); },
};

/** Waiting for peer → code ready → confirming on Host are the only live phases (§5). */
const LIVE_PHASES: readonly string[] = ["waiting", "ready", "confirming"];

/**
 * §5: only these phases may show a code or offer accept / decline / cancel. A
 * redeemed `confirming` row is the relay's own completion window: the phone
 * waits for the Host's report and reads it, and never acts on it.
 */
const ACTIONABLE_PHASES: readonly string[] = ["waiting", "ready"];

export function isLiveRequest(request: DirectedRequest): boolean {
  return LIVE_PHASES.includes(request.phase);
}

export function isActionableRequest(request: DirectedRequest): boolean {
  return ACTIONABLE_PHASES.includes(request.phase);
}

function deadlineOf(request: DirectedRequest): number {
  const deadline = Date.parse(request.expiresAt);
  return Number.isFinite(deadline) ? deadline : Number.POSITIVE_INFINITY;
}

export class DirectedPairing {
  private owner: Owner | null = null;
  private active = false;
  private revision = 0;
  private requests: readonly DirectedRequest[] = [];
  private code: DirectedCodeView | null = null;
  private busy = false;
  private failureKey: string | null = null;
  private stale = false;
  private loaded = false;
  private granted: DirectedRequest | null = null;
  /** §5: an unknown or unsupported relay is never polled on a timer. */
  private supported = false;
  /**
   * §5: the deadline of every row whose single last read was already issued. A
   * row is settled by id *and* deadline, so the same id coming back with a new
   * deadline (the relay's completion window) is polled and read again.
   */
  private readonly settled = new Map<string, string>();
  /** §5: the grant whose trust re-read already succeeded; never read again. */
  private trustRead: string | null = null;
  /** §5: a grant whose trust re-read failed and is still owed one. */
  private trustOwed: { readonly id: string; readonly attempts: number } | null = null;
  private trustTimer: unknown = null;
  private trustBusy = false;
  private pollDelay: number;
  private poll: unknown = null;
  private expiry: unknown = null;
  private inFlight: Promise<void> | null = null;
  /** §5: bumped by every refresh, so a superseded fetch is never applied. */
  private refreshTicket = 0;

  constructor(
    private readonly service: Service,
    private readonly publish: (view: DirectedView) => void,
    private readonly options: DirectedOptions = {},
  ) {
    this.pollDelay = options.pollMs ?? POLL_MS;
  }

  private get now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private get timers(): DirectedTimers {
    return this.options.timers ?? systemTimers;
  }

  /**
   * The account identity this inbox belongs to. A sign-out, another account or
   * a changed state discards every row and the code immediately (§3, §6).
   */
  update(next: Owner | null): void {
    const owner = next !== null && next.state !== "signedOut" ? next : null;
    if (
      this.owner?.accountId === owner?.accountId &&
      this.owner?.deviceId === owner?.deviceId &&
      this.owner?.state === owner?.state
    ) return;
    this.reset();
    this.owner = owner;
    this.emit();
    if (owner !== null && this.active && this.supported) void this.refresh();
  }

  setActive(active: boolean): void {
    if (this.active === active) return;
    this.active = active;
    this.revision++;
    this.stopTimers();
    // §5: the background owns no retry; an owed trust read waits for the
    // foreground instead of running behind the user's back.
    this.clearTrustTimer();
    this.trustBusy = false;
    // §5: backgrounding hides the code and stops the local timers; the
    // non-secret pending rows stay so the tab can still say what is waiting.
    if (!active) {
      this.code = null;
      this.busy = false;
      this.emit();
      return;
    }
    // Returning refreshes the request; it never silently mints a replacement.
    if (this.supported) void this.refresh();
    this.armTrustRetry();
  }

  /**
   * §5: what the relay advertises. An unknown or unsupported relay is never
   * polled on a timer and never read on its own; an explicit refresh from the
   * screen still works, so nothing here hides a real answer.
   */
  setSupported(supported: boolean): void {
    if (this.supported === supported) return;
    this.supported = supported;
    if (!supported) {
      this.stopTimers();
      this.clearTrustTimer();
      return;
    }
    if (this.owner !== null && this.active) void this.refresh();
    this.armTrustRetry();
  }

  dispose(): void {
    this.reset();
    this.owner = null;
    this.emit();
  }

  async refresh(options: { readonly explicit?: boolean } = {}): Promise<void> {
    if (this.owner === null || !this.active) return;
    const revision = this.revision;
    const ticket = ++this.refreshTicket;
    const run = async (): Promise<void> => {
      if (ticket !== this.refreshTicket || revision !== this.revision || this.owner === null || !this.active) return;
      try {
        const listed = await this.service.listDirectedRequests();
        if (revision !== this.revision || ticket !== this.refreshTicket) return;
        // Terminal outcomes are read before their rows are pruned (§5).
        this.absorb(listed);
        this.requests = this.prune(listed);
        this.loaded = true;
        this.stale = false;
        if (this.failureKey === "mobile.devices.loadFailed") this.failureKey = null;
        this.pollDelay = this.options.pollMs ?? POLL_MS;
        this.syncCode();
        // §5: an explicit read also owes the trust read that failed before.
        // Only the read is repeated; no authorization is replayed.
        if (
          options.explicit === true &&
          this.trustOwed !== null &&
          !this.trustBusy &&
          this.trustRead !== this.trustOwed.id
        ) {
          void this.readTrust(this.trustOwed.id);
        }
      } catch {
        if (revision !== this.revision || ticket !== this.refreshTicket) return;
        // §3: an incomplete fetch is not an empty account. Keep a previously
        // verified list for the same account, mark it stale and pause actions.
        this.stale = true;
        this.failureKey = "mobile.devices.loadFailed";
        this.pollDelay = Math.min(this.pollDelay * 2, this.options.maxPollMs ?? MAX_POLL_MS);
      }
      this.emit();
      this.schedule();
    };
    // §5: a caller that asks for a refresh is never answered with a fetch that
    // started before it asked. A newer refresh supersedes whatever is still in
    // flight, so a poll and a focus refresh cannot hand out an old list.
    const previous = this.inFlight ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(run);
    this.inFlight = next;
    try {
      await next;
    } finally {
      if (this.inFlight === next) this.inFlight = null;
    }
  }

  /** The phone asks one named computer for access; it is always the controller. */
  async start(peerDeviceId: string): Promise<void> {
    if (this.owner === null) return;
    // §3: never start from a list whose last refresh failed.
    if (this.stale) {
      this.failureKey = "mobile.devices.loadFailed";
      this.emit();
      return;
    }
    // §5: one live code per controller; another computer needs the first
    // attempt cancelled first. Concurrent starts for the same pair are the
    // relay's own idempotent case and are passed through.
    const blocking = this.requests.find((request) => isLiveRequest(request) && request.hostDeviceId !== peerDeviceId);
    if (blocking !== undefined) {
      this.failureKey = "mobile.devices.pairingBusy";
      this.emit();
      return;
    }
    const revision = this.revision;
    this.busy = true;
    this.failureKey = null;
    this.emit();
    try {
      const result = await this.service.startDirectedPairing({ peerDeviceId, role: "controller" });
      if (revision !== this.revision) return;
      this.adopt(result);
    } catch {
      if (revision === this.revision) this.failureKey = "mobile.devices.pairingFailed";
    } finally {
      if (revision === this.revision) {
        this.busy = false;
        this.emit();
        this.schedule();
      }
    }
  }

  async respond(id: string, action: DirectedAction): Promise<void> {
    if (this.owner === null) return;
    // §3: a stale list is a previously verified one, not a current one, so an
    // answer built on it could name a request that is already gone.
    if (this.stale) {
      this.failureKey = "mobile.devices.loadFailed";
      this.emit();
      return;
    }
    const revision = this.revision;
    this.busy = true;
    this.failureKey = null;
    this.emit();
    try {
      const result = await this.service.respondDirectedPairing({ id, action });
      if (revision !== this.revision) return;
      this.adopt(result);
      // Decline, cancel and expiry grant nothing and must not leave a code.
      if (action !== "accept" && this.code?.requestId === id) this.code = null;
    } catch {
      if (revision === this.revision) this.failureKey = "mobile.devices.pairingFailed";
    } finally {
      if (revision === this.revision) {
        this.busy = false;
        this.emit();
        this.schedule();
      }
    }
  }

  private adopt(result: DirectedResult): void {
    const request = result.request;
    // §5: a grant is a hint, not a session; the screen offers the next safe step.
    if (request.phase === "granted") {
      this.noteGrant(request);
    } else if (request.phase === "failed") {
      this.failureKey = "mobile.devices.pairingFailed";
    }
    const live = isLiveRequest(request) && deadlineOf(request) > this.now;
    const others = this.requests.filter((entry) => entry.id !== request.id);
    this.requests = live ? [...others, request] : others;
    // Leading zeros are part of the code: it stays a string, never a number.
    // §5: a redeemed `confirming` row shows no code and offers no action.
    if (typeof result.code === "string" && /^\d{6}$/.test(result.code) && live && isActionableRequest(request)) {
      this.code = { requestId: request.id, code: result.code, expiresAt: request.expiresAt };
    } else if (this.code?.requestId === request.id) {
      this.code = null;
    }
  }

  /**
   * §5: a polled outcome is a hint, not a session, and the terminal rows are
   * pruned right after this. A grant therefore asks the owner to re-read its
   * own trust, and a reported failure is shown instead of vanishing with the
   * row.
   */
  private absorb(listed: readonly DirectedRequest[]): void {
    for (const request of listed) {
      if (request.phase === "granted") {
        this.noteGrant(request);
      } else if (request.phase === "failed") {
        this.failureKey = "mobile.devices.pairingFailed";
      }
    }
  }

  /**
   * §5: seeing a grant and trusting it are two different facts. The row is
   * recorded at once, while the trust re-read stays owed until it succeeds, so
   * a transient failure is retried a bounded number of times instead of being
   * swallowed. Only the read is ever repeated — no authorization is replayed.
   */
  private noteGrant(request: DirectedRequest): void {
    this.granted = request;
    if (this.trustRead === request.id) return;
    // An owed read is retried by its own timer or by an explicit refresh; a
    // polled list must never turn a failure into an unbounded retry loop.
    if (this.trustOwed?.id === request.id) return;
    this.trustOwed = { id: request.id, attempts: 0 };
    if (this.trustBusy || this.owner === null || !this.active) return;
    void this.readTrust(request.id);
  }

  private async readTrust(id: string): Promise<void> {
    const revision = this.revision;
    this.trustBusy = true;
    try {
      await this.options.refreshTrust?.();
      if (revision !== this.revision) return;
      this.trustRead = id;
      this.trustOwed = null;
      this.clearTrustTimer();
    } catch {
      if (revision !== this.revision) return;
      const attempts = (this.trustOwed?.id === id ? this.trustOwed.attempts : 0) + 1;
      this.trustOwed = { id, attempts };
      this.armTrustRetry();
    } finally {
      if (revision === this.revision) {
        this.trustBusy = false;
        this.emit();
      }
    }
  }

  /** Bounded: the automatic retries stop at `MAX_TRUST_ATTEMPTS`. */
  private armTrustRetry(): void {
    this.clearTrustTimer();
    const owed = this.trustOwed;
    if (owed === null || owed.attempts >= MAX_TRUST_ATTEMPTS) return;
    if (this.owner === null || !this.active || !this.supported) return;
    const delay = Math.min(
      (this.options.pollMs ?? POLL_MS) * owed.attempts,
      this.options.maxPollMs ?? MAX_POLL_MS,
    );
    this.trustTimer = this.timers.setTimeout(() => {
      this.trustTimer = null;
      const pending = this.trustOwed;
      if (pending === null || this.trustBusy || this.trustRead === pending.id) return;
      void this.readTrust(pending.id);
    }, delay);
  }

  private clearTrustTimer(): void {
    if (this.trustTimer !== null) this.timers.clearTimeout(this.trustTimer);
    this.trustTimer = null;
  }

  /** A settled row is one whose own deadline already issued its single last read. */
  private isSettled(request: DirectedRequest): boolean {
    return this.settled.get(request.id) === request.expiresAt;
  }

  private prune(listed: readonly DirectedRequest[]): readonly DirectedRequest[] {
    const now = this.now;
    return listed.filter((request) => isLiveRequest(request) && deadlineOf(request) > now);
  }

  /** §5: a code belongs to exactly one actionable row; anything else hides it. */
  private syncCode(): void {
    if (this.code === null) return;
    const owner = this.requests.find((request) => request.id === this.code?.requestId);
    if (owner === undefined || !isActionableRequest(owner)) this.code = null;
  }

  /**
   * §5: one timer pair, never two. An empty inbox is still re-read — slowly —
   * so a new invitation from a computer is found without the user pulling; a
   * live request polls at the fast rate, and a failed fetch backs off within
   * `maxPollMs`. A deadline whose last read was already issued is not armed
   * again.
   */
  private schedule(): void {
    this.stopTimers();
    if (this.owner === null || !this.active || !this.supported) return;
    const live = this.requests.filter((request) => isLiveRequest(request) && !this.isSettled(request));
    const now = this.now;
    const deadlines = live.map(deadlineOf).filter((deadline) => Number.isFinite(deadline));
    if (deadlines.length > 0) {
      const earliest = Math.min(...deadlines);
      this.expiry = this.timers.setTimeout(() => { this.expire(); }, Math.max(0, earliest - now));
    }
    const idle = Math.max(this.pollDelay, this.options.idlePollMs ?? IDLE_POLL_MS);
    this.poll = this.timers.setTimeout(() => { void this.refresh(); }, live.length > 0 ? this.pollDelay : idle);
  }

  /**
   * The relay deadline passed while the app is open: the row, its code and its
   * buttons go at once, and exactly one last read is issued for this identity,
   * in the foreground and for this generation. The relay keeps a completion
   * window for a redeemed `confirming` row, so a grant the Host reported a
   * second before the deadline is still seen; `settled` keeps that read from
   * ever repeating, and a superseded fetch is dropped by `refresh`.
   */
  private expire(): void {
    this.expiry = null;
    const now = this.now;
    const expired = this.requests.filter((request) => deadlineOf(request) <= now);
    for (const request of expired) this.settled.set(request.id, request.expiresAt);
    this.requests = this.prune(this.requests);
    this.syncCode();
    // A poll that is already armed must not race the last read.
    this.stopTimers();
    this.emit();
    if (expired.length === 0) {
      this.schedule();
      return;
    }
    void this.refresh();
  }

  private stopTimers(): void {
    if (this.expiry !== null) this.timers.clearTimeout(this.expiry);
    if (this.poll !== null) this.timers.clearTimeout(this.poll);
    this.expiry = null;
    this.poll = null;
  }

  private reset(): void {
    this.revision++;
    this.stopTimers();
    this.requests = [];
    this.code = null;
    this.busy = false;
    this.failureKey = null;
    this.stale = false;
    this.loaded = false;
    this.granted = null;
    this.settled.clear();
    // §5: a new identity owes nothing of the previous one.
    this.trustRead = null;
    this.trustOwed = null;
    this.trustBusy = false;
    this.clearTrustTimer();
    this.pollDelay = this.options.pollMs ?? POLL_MS;
  }

  private emit(): void {
    this.publish({
      requests: this.requests,
      code: this.code,
      busy: this.busy,
      failureKey: this.failureKey,
      stale: this.stale,
      loaded: this.loaded,
      granted: this.granted,
    });
  }
}
