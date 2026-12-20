import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import {
  APPROVAL_SCENARIOS,
  SESSION_ID,
  SESSION_IDS,
  createAcceptanceFixture,
  readRunnerRecords,
} from "./fixtures/acceptance-fixtures.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const runner = join(repo, "tests", "fixtures", "multi-server-omp.mjs");
const app = join(repo, "tests", "fixtures", "multi-server-app.ts");
const { resolveBunBinary } = createRequire(import.meta.url)("../bin/bun-runtime.js");

async function until(predicate, detail, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await sleep(25);
  }
  throw new Error(`Timed out: ${detail}`);
}

function parseJsonl(file) {
  return readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line, index) => {
    try { return JSON.parse(line); } catch (error) { throw new Error(`${file}:${index + 1}: ${error.message}`); }
  });
}

class RunnerClient {
  constructor(fixture, sessionFile) {
    this.fixture = fixture;
    this.sessionFile = sessionFile;
    this.frames = [];
    this.waiters = [];
    this.commandId = 0;
    this.output = "";
    this.child = spawn(process.execPath, [runner, "--headless", "--cwd", fixture.project, "--resume", sessionFile], {
      cwd: fixture.project,
      env: { ...process.env, ...fixture.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk) => {
      this.output += chunk;
      let at;
      while ((at = this.output.indexOf("\n")) !== -1) {
        const line = this.output.slice(0, at);
        this.output = this.output.slice(at + 1);
        if (!line.trim()) continue;
        const frame = JSON.parse(line);
        this.frames.push(frame);
        for (const waiter of [...this.waiters]) {
          if (waiter.predicate(frame)) {
            this.waiters.splice(this.waiters.indexOf(waiter), 1);
            waiter.resolve(frame);
          }
        }
      }
    });
    this.child.stderr.on("data", (chunk) => { this.output += chunk; });
  }

  async ready() {
    await this.next((frame) => frame.t === "hello", "runner hello");
    return this;
  }

  next(predicate, detail = "runner frame") {
    const existing = this.frames.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve };
      this.waiters.push(waiter);
      const timer = setTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        reject(new Error(`Timed out: ${detail}\n${this.output}\n${JSON.stringify(this.frames.slice(-8))}`));
      }, 20_000);
      timer.unref();
    });
  }

  send(frame) {
    this.child.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  command(op, args = {}) {
    const id = ++this.commandId;
    const result = this.next((frame) => frame.t === "res" && frame.id === id, `${op} response`);
    this.send({ t: "cmd", id, op, args });
    return result;
  }

  async prompt(message, clientMessageId) {
    await this.command("prompt", { message, ...(clientMessageId ? { clientMessageId } : {}) });
  }

  async close() {
    if (this.child.exitCode === null && this.child.signalCode === null) {
      const exited = new Promise((resolve) => this.child.once("exit", resolve));
      this.child.stdin.end();
      await exited;
    }
  }
}

async function withRunner(fixture, sessionFile, body) {
  const client = await new RunnerClient(fixture, sessionFile).ready();
  try { return await body(client); } finally { await client.close(); }
}

async function json(base, path, command) {
  const response = await fetch(`${base}${path}`, command ? {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(command),
  } : undefined);
  const body = await response.json();
  return { response, body };
}

test("all five approval methods answer and cancel with exactly one recorded response", { timeout: 90_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "ompweb-approval-fixtures-"));
  try {
    const fixture = createAcceptanceFixture(root);
    for (const scenario of APPROVAL_SCENARIOS) {
      for (const cancelled of [false, true]) {
        await withRunner(fixture, fixture.sessionFile, async (client) => {
          const clientMessageId = `${scenario.prompt}-${cancelled ? "cancel" : "answer"}-client`;
          await client.prompt(scenario.prompt, clientMessageId);
          const request = await client.next((frame) => frame.t === "ui_request", `${scenario.prompt} request`);
          assert.equal(request.method, scenario.method);
          assert.deepEqual(request.args, scenario.args);
          client.send({ t: "ui_response", id: request.id, ...(cancelled ? {} : { value: scenario.answer }) });
          await client.next((frame) => frame.t === "event" && frame.event.type === "agent_end", `${scenario.prompt} end`);
          const records = readRunnerRecords(root, SESSION_ID);
          const prompts = records.filter((entry) => entry.type === "prompt" && entry.clientMessageId === clientMessageId);
          const answers = records.filter((entry) => entry.type === "answer" && entry.id === String(request.id) && entry.clientMessageId === clientMessageId);
          assert.equal(prompts.length, 1);
          assert.equal(answers.length, 1);
          assert.equal(answers[0].cancelled, cancelled);
          if (!cancelled) assert.deepEqual(answers[0].value, scenario.answer);
        });
      }
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("prompt retries deduplicate, stop and abort save valid JSONL, and get_state never replays a prompt", { timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "ompweb-reconnect-fixtures-"));
  try {
    const fixture = createAcceptanceFixture(root);
    await withRunner(fixture, fixture.sessionFile, async (client) => {
      await client.prompt("stream", "retry-me");
      await client.next((frame) => frame.t === "event" && frame.event.type === "agent_end");
      await client.prompt("stream", "retry-me");
      const state = await client.command("get_state");
      assert.equal(state.ok, true);
      assert.equal(state.data.todoPhases[0].name, "Inspect acceptance plan");
      assert.equal(readRunnerRecords(root, SESSION_ID).filter((entry) => entry.type === "prompt" && entry.clientMessageId === "retry-me").length, 1);
      assert.equal(parseJsonl(fixture.sessionFile).filter((entry) => entry.clientMessageId === "retry-me").length, 1);
    });
    for (const [prompt, operation] of [["stop", "abort_and_restore_queue"], ["abort", "abort"]]) {
      await withRunner(fixture, fixture.sessionFile, async (client) => {
        await client.prompt(prompt, `${prompt}-client`);
        await client.next((frame) => frame.t === "event" && frame.event.type === "message_update");
        await client.command(operation);
        await client.next((frame) => frame.t === "event" && frame.event.type === "agent_end");
        assert.doesNotThrow(() => parseJsonl(fixture.sessionFile));
        assert.equal(readRunnerRecords(root, SESSION_ID).filter((entry) => entry.type === "command" && entry.command === operation).length, 1);
      });
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("three concurrent sessions expose deterministic plan/tool/four-subagent events with monotonic sequences", { timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "ompweb-concurrent-fixtures-"));
  try {
    const fixture = createAcceptanceFixture(root, { sessionIds: SESSION_IDS });
    await Promise.all(fixture.sessionFiles.map((sessionFile, index) => withRunner(fixture, sessionFile, async (client) => {
      await client.prompt("stream", `concurrent-${index}`);
      await client.next((frame) => frame.t === "event" && frame.event.type === "agent_end");
      const events = client.frames.filter((frame) => frame.t === "event").map((frame) => frame.event);
      assert.ok(events.every((event, eventIndex) => eventIndex === 0 || event.sequence > events[eventIndex - 1].sequence));
      assert.ok(events.some((event) => event.type === "tool_execution_start" && event.args.path === "shared.txt"));
      assert.equal(events.filter((event) => event.type === "subagent_lifecycle" && event.payload.status === "started").length, 4);
      assert.deepEqual(events.filter((event) => event.type === "subagent_lifecycle" && event.payload.status === "started").map((event) => event.payload.id), ["WorkerOne", "WorkerTwo", "WorkerThree", "WorkerFour"]);
      const persisted = parseJsonl(sessionFile);
      const todo = persisted.find((entry) => entry.message?.role === "toolResult" && entry.message.toolName === "todo");
      assert.equal(todo.message.isError, false);
      assert.deepEqual(todo.message.details.phases[0].name, "Inspect acceptance plan");
      const task = persisted.find((entry) => entry.message?.role === "toolResult" && entry.message.toolName === "task");
      assert.equal(task.message.isError, false);
      assert.equal(task.message.details.progress.length, 4);
      assert.equal(task.message.details.results.length, 4);
      assert.ok(task.message.details.progress.every((progress) => progress.status === "completed"));
      assert.ok(task.message.details.results.every((result) => result.exitCode === 0 && existsSync(result.outputPath)));
      const roster = await client.command("get_subagents");
      assert.equal(roster.data.subagents.length, 4);
      assert.ok(roster.data.subagents.every((subagent) => subagent.status === "completed"));
      const records = readRunnerRecords(root, SESSION_IDS[index]);
      assert.ok(records.every((entry) => entry.sessionId === SESSION_IDS[index]));
    })));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("soak emits the requested deterministic sequence without losing or duplicating events", { timeout: 30_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "ompweb-soak-fixtures-"));
  try {
    const fixture = createAcceptanceFixture(root, { env: { OMP_MULTI_SOAK_EVENTS: "64" } });
    await withRunner(fixture, fixture.sessionFile, async (client) => {
      await client.prompt("soak", "soak-client");
      await client.next((frame) => frame.t === "event" && frame.event.type === "agent_end");
      const notices = client.frames.filter((frame) => frame.t === "event" && frame.event.type === "notice").map((frame) => frame.event);
      assert.equal(notices.length, 64);
      assert.deepEqual(notices.map((event) => event.soakIndex), Array.from({ length: 64 }, (_, index) => index));
      assert.equal(new Set(notices.map((event) => event.sequence)).size, 64);
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("metadata and no-session utility probes run without resuming a user session", () => {
  const root = mkdtempSync(join(tmpdir(), "ompweb-probe-fixtures-"));
  try {
    const fixture = createAcceptanceFixture(root);
    const env = { ...process.env, ...fixture.env };
    const info = spawnSync(process.execPath, [runner, "--runner-info"], { env, encoding: "utf8" });
    assert.equal(info.status, 0, info.stderr);
    assert.equal(JSON.parse(info.stdout).protocol, 1);
    assert.equal(spawnSync(process.execPath, [runner, "--smoke-test"], { env, encoding: "utf8" }).status, 0);
    assert.match(spawnSync(process.execPath, [runner, "--help"], { env, encoding: "utf8" }).stdout, /--headless/);

    const rejected = spawnSync(process.execPath, [runner, "--headless", "--cwd", fixture.project], { env, encoding: "utf8" });
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /requires --resume/);

    const command = JSON.stringify({ t: "cmd", id: 1, op: "get_state", args: {} });
    const utility = spawnSync(process.execPath, [runner, "--headless", "--cwd", fixture.project, "--no-session", "--no-skills", "--no-lsp"], { env, encoding: "utf8", input: `${command}\n` });
    assert.equal(utility.status, 0, utility.stderr);
    const frames = utility.stdout.trim().split("\n").map(JSON.parse);
    assert.equal(frames[0].t, "hello");
    assert.ok(frames[0].sessionFile.startsWith(join(root, "utility")));
    assert.notEqual(frames[0].sessionFile, fixture.sessionFile);
    assert.equal(frames.find((frame) => frame.t === "res")?.data.sessionId, frames[0].sessionId);
    assert.ok(existsSync(fixture.sessionFile));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("real routes open runtime artifacts, reject local escapes, export, and fail malformed JSONL without siblings", { timeout: 90_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "ompweb-route-fixtures-"));
  let child;
  let output = "";
  try {
    const fixture = createAcceptanceFixture(root, { env: { OMP_WEB_PASSWORD_HASH: "" } });
    const site = join(root, "site");
    mkdirSync(join(site, "dist"), { recursive: true });
    symlinkSync(join(repo, "public"), join(site, "public"), "junction");
    writeFileSync(join(site, "dist", "index.html"), "<!doctype html><title>omp web</title><main id=root></main>");
    child = spawn(resolveBunBinary(repo), [app], {
      cwd: repo,
      env: { ...process.env, ...fixture.env, OMP_WEB_PACKAGE_DIR: site },
      stdio: ["ignore", "pipe", "pipe"],
    });
    for (const pipe of [child.stdout, child.stderr]) pipe.on("data", (chunk) => { output += chunk; });
    const port = await until(() => /MULTI_SERVER_PORT=(\d+)/.exec(output)?.[1], `server ready\n${output}`);
    const base = `http://127.0.0.1:${port}`;
    await until(async () => {
      const { body } = await json(base, "/api/hosts");
      return body.hosts?.some((host) => host.id === "local" && host.status === "online");
    }, `local daemon online\n${output}`);

    const listed = await json(base, `/api/sessions?id=${SESSION_ID}`);
    assert.equal(listed.response.status, 200);
    assert.equal(listed.body.sessions.length, 1);
    const filesBefore = readdirSync(dirname(fixture.sessionFile));
    assert.equal((await json(base, `/api/agent/${SESSION_ID}`, { type: "get_state" })).response.status, 200);
    assert.deepEqual(readdirSync(dirname(fixture.sessionFile)), filesBefore, "resuming the copied session creates no sibling");

    for (const artifact of fixture.artifacts) {
      const resolved = await json(base, `/api/sessions/${SESSION_ID}/local-file?uri=${encodeURIComponent(`local://${artifact.name}`)}`);
      assert.equal(resolved.response.status, 200, JSON.stringify(resolved.body));
      assert.equal(resolved.body.path, realpathSync(artifact.path));
      assert.ok(existsSync(artifact.path));
    }
    assert.equal(readFileSync(fixture.artifacts.find((artifact) => artifact.kind === "pdf").path, "utf8").startsWith("%PDF-1.4\n"), true);
    assert.equal(readFileSync(fixture.artifacts.find((artifact) => artifact.kind === "pdf").path, "utf8").includes("/Count 1"), true);
    assert.equal(readFileSync(fixture.artifacts.find((artifact) => artifact.kind === "image").path).subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    for (const uri of ["local:///etc/passwd", "local://../outside.txt", "local://nested/../../outside.txt"]) {
      const escaped = await json(base, `/api/sessions/${SESSION_ID}/local-file?uri=${encodeURIComponent(uri)}`);
      assert.ok([400, 403, 404].includes(escaped.response.status), `${uri}: ${escaped.response.status}`);
      assert.notEqual(escaped.response.status, 200);
    }
    const exported = await fetch(`${base}/api/sessions/${SESSION_ID}/export`);
    assert.equal(exported.status, 200);
    assert.match(exported.headers.get("content-disposition") ?? "", /attachment/);
    assert.match(await exported.text(), /Copied acceptance session/);

    const malformedId = "ba7c0e5e-0000-4000-8000-000000000099";
    const malformedFile = join(dirname(fixture.sessionFile), `2026-01-02_${malformedId}.jsonl`);
    writeFileSync(malformedFile, `${JSON.stringify({ type: "session", version: 3, id: malformedId, cwd: fixture.project, timestamp: "2026-01-02T00:00:00.000Z" })}\n{"type":"message"\n`);
    const malformed = await json(base, `/api/sessions/${malformedId}`);
    // The metadata reader deliberately tolerates torn JSONL lines. A 200 here only lists the valid header;
    // it must not make the malformed transcript resumable.
    assert.equal(malformed.response.status, 200);
    assert.equal(malformed.body.info.id, malformedId);
    assert.equal(malformed.body.context.messages.length, 0);
    const siblingsBefore = readdirSync(dirname(fixture.sessionFile)).filter((name) => name.includes(malformedId));
    const resumedMalformed = await json(base, `/api/agent/${malformedId}`, { type: "get_state" });
    assert.notEqual(resumedMalformed.response.status, 200);
    // ompweb must surface the runner's launch failure; a generic not-found response would hide it.
    assert.match(resumedMalformed.body.error ?? "", /This machine: omp exited during startup/);
    assert.deepEqual(readdirSync(dirname(fixture.sessionFile)).filter((name) => name.includes(malformedId)), siblingsBefore);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGTERM");
      const killer = setTimeout(() => child.kill("SIGKILL"), 5_000);
      await exited;
      clearTimeout(killer);
    }
    rmSync(root, { recursive: true, force: true });
  }
});
