import { Type } from "typebox";
import * as Value from "typebox/value";
import { RelayError } from "../account/errors.js";
import type { DeviceLink, LinkRouteFrame, LinkRoutePurpose, LinkTimerPort, TimerHandle } from "../account/link.js";
import type { Withdrawal, Withdrawals } from "../account/withdrawals.js";
import type { CryptoProvider } from "../protocol/crypto.js";
import { decodeBase64Url, encodeBase64Url } from "../protocol/encoding.js";
import { canonicalJson } from "../protocol/jcs.js";
import type { TrustState } from "../protocol/ledger-fold.js";
import { initiateNoise, respondNoise, type NoiseCipher } from "./noise.js";
import { decode } from "./records.js";
import { RouteTransport, type RelayHostAccept, type RelayTransportConnection } from "./transport.js";
import { WithdrawalRoute } from "./withdrawal-route.js";

const utf8 = new TextEncoder();
const strict = { additionalProperties: false };
const handshake = Type.Object({
  v: Type.Literal(1),
  purpose: Type.Union([Type.Literal("racp"), Type.Literal("withdrawal")]),
  client: Type.Object({ version: Type.String({ minLength: 1, maxLength: 64 }) }, strict),
  ledger: Type.Object({
    seq: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
    headHash: Type.String({ minLength: 43, maxLength: 43 }),
  }, strict),
}, strict);

function failure(code: string): RelayError {
  return new RelayError({ code, message: "relay route unavailable" });
}

function prologue(account: string, initiator: string, responder: string, routeId: string): Uint8Array {
  return utf8.encode(canonicalJson({ protocol: "pi-relay.e2e.v1", account, initiator, responder, routeId }));
}

function payload(trust: TrustState, purpose: LinkRoutePurpose): Uint8Array {
  return utf8.encode(canonicalJson({
    v: 1, purpose, client: { version: "1" }, ledger: { seq: trust.headSeq, headHash: trust.headHash },
  }));
}

function decodeHandshake(encoded: string): Uint8Array {
  const bytes = encoded.length <= 5462 ? decodeBase64Url(encoded) : null;
  if (!bytes || bytes.length > 4096) throw failure("E2E_HANDSHAKE_FAILED");
  return bytes;
}

interface Options {
  link: DeviceLink;
  timers: LinkTimerPort;
  crypto: CryptoProvider;
  deviceId: string;
  secret: Uint8Array;
  trust: () => TrustState | null;
  sharing: () => boolean;
  authorize: (id: string) => boolean;
  accept: RelayHostAccept | undefined;
  withdrawals: Withdrawals;
  onWithdrawal: ((subject: string) => Promise<void>) | undefined;
  hashAt: (seq: number) => string | undefined;
  onFork: () => void;
  pull: () => Promise<void>;
}

type Pending = {
  timer: TimerHandle;
  peer: string;
  purpose: LinkRoutePurpose;
  outbound?: {
    noise: ReturnType<typeof initiateNoise>;
    resolve: (route: WithdrawalRoute) => void;
    reject: (error: Error) => void;
  };
};

/** One owner per authenticated DeviceLink. A route close invalidates every pending continuation. */
export class RelayChannels {
  private readonly pending = new Map<string, Pending>();
  private readonly active = new Map<string, WithdrawalRoute>();
  private readonly retries = new Map<string, TimerHandle>();
  private readonly delivering = new Set<string>();
  private ready = false;
  private generation = 0;

  constructor(private readonly options: Options) {}

  reset(): void {
    this.generation++;
    this.ready = false;
    for (const timer of this.retries.values()) this.options.timers.clearTimeout(timer);
    this.retries.clear();
    this.delivering.clear();
  }

  async refresh(): Promise<void> {
    const generation = this.generation;
    await this.options.pull();
    if (generation === this.generation && this.options.link.state() === "ready") {
      this.ready = true;
      this.retryWithdrawals();
    }
  }

  hostReady(): boolean {
    return this.ready && this.options.accept !== undefined && this.options.sharing();
  }

  private target(id: string, purpose: LinkRoutePurpose): TrustState {
    const { link, trust, deviceId, sharing } = this.options;
    const state = trust();
    const descriptor = state?.devices.get(id)?.descriptor;
    if (!state || id === deviceId || !descriptor?.hostId || !descriptor.wrapPub) throw failure("PEER_UNTRUSTED");
    const presence = link.presence().get(id);
    if (!presence?.online || presence.signedOut || link.state() !== "ready") throw failure("PEER_OFFLINE");
    if ((purpose === "racp" && !sharing()) || !presence.sharing) throw failure("PEER_NOT_SHARING");
    return state;
  }

  async connect(id: string): Promise<RelayTransportConnection> {
    const route = await this.open(id, "racp");
    try {
      const item = this.options.withdrawals.list().find((entry) => entry.targetDeviceId === id);
      if (item && !await route.deliver(item)) throw failure("PEER_OFFLINE");
      this.target(id, "racp");
      if (![...this.active.values()].includes(route)) throw failure("PEER_OFFLINE");
      return route.transport;
    } catch (error) {
      route.close();
      this.retryWithdrawals();
      throw error;
    }
  }

  private async open(id: string, purpose: LinkRoutePurpose): Promise<WithdrawalRoute> {
    const { crypto, secret, deviceId, link } = this.options;
    this.target(id, purpose);
    const generation = this.generation;
    if (!this.ready) await this.refresh();
    if (!this.ready || generation !== this.generation) throw failure("PEER_OFFLINE");
    const trust = this.target(id, purpose);
    const remote = decodeBase64Url(trust.devices.get(id)?.descriptor.noisePub ?? "", 32);
    if (!remote) throw failure("PEER_UNTRUSTED");
    const routeId = encodeBase64Url(crypto.randomBytes(16));
    const noise = initiateNoise(crypto, secret, remote, prologue(trust.account, deviceId, id, routeId), payload(trust, purpose));
    return new Promise((resolve, reject) => {
      if (this.pending.has(routeId) || this.active.has(routeId)) return reject(failure("E2E_REPLAY"));
      this.begin(routeId, id, purpose, { noise, resolve, reject });
      if (!link.openRoute({ routeId, to: id, hs1: encodeBase64Url(noise.hs1), purpose })) {
        this.closed(routeId, "ROUTE_LIMIT");
      }
    });
  }

  private begin(routeId: string, peer: string, purpose: LinkRoutePurpose, outbound?: Pending["outbound"]): Pending {
    const timer = this.options.timers.setTimeout(() => {
      if (outbound) this.options.link.closeRoute(routeId, "PEER_OFFLINE");
      else this.options.link.rejectRoute(routeId, "PEER_OFFLINE");
    }, 15_000);
    const pending = { timer, peer, purpose, ...(outbound ? { outbound } : {}) };
    this.pending.set(routeId, pending);
    return pending;
  }

  private async compare(bytes: Uint8Array, routeId: string, pending: Pending): Promise<TrustState> {
    const body: unknown = JSON.parse(decode(bytes));
    if (!Value.Check(handshake, body) || body.purpose !== pending.purpose || !decodeBase64Url(body.ledger.headHash, 32)) {
      throw failure("E2E_HANDSHAKE_FAILED");
    }
    const { seq, headHash } = body.ledger;
    const { trust, hashAt, onFork } = this.options;
    if (seq > (trust()?.headSeq ?? -1)) await this.refresh();
    if (this.pending.get(routeId) !== pending) throw failure("PEER_OFFLINE");
    const state = trust();
    if (!state?.devices.has(pending.peer)) throw failure("PEER_UNTRUSTED");
    if (seq > state.headSeq) throw failure("LEDGER_STALE");
    const local = seq === state.headSeq ? state.headHash : hashAt(seq);
    if (!local) throw failure("LEDGER_STALE");
    if (local !== headHash) {
      onFork();
      throw failure("LEDGER_FORK");
    }
    return state;
  }

  frame(frame: LinkRouteFrame): void {
    const { routeId } = frame;
    const { link } = this.options;
    if (frame.type === "route.credit") {
      this.active.get(routeId)?.transport.records.credit(frame.bytes);
      return;
    }
    if (frame.type !== "route.incoming" && frame.type !== "route.accept") return;
    const inbound = frame.type === "route.incoming";
    const pending = inbound ? this.begin(routeId, frame.from, frame.purpose ?? "racp") : this.pending.get(routeId);
    if (!pending) return;
    const opening = inbound ? this.incoming(frame, pending) : this.accepted(frame, pending);
    void opening.catch((error: unknown) => {
      if (this.pending.get(routeId) !== pending) return;
      const code = error instanceof RelayError ? error.code : "E2E_HANDSHAKE_FAILED";
      if (inbound) link.rejectRoute(routeId, code);
      else link.closeRoute(routeId, code);
    });
  }

  private async incoming(frame: Extract<LinkRouteFrame, { type: "route.incoming" }>, pending: Pending): Promise<void> {
    const { routeId, from } = frame;
    const { deviceId, crypto, secret, authorize, accept, link } = this.options;
    if (!accept || !this.hostReady()) throw failure("PEER_NOT_SHARING");
    const trust = this.options.trust();
    if (!trust || !authorize(from)) throw failure("PEER_UNTRUSTED");
    const noise = respondNoise(crypto, secret, prologue(trust.account, from, deviceId, routeId), decodeHandshake(frame.hs1));
    // `from` only chooses a candidate. The static key proved by IK must match
    // that exact signed device, including after an asynchronous ledger pull.
    const remoteKey = encodeBase64Url(noise.remotePublic);
    if (trust.devices.get(from)?.descriptor.noisePub !== remoteKey) throw failure("PEER_UNTRUSTED");
    await this.compare(noise.payload, routeId, pending);
    if (this.pending.get(routeId) !== pending) return;
    const current = this.options.trust();
    const hostId = current?.devices.get(deviceId)?.descriptor.hostId;
    if (!current || !hostId || !this.hostReady() || !authorize(from) || current.devices.get(from)?.descriptor.noisePub !== remoteKey) {
      throw failure("PEER_UNTRUSTED");
    }
    const { hs2, cipher } = noise.finish(payload(current, pending.purpose));
    if (!link.acceptRoute(routeId, encodeBase64Url(hs2))) throw failure("PEER_OFFLINE");
    if (this.pending.get(routeId) !== pending) return;
    const { transport } = this.activate(routeId, pending, cipher, `relay:${current.account}:${from}`);
    if (pending.purpose === "withdrawal") return;
    try {
      accept({ accountId: current.account, deviceId: from, hostId, routeId }, transport);
    } catch {
      transport.close(1011);
    }
  }

  private async accepted(frame: Extract<LinkRouteFrame, { type: "route.accept" }>, pending: Pending): Promise<void> {
    const { routeId } = frame;
    if (!pending.outbound) throw failure("E2E_REPLAY");
    const { payload: bytes, cipher } = pending.outbound.noise.finish(decodeHandshake(frame.hs2));
    await this.compare(bytes, routeId, pending);
    if (this.pending.get(routeId) !== pending) return;
    this.target(pending.peer, pending.purpose);
    pending.outbound.resolve(this.activate(routeId, pending, cipher, null));
  }

  private activate(routeId: string, pending: Pending, cipher: NoiseCipher, subject: string | null): WithdrawalRoute {
    const { timers, link } = this.options;
    const controlOnly = pending.purpose === "withdrawal";
    const transport = new RouteTransport(cipher, timers, link, routeId, {
      controlOnly,
      onControl: (record) => route.control(record),
    });
    const route = new WithdrawalRoute(this.options, routeId, pending.peer, subject, controlOnly, transport);
    timers.clearTimeout(pending.timer);
    this.pending.delete(routeId);
    this.active.set(routeId, route);
    return route;
  }

  data(routeId: string, bytes: Uint8Array): void {
    const route = this.active.get(routeId);
    if (!route) this.options.link.closeRoute(routeId, "E2E_RECORD_INVALID");
    else route.transport.records.receive(bytes);
  }

  revalidate(): void {
    const { link } = this.options;
    link.revalidateInboundControl();
    for (const route of link.routes()) {
      if (route.direction !== "outbound") {
        if (route.purpose === "withdrawal" && (!this.hostReady() || !this.options.authorize(route.peerDeviceId))) {
          link.closeRoute(route.routeId, "PEER_UNTRUSTED");
        }
        continue;
      }
      try {
        this.target(route.peerDeviceId, route.purpose);
      } catch (error) {
        link.closeRoute(route.routeId, error instanceof RelayError ? error.code : "PEER_UNTRUSTED");
      }
    }
    this.retryWithdrawals();
  }

  /** A live ordinary route gets first refusal; never await an offline Host. */
  async withdrawExisting(): Promise<void> {
    const routes = new Map<string, WithdrawalRoute>();
    for (const route of this.options.link.routes()) {
      if (route.direction !== "outbound" || route.purpose !== "racp") continue;
      const active = this.active.get(route.routeId);
      if (active) routes.set(route.peerDeviceId, active);
    }
    await Promise.all(this.options.withdrawals.list().map(async (item) => {
      const route = routes.get(item.targetDeviceId);
      if (route) await this.deliver(item, route);
    }));
  }

  private retryWithdrawals(): void {
    if (!this.ready) return;
    const { link, withdrawals } = this.options;
    for (const item of withdrawals.list()) {
      const id = item.targetDeviceId;
      if (this.delivering.has(id) || this.retries.has(id)) continue;
      const presence = link.presence().get(id);
      if (!presence?.online || !presence.sharing || presence.signedOut || !this.options.trust()?.devices.has(id)) continue;
      if (link.routes().some((route) => route.direction === "outbound" && route.peerDeviceId === id)) continue;
      void this.deliver(item);
    }
  }

  private async deliver(item: Withdrawal, existing?: WithdrawalRoute): Promise<void> {
    const id = item.targetDeviceId;
    if (this.delivering.has(id)) return;
    const generation = this.generation;
    this.delivering.add(id);
    let route = existing;
    let delivered = false;
    try {
      if (!route) {
        // A rejected handshake is a delivery attempt even if no encrypted bye could be sent.
        if (!await this.options.withdrawals.attempt(id, item.withdrawalId)) {
          delivered = true;
          return;
        }
        if (generation !== this.generation) return;
        route = await this.open(id, "withdrawal");
      }
      delivered = await route.deliver(item);
    } catch {
      // The persistent outbox survives a failed handshake or local write.
      delivered = false;
    } finally {
      route?.close();
      if (generation === this.generation) {
        this.delivering.delete(id);
        if (!delivered && !this.retries.has(id)) {
          this.retries.set(id, this.options.timers.setTimeout(() => {
            this.retries.delete(id);
            this.retryWithdrawals();
          }, this.options.link.nextBackoffDelay(item.attempts)));
        }
      }
    }
  }

  closed(id: string, reason: string): void {
    const pending = this.pending.get(id);
    if (pending) {
      this.pending.delete(id);
      this.options.timers.clearTimeout(pending.timer);
      pending.outbound?.reject(failure(reason));
    }
    const transport = this.active.get(id);
    this.active.delete(id);
    transport?.ended(reason);
  }
}
