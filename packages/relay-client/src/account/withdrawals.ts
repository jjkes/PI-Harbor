import * as Value from "typebox/value";
import type { CryptoProvider } from "../protocol/crypto.js";
import { encodeBase64Url } from "../protocol/encoding.js";
import { AccountStateError, RelayError } from "./errors.js";
import {
  type AccountDocument,
  type AccountDocuments,
  MAX_WITHDRAWAL_RECEIPTS,
  SerialQueue,
  WithdrawalReceiptSchema,
  type WithdrawalState,
} from "./store.js";

export type Withdrawal = WithdrawalState["pending"][number];
export type WithdrawalReason = Withdrawal["reason"];
type Scope = Pick<WithdrawalState, "accountId" | "genesisHash" | "localDeviceId">;

function scopeOf(document: AccountDocument | null): Scope | null {
  if (!document?.accountId || !document.genesisHash || !document.identity) return null;
  return { accountId: document.accountId, genesisHash: document.genesisHash, localDeviceId: document.identity.deviceId };
}

function matches(scope: Scope, other: Scope | null): boolean {
  return scope.accountId === other?.accountId && scope.genesisHash === other.genesisHash &&
    scope.localDeviceId === other.localDeviceId;
}

function scopedState(document: AccountDocument | null, scope: Scope): WithdrawalState {
  if (!matches(scope, scopeOf(document))) throw new AccountStateError("withdrawal", "scope changed");
  return document?.withdrawals?.find((state) => matches(scope, state)) ?? { ...scope, pending: [], received: [] };
}

/** The sender keeps a bye until its matching ack. The receiver persists cancellation before acknowledging it. */
export class Withdrawals {
  private readonly deliveries = new SerialQueue();

  constructor(
    private readonly documents: AccountDocuments,
    private readonly crypto: CryptoProvider,
    private readonly now: () => number,
  ) {}

  list(): readonly Withdrawal[] {
    const document = this.documents.current();
    const scope = scopeOf(document);
    return scope ? scopedState(document, scope).pending.map((item) => ({ ...item })) : [];
  }

  async enqueue(targets: readonly string[], reason: WithdrawalReason): Promise<void> {
    const missing = new Set(targets);
    if (!missing.size) return;
    const scope = scopeOf(this.documents.current());
    if (!scope) throw new AccountStateError("enqueue withdrawal", "missing scope");
    await this.update(scope, (state) => {
      for (const item of state.pending) missing.delete(item.targetDeviceId);
      if (!missing.size) return state;
      const createdAt = new Date(this.now()).toISOString();
      const added = Array.from(missing, (targetDeviceId) => ({
        withdrawalId: encodeBase64Url(this.crypto.randomBytes(16)), targetDeviceId, reason, createdAt, attempts: 0,
      }));
      return { ...state, pending: [...state.pending, ...added] };
    });
  }

  async attempt(target: string, id: string): Promise<boolean> {
    return this.changePending(target, id, (item) => ({ ...item, attempts: item.attempts + 1 }));
  }

  async ack(target: string, id: string): Promise<void> {
    await this.changePending(target, id, () => null);
  }

  async receive(
    subject: string,
    id: string,
    onWithdrawal: ((subject: string) => Promise<void>) | undefined,
  ): Promise<void> {
    const scope = scopeOf(this.documents.current());
    if (!scope || !onWithdrawal) throw new AccountStateError("receive withdrawal", "cancellation unavailable");
    const prefix = `relay:${scope.accountId}:`;
    const receipt = { deviceId: subject.slice(prefix.length), withdrawalId: id };
    if (!subject.startsWith(prefix) || !Value.Check(WithdrawalReceiptSchema, receipt)) {
      throw new RelayError({ code: "RELAY_BAD_REQUEST", message: "invalid withdrawal subject or id" });
    }

    // Wait behind earlier document writes, but never hold the document writer across the Host callback.
    await this.deliveries.run(async () => {
      const state = scopedState(await this.documents.load(), scope);
      if (state.received.some((item) => item.deviceId === receipt.deviceId && item.withdrawalId === id)) return;
      await onWithdrawal(subject);
      await this.update(scope, (latest) => ({
        ...latest,
        received: [...latest.received, receipt].slice(-MAX_WITHDRAWAL_RECEIPTS),
      }));
    });
  }

  private async changePending(target: string, id: string, change: (item: Withdrawal) => Withdrawal | null): Promise<boolean> {
    const document = this.documents.current();
    const scope = scopeOf(document);
    const match = (item: Withdrawal) => item.targetDeviceId === target && item.withdrawalId === id;
    if (!scope || !scopedState(document, scope).pending.some(match)) return false;
    let found = false;
    await this.update(scope, (state) => {
      const item = state.pending.find(match);
      if (!item) return state;
      found = true;
      const next = change(item);
      return { ...state, pending: state.pending.flatMap((entry) => entry === item ? next ?? [] : entry) };
    });
    return found;
  }

  private async update(scope: Scope, change: (state: WithdrawalState) => WithdrawalState): Promise<void> {
    await this.documents.update((document) => {
      const state = scopedState(document, scope);
      const next = change(state);
      if (next === state) return document;
      const withdrawals = (document.withdrawals ?? []).filter((other) => !matches(scope, other));
      if (next.pending.length || next.received.length) withdrawals.push(next);
      return { ...document, withdrawals };
    });
  }
}
