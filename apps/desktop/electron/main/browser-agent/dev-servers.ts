/**
 * Dev-server discovery for the browser tool (ADR 0353 section 8.4).
 *
 * The expensive half of "find the dev server" is guessing the port. A local
 * probe is cheap and bounded, and it never starts anything: the tool reports
 * candidates, the model navigates, the user's own process keeps running.
 */

import { connect } from "node:net";

/** Ports the common front-end toolchains default to. */
export const DEV_SERVER_PORTS: readonly number[] = [
  3000, 3001, 4200, 4321, 5000, 5173, 5174, 8000, 8080, 8888,
];

export type DevServer = {
  url: string;
  port: number;
  source: "output" | "probe";
};

/** One loopback connect attempt; resolves true only on a successful connect. */
export function probePort(port: number, timeoutMs = 150): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    let settled = false;
    const finish = (open: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.once("timeout", () => finish(false));
  });
}

/**
 * Probe the candidate ports in parallel. Only loopback is ever contacted, and a
 * closed port costs at most `timeoutMs`.
 */
export async function probeLoopbackServers(
  ports: readonly number[] = DEV_SERVER_PORTS,
  timeoutMs = 150,
): Promise<DevServer[]> {
  const open = await Promise.all(
    ports.map(async (port) => ((await probePort(port, timeoutMs)) ? port : null)),
  );
  return open
    .filter((port): port is number => port !== null)
    .map((port) => ({ url: `http://localhost:${port}/`, port, source: "probe" as const }));
}

/**
 * Read `http://localhost:<port>` candidates out of recent session output, so a
 * server on a non-default port is found without probing every number.
 */
export function parseDevServersFromOutput(output: string | null | undefined): DevServer[] {
  if (!output) return [];
  const found = new Map<number, DevServer>();
  const pattern = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0):(\d{2,5})/gi;
  for (const match of output.matchAll(pattern)) {
    const port = Number(match[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) continue;
    if (!found.has(port)) {
      found.set(port, { url: `http://localhost:${port}/`, port, source: "output" });
    }
  }
  return [...found.values()];
}

/**
 * One line the model can act on: a running server it is not currently looking
 * at. Output-derived candidates are trusted before probe findings.
 */
export function devServerHint(
  servers: readonly DevServer[],
  currentUrl: string,
): string | undefined {
  if (servers.length === 0) return undefined;
  const current = (() => {
    try {
      return new URL(currentUrl);
    } catch {
      return null;
    }
  })();
  const candidate = [...servers].sort(
    (left, right) => (left.source === right.source ? 0 : left.source === "output" ? -1 : 1),
  )[0];
  if (!candidate) return undefined;
  if (current && current.port === String(candidate.port)) return undefined;
  return `Dev server detected at ${candidate.url}; navigate there instead of guessing a port.`;
}
