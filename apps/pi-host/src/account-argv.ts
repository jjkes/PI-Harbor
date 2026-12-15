/*
 * Positional parsing for `pi-host account ...` (detailed design §5.10, P6).
 *
 * Pure and dependency-free so `cli.ts` can recognise the branch before loading
 * relay-client, and so every command shape is testable without a relay or a
 * host-core process.
 */

export type AccountCliErrorCode =
  | "INVALID_ARGUMENT"
  | "PASSWORD_REQUIRED"
  | "RELAY_ORIGIN_REQUIRED"
  | "HOST_CORE_NOT_FOUND"
  | "HOST_UNAVAILABLE"
  | "ACCOUNT_STATE"
  | "PAIR_NOT_ACCEPTED"
  | "LOGOUT_INCOMPLETE"
  | "INTERNAL"
  | string;

/** A failure this CLI names itself; the code reaches stderr verbatim. */
export class AccountCliError extends Error {
  readonly code: AccountCliErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(code: AccountCliErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "AccountCliError";
    this.code = code;
    this.details = details;
  }
}

export type AccountGlobalOptions = {
  readonly dataDir: string | null;
  readonly relay: string | null;
  readonly hostCore: string | null;
  readonly deviceLabel: string | null;
};

export type AccountInvocation =
  | { readonly kind: "help" }
  | {
      readonly kind: "login";
      readonly email: string;
      readonly setupCode: string | null;
      readonly passwordStdin: boolean;
      readonly options: AccountGlobalOptions;
    }
  | { readonly kind: "logout"; readonly options: AccountGlobalOptions }
  | { readonly kind: "status"; readonly waitMs: number | null; readonly options: AccountGlobalOptions }
  | { readonly kind: "pair"; readonly code: string; readonly waitMs: number | null; readonly options: AccountGlobalOptions }
  | { readonly kind: "share"; readonly enabled: boolean; readonly options: AccountGlobalOptions }
  | { readonly kind: "devices"; readonly waitMs: number | null; readonly options: AccountGlobalOptions };

const VALUE_FLAGS = new Set(["data-dir", "relay", "host-core", "label", "setup-code", "code", "wait-ms"]);
const BOOLEAN_FLAGS = new Set(["password-stdin", "help"]);
const COMMANDS = new Set(["login", "logout", "status", "pair", "share", "devices"]);

/** Flags each command accepts, beyond the global ones. */
const COMMAND_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  login: new Set(["setup-code", "password-stdin"]),
  logout: new Set(),
  status: new Set(["wait-ms"]),
  pair: new Set(["code", "wait-ms"]),
  share: new Set(),
  devices: new Set(["wait-ms"]),
};

const GLOBAL_FLAGS = new Set(["data-dir", "relay", "host-core", "label", "help"]);

function flagName(token: string): string {
  const body = token.startsWith("--") ? token.slice(2) : token;
  const eq = body.indexOf("=");
  return eq < 0 ? body : body.slice(0, eq);
}

/**
 * Returns the `account` subcommand's own argv when `pi-host <argv>` targets it,
 * `null` otherwise. `--data-dir <dir> account status` and
 * `account --data-dir <dir> status` are both accepted; the normal host start
 * path never sees the `account` branch.
 */
export function accountInvocationArgv(argv: readonly string[]): string[] | null {
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token.startsWith("--")) {
      // Skip the value of a "--flag value" pair so a data directory literally
      // named `account` is never mistaken for the subcommand.
      if (!token.includes("=") && VALUE_FLAGS.has(flagName(token))) index += 1;
      continue;
    }
    if (token === "account") return [...argv.slice(0, index), ...argv.slice(index + 1)];
    return null;
  }
  return null;
}

export function parseAccountCommand(argv: readonly string[]): AccountInvocation {
  const flags = new Map<string, string | true>();
  const positionals: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }
    const name = flagName(token);
    if (name.length === 0) throw new AccountCliError("INVALID_ARGUMENT", "empty option name");
    const eq = token.indexOf("=");
    if (eq >= 0) {
      if (BOOLEAN_FLAGS.has(name)) throw new AccountCliError("INVALID_ARGUMENT", `option --${name} takes no value`);
      if (!VALUE_FLAGS.has(name)) throw new AccountCliError("INVALID_ARGUMENT", `unknown option --${name}`);
      flags.set(name, token.slice(eq + 1));
      continue;
    }
    if (BOOLEAN_FLAGS.has(name)) {
      flags.set(name, true);
      continue;
    }
    if (!VALUE_FLAGS.has(name)) throw new AccountCliError("INVALID_ARGUMENT", `unknown option --${name}`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new AccountCliError("INVALID_ARGUMENT", `option --${name} needs a value`);
    }
    flags.set(name, value);
    index += 1;
  }

  if (flags.has("help")) return { kind: "help" };
  const command = positionals[0];
  if (command === undefined) {
    throw new AccountCliError("INVALID_ARGUMENT", "missing command; expected login, logout, status, pair, share, or devices");
  }
  if (!COMMANDS.has(command)) {
    // Never echo the raw token: a mistyped command can be a pasted secret.
    throw new AccountCliError("INVALID_ARGUMENT", "unknown command; expected login, logout, status, pair, share, or devices");
  }
  const allowed = COMMAND_FLAGS[command]!;
  for (const name of flags.keys()) {
    if (!GLOBAL_FLAGS.has(name) && !allowed.has(name)) {
      throw new AccountCliError("INVALID_ARGUMENT", `option --${name} is not valid for ${command}`);
    }
  }
  const options: AccountGlobalOptions = {
    dataDir: optionalText(flags.get("data-dir"), "data-dir"),
    relay: optionalText(flags.get("relay"), "relay"),
    hostCore: optionalText(flags.get("host-core"), "host-core"),
    deviceLabel: optionalText(flags.get("label"), "label"),
  };
  const rest = positionals.slice(1);
  switch (command) {
    case "login": {
      if (rest.length !== 1) throw new AccountCliError("INVALID_ARGUMENT", "login takes exactly one argument: <email>");
      const email = rest[0]!.trim();
      if (email.length === 0 || email.length > 254) throw new AccountCliError("INVALID_ARGUMENT", "an email address is required");
      return {
        kind: "login",
        email,
        setupCode: optionalText(flags.get("setup-code"), "setup-code"),
        passwordStdin: flags.get("password-stdin") === true,
        options,
      };
    }
    case "logout":
      expectNoPositionals(command, rest);
      return { kind: "logout", options };
    case "status":
      expectNoPositionals(command, rest);
      return { kind: "status", waitMs: optionalWaitMs(flags.get("wait-ms")), options };
    case "pair": {
      expectNoPositionals(command, rest);
      const code = optionalText(flags.get("code"), "code");
      if (code === null) throw new AccountCliError("INVALID_ARGUMENT", "pair needs --code <code from a trusted device>");
      return { kind: "pair", code, waitMs: optionalWaitMs(flags.get("wait-ms")), options };
    }
    case "share": {
      if (rest.length !== 1 || (rest[0] !== "on" && rest[0] !== "off")) {
        throw new AccountCliError("INVALID_ARGUMENT", "share takes exactly one argument: on or off");
      }
      return { kind: "share", enabled: rest[0] === "on", options };
    }
    case "devices":
      expectNoPositionals(command, rest);
      return { kind: "devices", waitMs: optionalWaitMs(flags.get("wait-ms")), options };
    default:
      throw new AccountCliError("INVALID_ARGUMENT", "unknown command");
  }
}

function expectNoPositionals(command: string, rest: readonly string[]): void {
  if (rest.length !== 0) throw new AccountCliError("INVALID_ARGUMENT", `${command} takes no positional arguments`);
}

function optionalText(value: string | true | undefined, name: string): string | null {
  if (value === undefined) return null;
  if (value === true) throw new AccountCliError("INVALID_ARGUMENT", `option --${name} needs a value`);
  if (value.length === 0) throw new AccountCliError("INVALID_ARGUMENT", `option --${name} needs a non-empty value`);
  return value;
}

function optionalWaitMs(value: string | true | undefined): number | null {
  if (value === undefined) return null;
  if (value === true) throw new AccountCliError("INVALID_ARGUMENT", "option --wait-ms needs a value");
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new AccountCliError("INVALID_ARGUMENT", "--wait-ms must be a non-negative integer number of milliseconds");
  }
  return parsed;
}

export const ACCOUNT_USAGE = [
  "pi-host account — account, pairing, sharing and device management for a headless Host",
  "",
  "  account login <email> [--setup-code <code>] [--password-stdin] [--label <name>]",
  "  account logout",
  "  account status [--wait-ms <n>]",
  "  account pair --code <code> [--wait-ms <n>]",
  "  account share on|off",
  "  account devices [--wait-ms <n>]",
  "",
  "  --data-dir <dir>   host data directory (default $PI_HARBOR_DATA_DIR or ~/.pi-harbor)",
  "  --relay <origin>   account relay origin (default $PI_HOST_RELAY_ORIGIN)",
  "  --host-core <path> pi-harbor-host-core binary (default $PI_HOST_CORE_BIN or bundled)",
  "  --wait-ms <n>      how long to wait for the link or for pairing acceptance",
  "",
  "The password comes from --password-stdin, $PI_HOST_ACCOUNT_PASSWORD, or a hidden prompt.",
  "stdout carries one PI_HOST_ACCOUNT {json} line; errors are structured stderr with a non-zero exit code.",
  "",
].join("\n");
