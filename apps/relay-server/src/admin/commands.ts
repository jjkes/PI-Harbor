import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import {
  type ActionContext,
  type ActionResult,
  accountByEmail,
  blockDevice,
  createAccount,
  deleteAccount,
  devicesOf,
  disableAccount,
  issueSetupCode,
  resetTrust,
} from "./actions.js";

/*
 * `pi-relay-admin` (detailed design §2.10). The running service executes these
 * commands over its admin socket, so the trust cache, the long connections and
 * the routes all see the change in the same process; when no service is running
 * the CLI runs the same functions against the database with `BEGIN EXCLUSIVE`.
 * One implementation serves both paths.
 */

/** The socket file inside `RELAY_DATA_DIR` (§2.10). Mode 0600, owner only. */
export const ADMIN_SOCKET_FILE = "admin.sock";

/** Where `backup` writes, the same directory `index.ts` names `RELAY_BACKUP_DIR`. */
const BACKUP_DIR = "backups";

/** How many `backup` copies are kept (§2.10). */
export const BACKUP_KEEP = 7;

/** The commands, in the order the usage line lists them. */
export const ADMIN_COMMANDS = [
  "create-account",
  "issue-setup-code",
  "disable-account",
  "delete-account",
  "reset-trust",
  "block-device",
  "backup",
] as const;

export type AdminCommand = (typeof ADMIN_COMMANDS)[number];

const COMMAND_USAGE: Readonly<Record<AdminCommand, string>> = {
  "create-account": "create-account <email>",
  "issue-setup-code": "issue-setup-code <email>",
  "disable-account": "disable-account <email>",
  "delete-account": "delete-account <email>",
  "reset-trust": "reset-trust <email>",
  "block-device": "block-device <deviceId>",
  backup: "backup",
};

/** Printed by `pi-relay-admin --help`, and by a command with missing arguments. */
export const ADMIN_USAGE = [
  "用法：pi-relay-admin <命令>",
  "",
  ...ADMIN_COMMANDS.map((command) => `  ${COMMAND_USAGE[command]}`),
  "",
  "有服务在运行时命令经 RELAY_DATA_DIR/admin.sock 交给它执行；服务不在时直接打开数据库。",
].join("\n");

/** A device or an account an administrative command acts on. */
export interface AdminTarget {
  readonly accountId: string;
  readonly deviceId?: string;
}

/**
 * What a command tells the running service once its rows are committed. A relay
 * that is not running has nothing to tell: the CLI passes the no-op version.
 */
export interface AdminSync {
  /** The folded trust state of this account no longer names a chain (`reset-trust`). */
  readonly invalidateTrust: (accountId: string) => void;
  /** `reset-trust`, `delete-account`: close the account's links with 1001; no route is replayed. */
  readonly closeLinks: (accountId: string, reason: string) => void;
  /** `block-device`, `disable-account`: the policy path, with `code` as the error frame. */
  readonly blockLinks: (target: AdminTarget, code: string) => void;
}

/** What one command needs: the action context, the data directory and the sync hooks. */
export interface AdminContext extends ActionContext {
  readonly dataDir: string;
  readonly sync: AdminSync;
}

export interface AdminResult {
  readonly ok: boolean;
  /** What the operator reads, one line each; a freshly issued code is one of them. */
  readonly lines: readonly string[];
}

/** Whether `value` is one of this CLI's commands. */
export function isAdminCommand(value: string): value is AdminCommand {
  return (ADMIN_COMMANDS as readonly string[]).includes(value);
}

/**
 * Run one command and report what happened. Every branch either changes the
 * database through `actions.ts` or explains why it changed nothing; nothing here
 * prints a password, a token or an existing code.
 */
export function runAdminCommand(context: AdminContext, name: string, args: readonly string[]): AdminResult {
  if (!isAdminCommand(name)) {
    return { ok: false, lines: [`没有这个命令：${name || "(空)"}`, `可用命令：${ADMIN_COMMANDS.join("、")}`] };
  }
  const required = COMMAND_USAGE[name].includes("<");
  const argument = args[0]?.trim() ?? "";
  if (required && argument === "") return { ok: false, lines: [`用法：pi-relay-admin ${COMMAND_USAGE[name]}`] };
  switch (name) {
    case "create-account":
      return render(createAccount(context, argument));
    case "issue-setup-code": {
      const account = accountByEmail(context, argument);
      if (account === null) return noAccount(argument);
      // `POST /v1/auth/login` consumes a `reset` code by replacing the password.
      return render(issueSetupCode(context, account.id, "reset"));
    }
    case "disable-account": {
      const account = accountByEmail(context, argument);
      if (account === null) return noAccount(argument);
      const result = disableAccount(context, account.id);
      if (result.ok) context.sync.blockLinks({ accountId: account.id }, "RELAY_ACCOUNT_DISABLED");
      return render(result);
    }
    case "delete-account": {
      const account = accountByEmail(context, argument);
      if (account === null) return noAccount(argument);
      const result = deleteAccount(context, account.id);
      if (result.ok) closeAccountLinks(context, account.id, "the account was deleted");
      return render(result);
    }
    case "reset-trust": {
      const account = accountByEmail(context, argument);
      if (account === null) return noAccount(argument);
      const result = resetTrust(context, account.id);
      if (result.ok) closeAccountLinks(context, account.id, "the account trust was reset");
      return render(result);
    }
    case "block-device": {
      const devices = devicesOf(context, argument);
      if (devices.length === 0) return { ok: false, lines: [`没有这个设备：${argument}`] };
      const lines: string[] = [];
      let ok = true;
      for (const target of devices) {
        const result = blockDevice(context, target);
        ok = ok && result.ok;
        lines.push(result.flash);
        context.sync.blockLinks(target, "DEVICE_BLOCKED");
      }
      return { ok, lines };
    }
    case "backup":
      return { ok: true, lines: [`已备份到 ${backupRelay(context)}`] };
  }
}

/** One line for the outcome, plus the code when one was just issued. */
function render(result: ActionResult): AdminResult {
  return { ok: result.ok, lines: result.code === undefined ? [result.flash] : [result.flash, result.code] };
}

function noAccount(email: string): AdminResult {
  return { ok: false, lines: [`没有这个账号：${email}`] };
}

/** The chain is gone, so the cached folding of it is too, and its links end. */
function closeAccountLinks(context: AdminContext, accountId: string, reason: string): void {
  context.sync.invalidateTrust(accountId);
  context.sync.closeLinks(accountId, reason);
}

/**
 * `VACUUM INTO` a copy under `backups/`, keeping the newest `BACKUP_KEEP`
 * (detailed design §2.10, §2.11). `VACUUM INTO` cannot run inside a transaction,
 * so this is the one command that does not use the caller's transaction mode; it
 * is also the only admin command that writes no row of its own.
 */
export function backupRelay(context: Pick<AdminContext, "db" | "dataDir" | "now">): string {
  const dir = join(context.dataDir, BACKUP_DIR);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // ISO time with the separators spelled out: a file name an operator can read
  // and sort, with no `:` for the filesystems that dislike it.
  const stamp = new Date(context.now()).toISOString().replace(/[:.]/g, "-");
  let path = join(dir, `relay-${stamp}.sqlite`);
  for (let attempt = 2; existsSync(path); attempt += 1) path = join(dir, `relay-${stamp}.${attempt}.sqlite`);
  context.db.connection.prepare("VACUUM INTO ?").run(path);
  keepNewest(dir, BACKUP_KEEP);
  return path;
}

function keepNewest(dir: string, keep: number): void {
  const copies = readdirSync(dir)
    .filter((name) => name.startsWith("relay-") && name.endsWith(".sqlite"))
    .map((name) => ({ name, at: statSync(join(dir, name)).mtimeMs }))
    .sort((left, right) => right.at - left.at);
  for (const copy of copies.slice(keep)) unlinkSync(join(dir, copy.name));
}
