import { runAdminCli } from "../admin/cli.js";
import { ADMIN_USAGE } from "../admin/commands.js";
import { readRelayDataDir, readRelayDatabaseUrl } from "../config.js";

/**
 * `pi-relay-admin <命令>` (detailed design §2.10). One command per run: a relay
 * that is running executes it over its admin socket, a stopped one finds the CLI
 * opening the database. A freshly issued code is printed here and nowhere else,
 * so it is the operator's one chance to copy it.
 */
async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (command === undefined || command === "--help" || command === "-h") {
    console.log(ADMIN_USAGE);
    // No command at all is a usage mistake; `--help` is not.
    process.exitCode = command === undefined ? 2 : 0;
    return;
  }
  let dataDir: string;
  let databaseUrl: string;
  try {
    dataDir = readRelayDataDir();
    databaseUrl = readRelayDatabaseUrl();
  } catch (error) {
    console.error(`无法确定 pi-relay-admin 配置：${messageOf(error)}`);
    process.exitCode = 78;
    return;
  }
  try {
    const result = await runAdminCli({ dataDir, databaseUrl, command, args });
    for (const line of result.lines) {
      if (result.ok) console.log(line);
      else console.error(line);
    }
    process.exitCode = result.ok ? 0 : 1;
  } catch (error) {
    // The reason is reported; the values the command carried are not.
    console.error(`pi-relay-admin ${command} 失败：${messageOf(error)}`);
    process.exitCode = 1;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

await main();
