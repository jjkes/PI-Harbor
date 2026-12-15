import type { AccountSnapshot, DefaultAccountService } from "@pi-harbor/relay-client/account";

type Owner = Pick<AccountSnapshot, "accountId" | "deviceId" | "state">;
type Service = Pick<DefaultAccountService, "createControlCode" | "refreshControlAuthorization">;

export type ControlCodeView =
  | { kind: "idle" | "generating" | "expired" | "failed" }
  | { kind: "showing"; code: string; expiresAt: string };

const POLL_MS = 2_000;

/**
 * The explicit, unbound six-digit fallback (pairing design §5 “Use a control
 * code”). Nothing here runs on its own: an account state never issues a code,
 * a resume never mints a replacement and only a tap on the Devices screen
 * calls `generate`. The service's verified snapshot — never a code or a poll
 * result — grants access.
 */
export class ControlCodes {
  private owner: Owner | null = null;
  private active = false;
  private revision = 0;
  private generating = false;
  private expiry?: ReturnType<typeof setTimeout>;
  private poll?: ReturnType<typeof setTimeout>;
  private refresh: Promise<void> | null = null;

  constructor(
    private readonly service: Service,
    private readonly publish: (view: ControlCodeView) => void,
  ) {}

  update(next: Owner | null): void {
    if (
      this.owner?.accountId === next?.accountId &&
      this.owner?.deviceId === next?.deviceId &&
      this.owner?.state === next?.state
    ) return;
    // A new identity, a sign-out or a state change drops whatever was on screen.
    this.clear();
    this.owner = next;
  }

  setActive(active: boolean): void {
    if (this.active === active) return;
    this.active = active;
    // §5: backgrounding hides the code and stops the local timers.
    if (!active) {
      this.clear();
      return;
    }
    // Returning re-reads the authorization; it never silently mints a code.
    if (this.owner?.state === "pendingPairing") {
      void this.refreshOnce().catch(() => undefined);
    }
  }

  /** The user left the surface that shows the code (pairing design §5). */
  leaveSurface(): void {
    this.clear();
  }

  private clear(kind: "idle" | "expired" | "failed" = "idle"): void {
    this.revision++;
    this.generating = false;
    clearTimeout(this.expiry);
    clearTimeout(this.poll);
    this.publish({ kind });
  }

  async generate(checkFirst = false): Promise<void> {
    const state = this.owner?.state;
    if (!this.active || this.generating || (state !== "pendingPairing" && state !== "trusted")) return;
    this.clear();
    const revision = this.revision;
    this.generating = true;
    this.publish({ kind: "generating" });
    try {
      // Desktop may have authorized the phone while it was backgrounded.
      if (checkFirst) await this.refreshOnce();
      if (revision !== this.revision) return;
      const { code, expiresAt } = await this.service.createControlCode();
      if (revision !== this.revision) return;
      const deadline = Date.parse(expiresAt);
      if (typeof code !== "string" || !/^\d{6}$/.test(code) || !Number.isFinite(deadline)) {
        return this.clear("failed");
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return this.clear("expired");
      this.generating = false;
      this.publish({ kind: "showing", code, expiresAt });
      this.expiry = setTimeout(() => {
        if (revision === this.revision) this.clear("expired");
      }, remaining);
      if (state === "pendingPairing") this.scheduleRefresh(revision, deadline);
    } catch {
      if (revision === this.revision) this.clear("failed");
    }
  }

  private refreshOnce(): Promise<void> {
    // A previous request may still be in flight across regeneration or a brief background transition.
    this.refresh ??= this.service.refreshControlAuthorization().finally(() => {
      this.refresh = null;
    });
    return this.refresh;
  }

  private scheduleRefresh(revision: number, deadline: number): void {
    this.poll = setTimeout(async () => {
      if (revision !== this.revision) return;
      if (Date.now() >= deadline) return this.clear("expired");
      try {
        await this.refreshOnce();
        if (revision === this.revision) this.scheduleRefresh(revision, deadline);
      } catch {
        if (revision === this.revision) this.clear("failed");
      }
    }, POLL_MS);
  }
}
