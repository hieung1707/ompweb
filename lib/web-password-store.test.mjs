import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

const { hashPassword } = await import("./web-password-hash.ts");
const {
  persistentWebPasswordHashPath,
  readPersistentWebPasswordHash,
  resetWebPasswordStoreForTests,
  writePersistentWebPasswordHash,
} = await import("./web-password-store.ts");

function withAgentDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "omp-web-password-store-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  resetWebPasswordStoreForTests();
  t.after(() => {
    resetWebPasswordStoreForTests();
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    chmodSync(join(dir, "omp-web"), 0o700);
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test("stores only the hash atomically with owner-only permissions", (t) => {
  const dir = withAgentDir(t);
  const passwordHash = hashPassword("new password", { logN: 12 });

  writePersistentWebPasswordHash(passwordHash);

  const path = persistentWebPasswordHashPath();
  assert.equal(path, join(dir, "omp-web", "web-password-hash"));
  assert.equal(readFileSync(path, "utf8"), `${passwordHash}\n`);
  assert.equal(readPersistentWebPasswordHash(), passwordHash);
  assert.deepEqual(readdirSync(dirname(path)), ["web-password-hash"], "no temporary file remains");
  if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
});

test("a failed replacement preserves the previous hash and active authentication value", (t) => {
  if (process.platform === "win32") return;
  withAgentDir(t);
  const previous = hashPassword("previous", { logN: 12 });
  const replacement = hashPassword("replacement", { logN: 12 });
  writePersistentWebPasswordHash(previous);
  const path = persistentWebPasswordHashPath();
  chmodSync(dirname(path), 0o500);

  assert.throws(() => writePersistentWebPasswordHash(replacement));

  assert.equal(readFileSync(path, "utf8"), `${previous}\n`);
  resetWebPasswordStoreForTests();
  assert.equal(readPersistentWebPasswordHash(), previous);
});

test("an unreadable or malformed persistent value does not fall back silently", (t) => {
  withAgentDir(t);
  writePersistentWebPasswordHash(hashPassword("persistent", { logN: 12 }));
  writeFileSync(persistentWebPasswordHashPath(), "not-a-hash\n", { mode: 0o600 });
  resetWebPasswordStoreForTests();

  assert.equal(readPersistentWebPasswordHash(), "not-a-hash");
});
