import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));

const { snapshotToSessionDetail } = await import("../electron/main/remote/remote-transcript.ts");

function envelope(content, origin) {
  return {
    id: content.id,
    kind: "message",
    content,
    ...(origin ? { origin } : {}),
  };
}

const session = {
  id: "sess-1",
  title: "Session",
  projectId: "proj",
  workspaceLabel: "ws",
  mode: "agent",
  permissionMode: "ask",
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
};

test("remote snapshot keeps the turn origin on the mapped message (P-16)", () => {
  const detail = snapshotToSessionDetail("remote:hostA:sess-1", {
    session,
    items: [
      envelope({ id: "m1", role: "user", content: "hello", createdAt: "2026-12-01T00:00:01.000Z" },
        { deviceId: "phone123", label: "Pixel 8" }),
      envelope({ id: "m2", role: "assistant", content: "hi", createdAt: "2026-12-01T00:00:02.000Z" }),
    ],
    activeItems: [],
    hasMoreHistory: false,
  }, false, "Host A");
  const messages = detail.messages;
  assert.equal(messages.length, 2);
  assert.deepEqual(messages[0].origin, { deviceId: "phone123", label: "Pixel 8" });
  assert.equal("origin" in messages[1], false);
});
