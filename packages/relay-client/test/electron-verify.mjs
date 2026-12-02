import { readFileSync } from "node:fs";
import { verifyStrict } from "../dist/protocol/index.js";

const vectors = JSON.parse(readFileSync(new URL("./vectors/ed25519.json", import.meta.url), "utf8"));
let checked = 0;
for (const testCase of [...vectors.rfc8032, ...vectors.cases]) {
  const expected = "expected" in testCase ? testCase.expected : true;
  const actual = verifyStrict(Buffer.from(testCase.publicKey, "hex"), Buffer.from(testCase.message, "hex"), Buffer.from(testCase.signature, "hex"));
  if (actual !== expected) {
    throw new Error(`${testCase.name}: expected ${expected}, got ${actual}`);
  }
  checked += 1;
}
console.log(`verifyStrict: ${checked} vectors passed in ${process.execPath}`);
