import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

// Keys are set once per process, so each case runs in its own.
const run = (accessCode: string) => spawnSync(
  process.execPath,
  ["--import", "tsx", "--input-type=module", "-e", `
    const { generateKeys, getIV } = await import("./utils/hash.ts");
    generateKeys();
    console.log("code=" + getIV());
  `],
  { env: { ...process.env, ACCESS_CODE: accessCode }, encoding: "utf8" },
);
const codeOf = (accessCode: string): string => {
  const { stdout, stderr } = run(accessCode);
  const code = /^code=(.*)$/m.exec(stdout)?.[1];
  assert.ok(code, stderr);
  return code;
};

// Without ACCESS_CODE every start gets its own 16-character code.
const first = codeOf("");
const second = codeOf("");
assert.match(first, /^[\w-]{16}$/);
assert.match(second, /^[\w-]{16}$/);
assert.notEqual(first, second);

// A configured code is used as is, and is not printed by the server.
assert.equal(codeOf("Abcdef-123456789"), "Abcdef-123456789");
assert.doesNotMatch(run("Abcdef-123456789").stdout.replace(/^code=.*$/m, ""), /Abcdef-123456789/);

// A code that cannot be the 16-byte IV stops the start.
for (const invalid of ["short", "a".repeat(17), "é".repeat(16), "12345678 1234567"]) {
  const { status, stderr } = run(invalid);
  assert.notEqual(status, 0);
  assert.match(stderr, /ACCESS_CODE must be exactly 16/);
}

console.log("access code tests passed");
process.exit(0);
