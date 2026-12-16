import { once } from "node:events";
import { existsSync } from "node:fs";
import { type Socket, connect as connectTcp } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ADMIN_SOCKET_FILE } from "../admin/commands.js";
import { createPostgresDb } from "../db/postgres.js";
import { createTestDevice, openChain, registerAccount, startTestRelay, type TestRelay } from "../http/test-harness.js";
import { connect } from "../link/test-link.js";

/*
 * T-RS-18 (detailed design §2.11, §2.12): on shutdown every long connection
 * closes with 1001, a request that is already running still gets its answer, and
 * the database is checkpointed and closed in a state a reopened process can read.
 */

const relays: TestRelay[] = [];

afterEach(async () => {
  for (const relay of relays.splice(0)) await relay.close();
});

/** Poll a real condition instead of guessing how long the relay needs. */
async function waitFor(predicate: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** The bytes the relay answers with, up to the point the connection ends. */
function readResponse(socket: Socket): Promise<string> {
  socket.setEncoding("utf8");
  return new Promise<string>((resolve, reject) => {
    let text = "";
    const timer = setTimeout(() => reject(new Error(`the relay never answered: ${text}`)), 5_000);
    const settle = () => {
      clearTimeout(timer);
      resolve(text);
    };
    socket.on("data", (chunk: string) => {
      text += chunk;
      if (text.includes("challenge")) settle();
    });
    socket.on("end", settle);
    socket.on("close", settle);
    socket.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

describe("SIGTERM shutdown", () => {
  it("closes links with 1001 and finishes the request in flight (T-RS-18)", async () => {
    const relay = await startTestRelay({ openSignup: true });
    relays.push(relay);
    const device = createTestDevice();
    const { tokens } = await registerAccount(relay, device);
    await openChain(relay, device, tokens);
    const link = await connect(relay, device, tokens);
    const socketPath = join(relay.dataDir, ADMIN_SOCKET_FILE);
    expect(existsSync(socketPath)).toBe(true);

    // A request that has arrived but cannot finish: its body is still on the wire.
    const http = connectTcp({ host: "127.0.0.1", port: Number(new URL(relay.url).port) });
    await once(http, "connect");
    http.write(
      "POST /v1/auth/challenge HTTP/1.1\r\nhost: relay\r\ncontent-type: application/json\r\ncontent-length: 2\r\n\r\n",
    );
    await waitFor(() => relay.server.pendingRequests() === 1, "the request to reach the relay");

    const closing = relay.server.close();
    // The body arrives after shutdown began; the relay must still answer it.
    http.write("{}");
    const response = await readResponse(http);
    expect(response).toContain("200 OK");
    expect(response).toContain("challenge");

    const closed = await link.waitClosed();
    expect(closed.code).toBe(1001);
    await closing;

    // Nothing is listening any more, and the admin socket file is gone with it.
    expect(existsSync(socketPath)).toBe(false);
    // A second connection to the same database still sees every committed row.
    const reopened = createPostgresDb({ connectionString: relay.runtime.config.databaseUrl });
    try {
      const accounts = (await reopened.query("SELECT COUNT(*) AS total FROM accounts")).rows[0];
      expect(Number(accounts?.total)).toBe(1);
      expect((await reopened.query("SELECT 1 AS ok")).rows[0]?.ok).toBe(1);
    } finally {
      await reopened.close();
    }
  });
});
