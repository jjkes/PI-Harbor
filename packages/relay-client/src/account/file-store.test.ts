import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fileAccountStore, fileSecretProtector } from "../node.js";
import { emptyAccountDocument, sealTokens } from "./store.js";
import { nodeCrypto } from "../protocol/node-crypto.js";
import { TEST_ORIGIN } from "../../test/account-harness.js";

const directories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "pi-relay-account-"));
  directories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("fileAccountStore", () => {
  it("reads null before the first write and round trips a document", async () => {
    const directory = await temporaryDirectory();
    const path = join(directory, "account.v1.json");
    const store = fileAccountStore(path);
    expect(await store.read()).toBeNull();

    const document = emptyAccountDocument(TEST_ORIGIN, "2026-12-01T08:00:00.000Z");
    await store.write(document);
    expect(await store.read()).toEqual(document);
  });

  it("writes the document 0600 through an atomic rename", async () => {
    const directory = await temporaryDirectory();
    const path = join(directory, "account.v1.json");
    const store = fileAccountStore(path);
    await store.write(emptyAccountDocument(TEST_ORIGIN, "2026-12-01T08:00:00.000Z"));

    const mode = (await stat(path)).mode & 0o777;
    expect(mode).toBe(0o600);
    expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ v: 1, relayOrigin: TEST_ORIGIN });
  });

  it("refuses a file that is not an account.v1 document", async () => {
    const directory = await temporaryDirectory();
    const path = join(directory, "account.v1.json");
    const store = fileAccountStore(path);
    await store.write(emptyAccountDocument(TEST_ORIGIN, "2026-12-01T08:00:00.000Z"));
    const tampered = { ...emptyAccountDocument(TEST_ORIGIN, "2026-12-01T08:00:00.000Z"), email: 42 };
    await import("node:fs/promises").then((fs) => fs.writeFile(path, JSON.stringify(tampered)));
    await expect(store.read()).rejects.toThrow("does not hold an account.v1 document");
  });
});

describe("fileSecretProtector", () => {
  it("seals and opens, and keeps the key file 0600", async () => {
    const directory = await temporaryDirectory();
    const keyPath = join(directory, "secret.key");
    const protector = await fileSecretProtector(keyPath);
    expect(protector.protection).toBe("fallback");
    expect((await stat(keyPath)).mode & 0o777).toBe(0o600);

    const tokens = {
      accessToken: "pra_1",
      refreshToken: "prr_1",
      accessExpiresAt: "2026-12-01T08:15:00.000Z",
      refreshExpiresAt: "2026-12-31T08:00:00.000Z",
    };
    const blob = await sealTokens(protector, tokens);
    const reopened = await fileSecretProtector(keyPath);
    const { openTokens } = await import("./store.js");
    expect(await openTokens(reopened, blob)).toEqual(tokens);
    expect(nodeCrypto.sha256(new Uint8Array([1])).length).toBe(32);
  });
});
