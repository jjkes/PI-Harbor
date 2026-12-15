import { DefaultAccountService, type AccountServiceOptions } from "@pi-harbor/relay-client/account";
import { HostIdSchema } from "@pi-harbor/shared/relay";
import { Check } from "typebox/value";

// Same CSPRNG format as pi-host (D448), but Desktop owns a separate identity (§8.1).
const HOST_ID_BYTES = 12;

export function createDesktopAccountService(
  options: Omit<AccountServiceOptions, "hostId">,
): DefaultAccountService {
  return new DefaultAccountService({
    ...options,
    // ensureIdentity reads this only for a new device and persists it with the keys
    // before login. Existing descriptors, including a signed null, take precedence.
    get hostId(): string {
      try {
        const bytes = options.crypto.randomBytes(HOST_ID_BYTES);
        const id = `host_${Buffer.from(bytes).toString("base64url")}`;
        if (bytes.length === HOST_ID_BYTES && Check(HostIdSchema, id)) return id;
      } catch {
        // Do not pass platform error details through the account IPC boundary.
      }
      throw Object.assign(new Error("Desktop Host identity unavailable"), { errorCode: "INTERNAL" });
    },
  });
}
