import { loadRelayConfig, RelayConfigError } from "../config.js";
import { startHttp, startRelay } from "../index.js";

/**
 * The relay process: validate the environment once, open the database, listen,
 * and shut down in order on a signal (detailed design §2.2, §2.11). Nothing here
 * prints a secret; the configuration error text never repeats a value.
 */
async function main(): Promise<void> {
  let config;
  try {
    config = loadRelayConfig();
  } catch (error) {
    if (error instanceof RelayConfigError) {
      console.error(error.message);
      process.exitCode = 78;
      return;
    }
    throw error;
  }
  const runtime = startRelay(config);
  const http = await startHttp(runtime);
  console.log(`pi-relay listening on ${http.address.host}:${http.address.port} as ${config.publicOrigin}`);
  if (runtime.migration.from !== runtime.migration.to) {
    console.log(`pi-relay migrated the database from schema ${runtime.migration.from} to ${runtime.migration.to}`);
  }

  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`pi-relay received ${signal}; closing`);
    void http
      .close()
      .then(() => runtime.close())
      .then(() => {
        process.exitCode = 0;
      })
      .catch((error: unknown) => {
        console.error(`pi-relay could not close cleanly: ${String(error)}`);
        process.exitCode = 1;
      });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

await main();
