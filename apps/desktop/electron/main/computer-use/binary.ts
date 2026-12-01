/**
 * Where the computer-use helper lives (ADR 0352 §5.3). The packaged app ships
 * it beside the app resources; a development build reads the crate's cargo
 * target directory instead. A build without the helper reports null, which the
 * tool turns into `COMPUTER_DISABLED`.
 */

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

export const COMPUTER_USE_BINARY = "pi-harbor-computer-use";

export type BinaryLocator = {
  /** `process.resourcesPath`. */
  resourcesPath: string;
  /** `app.getAppPath()`, i.e. the `apps/desktop` directory in development. */
  appPath: string;
  platform?: NodeJS.Platform;
  exists?: (path: string) => boolean;
};

export function computerUseBinaryPath(locator: BinaryLocator): string | null {
  const name =
    (locator.platform ?? process.platform) === "win32"
      ? `${COMPUTER_USE_BINARY}.exe`
      : COMPUTER_USE_BINARY;
  const exists = locator.exists ?? existsSync;
  const candidates = [
    join(locator.resourcesPath, "computer-use", name),
    resolve(locator.appPath, "..", "..", "target", "release", name),
    resolve(locator.appPath, "..", "..", "target", "debug", name),
  ];
  return candidates.find((path) => exists(path)) ?? null;
}
