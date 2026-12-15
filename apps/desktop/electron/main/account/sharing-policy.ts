import { createHash, randomUUID } from "node:crypto";
import { renameSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type AccountSnapshot, SerialQueue } from "@pi-harbor/relay-client/account";
import { type AccountSetSharingPolicyRequest, PermissionCeilingSchema } from "@pi-harbor/shared";
import Type from "typebox";
import { Check } from "typebox/value";
import { DEFAULT_SHARING_POLICY, type SharingPolicy } from "./mapping.ts";

const PolicyDocument = Type.Object({
  version: Type.Literal(1),
  scope: Type.String(),
  ceiling: PermissionCeilingSchema,
  localApprovalOnly: Type.Boolean(),
}, { additionalProperties: false });

function scopeOf(snapshot: AccountSnapshot | null): string | null {
  if (snapshot?.state !== "trusted") return null;
  const { accountId, genesisHash, deviceId, trust } = snapshot;
  if (!accountId || !genesisHash || !deviceId || trust?.account !== accountId ||
      trust.genesisHash !== genesisHash || !trust.devices.has(deviceId)) return null;
  return createHash("sha256").update(JSON.stringify([accountId, genesisHash, deviceId])).digest("hex");
}

async function readPolicy(path: string, scope: string): Promise<SharingPolicy | undefined> {
  try {
    const document: unknown = JSON.parse(await readFile(path, "utf8"));
    if (Check(PolicyDocument, document) && document.scope === scope) {
      return { ceiling: document.ceiling, localApprovalOnly: document.localApprovalOnly };
    }
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return DEFAULT_SHARING_POLICY;
  }
  process.emitWarning("Account sharing policy unavailable; relay access remains blocked");
  return undefined;
}

type Scope = { key: string; path: string; value?: SharingPolicy; loaded: Promise<void> };

/** Scope identity also fences a logout followed by a login to the identical account. */
export function createSharingPolicy(options: {
  directory: string;
  snapshot(): AccountSnapshot | null;
  publish(policy: SharingPolicy, resetHost: boolean): void;
  turns(snapshot: AccountSnapshot | null): void;
}) {
  const queue = new SerialQueue();
  let active: Scope | undefined;

  function current(scope: Scope): boolean {
    return scope === active && scope.key === scopeOf(options.snapshot());
  }

  function reset(): void {
    active = undefined;
    options.publish(DEFAULT_SHARING_POLICY, true);
    options.turns(null);
  }

  function sync(snapshot: AccountSnapshot | null): void {
    const key = scopeOf(snapshot);
    if (active && active.key !== key) reset();
    if (!key) return;
    if (active) {
      if (active.value) options.turns(snapshot);
      return;
    }
    const path = join(options.directory, `sharing-policy.v1.${key}.json`);
    const scope: Scope = {
      key, path,
      loaded: queue.run(async () => {
        if (!current(scope)) return;
        const value = await readPolicy(path, key);
        if (!value || !current(scope)) return;
        options.publish(value, false);
        if (!current(scope)) return;
        scope.value = value;
        options.turns(options.snapshot());
      }),
    };
    active = scope;
  }

  function patch({ ceiling, localApprovalOnly }: AccountSetSharingPolicyRequest): Promise<void> {
    const scope = active;
    function check() {
      if (!scope?.value || !current(scope)) {
        throw Object.assign(new Error("sharing policy is not ready for this account"), { errorCode: "CONFLICT" });
      }
      return scope;
    }
    return queue.run(async () => {
      const { path, key, value } = check();
      if (!value) return;
      const next = { ceiling: ceiling ?? value.ceiling, localApprovalOnly: localApprovalOnly ?? value.localApprovalOnly };
      if (next.ceiling === value.ceiling && next.localApprovalOnly === value.localApprovalOnly) return;
      const document = { version: 1, scope: key, ...next };
      if (!Check(PolicyDocument, document)) {
        throw Object.assign(new Error("invalid sharing policy"), { errorCode: "INVALID_PARAMS" });
      }
      const temporary = `${path}.${randomUUID()}.tmp`;
      try {
        await mkdir(options.directory, { recursive: true, mode: 0o700 });
        await writeFile(temporary, JSON.stringify(document), { flag: "wx", mode: 0o600 });
        // Do not yield between the final identity check and the atomic commit.
        const target = check();
        renameSync(temporary, path);
        target.value = next;
        options.publish(next, value.localApprovalOnly !== next.localApprovalOnly);
        if (current(target)) options.turns(options.snapshot());
      } catch {
        await rm(temporary, { force: true }).catch(() => process.emitWarning("Sharing policy cleanup failed"));
        check();
        throw Object.assign(new Error("sharing policy update failed"), { errorCode: "INTERNAL" });
      }
    });
  }

  return {
    sync, reset, patch,
    ready: () => active?.loaded,
    value: (snapshot: AccountSnapshot | null) => active && active.key === scopeOf(snapshot) ? active.value : undefined,
    drain: () => queue.run(async () => {}),
  };
}
