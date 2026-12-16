import { createRelayLogger } from "../audit/log.js";
import { loadRelayConfig, RelayConfigError } from "../config.js";
import { startHttp, startRelay } from "../index.js";

/**
 * The relay process: validate the environment once, open the database, listen,
 * and shut down in order on a signal (detailed design §2.2, §2.11). Every line is
 * one JSON object, because the log is the operator's audit trail too — and
 * nothing here prints a value a request carried. The configuration error text
 * never repeats a value either.
 */
async function main(): Promise<void> {
  let config;
  try {
    config = loadRelayConfig();
  } catch (error) {
    if (error instanceof RelayConfigError) {
      console.error(
        JSON.stringify({ level: "error", event: "config_invalid", message: error.message, time: new Date().toISOString() }),
      );
      process.exitCode = 78;
      return;
    }
    throw error;
  }
  const log = createRelayLogger(config.logLevel);
  const runtime = await startRelay(config);
  const http = await startHttp(runtime);
  log.info({
    event: "listening",
    host: http.address.host,
    port: http.address.port,
    origin: config.publicOrigin,
  });
  if (runtime.migration.from !== runtime.migration.to) {
    log.info({ event: "migrated", from: runtime.migration.from, to: runtime.migration.to });
  }

  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info({ event: "shutdown", signal });
    void http
      .close()
      .then(() => runtime.close())
      .then(() => {
        log.info({ event: "stopped" });
        process.exitCode = 0;
      })
      .catch((error: unknown) => {
        log.error({ event: "shutdown_failed", detail: String(error) });
        process.exitCode = 1;
      });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

await main();
