import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const {
  createWebSession,
  isValidWebPassword,
  isValidWebSession,
} = await import("./web-auth.ts");
const { persistentWebPasswordHashPath, resetWebPasswordStoreForTests, writePersistentWebPasswordHash } = await import("./web-password-store.ts");
const { hashPassword } = await import("./web-password-hash.ts");
const { pinWebAuthSecretForTests } = await import("./web-auth-secret.ts");
const { POST } = await import("../app/api/web-auth/password/route.ts");
const { proxy } = await import("../proxy.ts");
const { requestOwner } = await import("./web-auth.ts");
const { EventStreamConnection } = await import("./event-stream-hub.ts");

const OLD_PASSWORD = "old password";
const NEW_PASSWORD = "new password";
const OLD_HASH = hashPassword(OLD_PASSWORD, { logN: 12 });
const TEST_SECRET = { salt: "a".repeat(43), key: "b".repeat(43) };

function withAuth(t, persistentHash) {
  const dir = mkdtempSync(join(tmpdir(), "omp-web-password-route-"));
  const saved = new Map();
  for (const name of ["OMP_WEB_PASSWORD_HASH", "OMP_WEB_PASSWORD", "PI_CODING_AGENT_DIR"]) {
    saved.set(name, process.env[name]);
    delete process.env[name];
  }
  process.env.OMP_WEB_PASSWORD_HASH = OLD_HASH;
  process.env.PI_CODING_AGENT_DIR = dir;
  if (persistentHash) writePersistentWebPasswordHash(persistentHash);
  resetWebPasswordStoreForTests();
  pinWebAuthSecretForTests(TEST_SECRET);
  t.after(() => {
    resetWebPasswordStoreForTests();
    pinWebAuthSecretForTests();
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    if (existsSync(join(dir, "omp-web"))) chmodSync(join(dir, "omp-web"), 0o700);
    rmSync(dir, { recursive: true, force: true });
  });
}

function request(body, session = createWebSession(), extraHeaders = {}) {
  return new Request("http://localhost/api/web-auth/password", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(session ? { cookie: `omp_web_session=${session}` } : {}),
      ...extraHeaders,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const validBody = { currentPassword: OLD_PASSWORD, newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD };

test("a persistent hash takes precedence over the bootstrap hash and survives a reload", (t) => {
  withAuth(t, hashPassword(NEW_PASSWORD, { logN: 12 }));

  assert.equal(isValidWebPassword(NEW_PASSWORD), true);
  assert.equal(isValidWebPassword(OLD_PASSWORD), false);
  resetWebPasswordStoreForTests();
  assert.equal(isValidWebPassword(NEW_PASSWORD), true, "reloads the persisted value, not the environment");
});

test("an empty persistent hash without a bootstrap hash fails closed", (t) => {
  withAuth(t, OLD_HASH);
  delete process.env.OMP_WEB_PASSWORD_HASH;
  writeFileSync(persistentWebPasswordHashPath(), "", { mode: 0o600 });
  resetWebPasswordStoreForTests();

  const response = proxy(new Request("http://localhost/"));
  assert.equal(response.status, 503);
});

test("wrong current password returns 401 without rotating state", async (t) => {
  withAuth(t);
  const response = await POST(request({ ...validBody, currentPassword: "wrong" }));

  assert.equal(response.status, 401);
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal(isValidWebPassword(OLD_PASSWORD), true);
  assert.equal(isValidWebPassword(NEW_PASSWORD), false);
});

test("an authenticated request cannot rotate with invalid password fields", async (t) => {
  withAuth(t);
  for (const body of [
    { ...validBody, newPassword: "" },
    { ...validBody, confirmPassword: "different" },
    { ...validBody, newPassword: OLD_PASSWORD, confirmPassword: OLD_PASSWORD },
    { currentPassword: OLD_PASSWORD, newPassword: NEW_PASSWORD },
  ]) {
    const response = await POST(request(body));
    assert.equal(response.status, 400);
    assert.equal(response.headers.get("set-cookie"), null);
  }
  assert.equal(isValidWebPassword(OLD_PASSWORD), true);
  assert.equal(isValidWebPassword(NEW_PASSWORD), false);
});

test("password rotation rejects malformed and oversized JSON", async (t) => {
  withAuth(t);
  assert.equal((await POST(request("{not json"))).status, 400);
  assert.equal((await POST(request(validBody, createWebSession(), { "content-length": "9000" }))).status, 413);
  assert.equal(isValidWebPassword(OLD_PASSWORD), true);
});

test("password rotation requires an authenticated session", async (t) => {
  withAuth(t);
  const response = await POST(request(validBody, null));
  assert.equal(response.status, 401);
  assert.equal(isValidWebPassword(OLD_PASSWORD), true);
  assert.equal(isValidWebPassword(NEW_PASSWORD), false);
});

test("successful rotation persists the new hash, renews only this browser and revokes old sessions", async (t) => {
  withAuth(t);
  const now = Date.now();
  const current = createWebSession(now);
  const other = createWebSession(now);

  const response = await POST(request(validBody, current));

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  const setCookie = response.headers.get("set-cookie");
  assert.ok(setCookie);
  const fresh = new Bun.CookieMap(setCookie).get("omp_web_session");
  assert.ok(fresh);
  assert.equal(isValidWebSession(fresh, now), true);
  assert.equal(isValidWebSession(current, now), false);
  assert.equal(isValidWebSession(other, now), false);
  assert.equal(isValidWebPassword(NEW_PASSWORD), true);
  assert.equal(isValidWebPassword(OLD_PASSWORD), false);
  assert.equal(proxy(new Request("http://localhost/api/sessions", { headers: { cookie: `omp_web_session=${other}` } })).status, 401);
  assert.equal(proxy(new Request("http://localhost/api/sessions", { headers: { cookie: `omp_web_session=${fresh}` } })), "authenticated");

  resetWebPasswordStoreForTests();
  assert.equal(isValidWebPassword(NEW_PASSWORD), true, "the new hash is read back from disk");
});

test("successful rotation closes old-session event channels without explicitly closing the current owner", async (t) => {
  withAuth(t);
  const current = createWebSession();
  const other = createWebSession();
  const ownerFor = (session) => requestOwner(new Request("http://localhost/", { headers: { cookie: `omp_web_session=${session}` } }));
  const sink = () => ({ heartbeatMs: 60_000, write: () => true, backpressured: () => false, heartbeat: () => true, close: () => {} });
  const currentConnection = new EventStreamConnection(undefined, sink(), ownerFor(current));
  const otherConnection = new EventStreamConnection(undefined, sink(), ownerFor(other));
  t.after(() => {
    currentConnection.close();
    otherConnection.close();
  });

  const response = await POST(request(validBody, current));

  assert.equal(response.status, 200);
  assert.equal(otherConnection.isClosed, true);
  assert.equal(currentConnection.isClosed, false);
});

test("a failed persistent write leaves the old password and sessions usable", async (t) => {
  if (process.platform === "win32") return;
  withAuth(t, OLD_HASH);
  const current = createWebSession();
  const { persistentWebPasswordHashPath } = await import("./web-password-store.ts");
  const { dirname } = await import("node:path");
  chmodSync(dirname(persistentWebPasswordHashPath()), 0o500);

  const response = await POST(request(validBody, current));

  assert.equal(response.status, 500);
  assert.equal(response.headers.get("set-cookie"), null);
  resetWebPasswordStoreForTests();
  assert.equal(isValidWebPassword(OLD_PASSWORD), true);
  assert.equal(isValidWebPassword(NEW_PASSWORD), false);
  assert.equal(isValidWebSession(current), true);
});
