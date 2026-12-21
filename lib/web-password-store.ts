import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, resolve } from "node:path";
import { getAgentDir } from "./omp/paths";
import { isPasswordHash } from "./web-password-hash";

let cached: { path: string; mtimeMs: number; value: string } | null = null;

/** The persistent hash overrides the bootstrap environment hash until explicitly removed. */
export function persistentWebPasswordHashPath(): string {
  return resolve(getAgentDir(), "omp-web", "web-password-hash");
}

/** Return null only when no persistent file exists. Read failures fail closed as an invalid value. */
export function readPersistentWebPasswordHash(path = persistentWebPasswordHashPath()): string | null {
  let mtimeMs: number;
  try {
    mtimeMs = statSync(path).mtimeMs;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : "";
  }
  if (cached?.path === path && cached.mtimeMs === mtimeMs) return cached.value;
  try {
    const value = readFileSync(path, "utf8").trim();
    cached = { path, mtimeMs, value };
    return value;
  } catch {
    return "";
  }
}

/** Atomically replace the persistent hash. The cache changes only after the rename succeeds. */
export function writePersistentWebPasswordHash(passwordHash: string, path = persistentWebPasswordHashPath()): void {
  if (!isPasswordHash(passwordHash)) throw new Error("Invalid web password hash");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomBytes(8).toString("base64url")}.tmp`;
  let renamed = false;
  try {
    writeFileSync(temporary, `${passwordHash}\n`, { mode: 0o600 });
    try {
      chmodSync(temporary, 0o600);
    } catch {
      // Windows uses the user-scoped ACL instead of POSIX mode bits.
    }
    renameSync(temporary, path);
    renamed = true;
    let mtimeMs = 0;
    try {
      mtimeMs = statSync(path).mtimeMs;
    } catch {
      // The next read will reload the renamed file.
    }
    cached = { path, mtimeMs, value: passwordHash };
  } finally {
    if (!renamed) rmSync(temporary, { force: true });
  }
}

/** Test seam: force the next authentication check to reload persistent state. */
export function resetWebPasswordStoreForTests(): void {
  cached = null;
}
