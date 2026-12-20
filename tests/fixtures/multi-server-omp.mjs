#!/usr/bin/env node
// The external omp boundary only; both web servers and the host daemon are real.
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import * as readline from "node:readline";
import { writeAcceptanceArtifacts } from "./acceptance-fixtures.mjs";

if (process.argv.includes("--version")) {
  console.log("18.15.0-multi-server-test");
  process.exit(0);
}
if (process.argv.includes("--runner-info")) {
  console.log(JSON.stringify({ protocol: 1, omp: "18.15.0-multi-server-test" }));
  process.exit(0);
}
if (process.argv.includes("--smoke-test")) process.exit(0);
if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log("Usage: multi-server-omp --headless --cwd <directory> [--resume <session.jsonl> | --no-session]");
  process.exit(0);
}

if (process.argv.includes("--export")) {
  const at = process.argv.indexOf("--export");
  const [source, output] = process.argv.slice(at + 1, at + 3);
  const entries = fs.readFileSync(source, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
  const text = entries.flatMap((entry) => entry.message?.content ?? []).filter((block) => block.type === "text").map((block) => block.text).join("\n\n");
  const escaped = text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  fs.writeFileSync(output, `<!doctype html><html><head><meta charset="utf-8"><title>omp session export</title></head><body><main><pre>${escaped}</pre></main></body></html>`);
  process.exit(0);
}

const resumedAt = process.argv.indexOf("--resume");
const resumed = resumedAt !== -1;
const noSession = process.argv.includes("--no-session");
const multiRoot = process.env.OMP_MULTI_ROOT;
if (multiRoot && process.argv.includes("--headless") && !resumed && !noSession) {
  throw new Error("The acceptance runner requires --resume <session.jsonl> for headless session launches under OMP_MULTI_ROOT");
}
const sessionFile = multiRoot && noSession
  ? path.join(multiRoot, "utility", `${process.pid}.jsonl`)
  : resumed ? path.resolve(process.argv[resumedAt + 1]) : process.env.OMP_MULTI_SESSION_FILE;
const cwdAt = process.argv.indexOf("--cwd");
const cwd = cwdAt === -1 ? process.cwd() : process.argv[cwdAt + 1];
let sessionId = process.env.OMP_MULTI_SESSION_ID;
if (multiRoot && resumed) {
  const header = JSON.parse(fs.readFileSync(sessionFile, "utf8").split("\n", 1)[0]);
  if (header.type !== "session" || header.version !== 3 || typeof header.id !== "string") throw new Error("Invalid schema-v3 session header");
  sessionId = header.id;
}
if (!sessionId || (multiRoot && noSession)) sessionId = randomUUID();
if (!sessionFile) throw new Error("The fake runner requires a session file");
fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
if (!fs.existsSync(sessionFile)) {
  fs.writeFileSync(sessionFile, `${JSON.stringify({ type: "session", version: 3, id: sessionId, cwd, timestamp: "2026-01-01T00:00:00.000Z" })}\n`);
}

const logFile = multiRoot
  ? path.join(multiRoot, "logs", `${path.basename(sessionFile, ".jsonl")}-${process.pid}.jsonl`)
  : process.env.OMP_MULTI_LOG;
if (!logFile) throw new Error("The fake runner requires OMP_MULTI_LOG or OMP_MULTI_ROOT");
fs.mkdirSync(path.dirname(logFile), { recursive: true });
const releaseFile = multiRoot ? path.join(multiRoot, "releases", sessionId) : process.env.OMP_MULTI_RELEASE_FILE;
const subagentRoot = path.join(path.dirname(sessionFile), path.basename(sessionFile, ".jsonl"));
const localRoot = path.join(subagentRoot, "local");
const record = (entry) => fs.appendFileSync(logFile, `${JSON.stringify({ pid: process.pid, sessionId, ...entry })}\n`);
const send = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`);
let sequence = 0;
const out = (event) => {
  const sequenced = { ...event, sequence: ++sequence, emittedAtMs: Date.now() };
  record({ type: "event", sequence: sequenced.sequence, event: sequenced });
  send({ t: "event", event: sequenced });
};

const savedText = fs.readFileSync(sessionFile, "utf8").trim();
const saved = savedText ? savedText.split("\n").map(JSON.parse) : [];
let parentId = saved.findLast((entry) => entry.type !== "session" && entry.id)?.id ?? null;
let entryNumber = 0;
let promptNumber = 0;
let dialogNumber = 0;
let streaming = false;
let messages = [];
let timer;
let assistant = null;
let currentPrompt = "";
const pendingDialogs = new Map();
const activeSubagents = new Map();
const completedSubagents = new Map();
const seenClientMessageIds = new Set(saved.map((entry) => entry.clientMessageId).filter(Boolean));
const todoPhases = [{
  id: "acceptance-plan",
  name: "Inspect acceptance plan",
  tasks: [
    { id: "inspect", content: "Inspect fixture workspace", status: "completed" },
    { id: "verify", content: "Verify deterministic stream", status: "in_progress" },
  ],
}];

const persist = (message, clientMessageId) => {
  const id = `native-${process.pid}-${++entryNumber}`;
  fs.appendFileSync(sessionFile, `${JSON.stringify({ type: "message", id, parentId, timestamp: new Date().toISOString(), message, ...(clientMessageId ? { clientMessageId } : {}) })}\n`);
  parentId = id;
};
const end = () => {
  streaming = false;
  clearTimeout(timer);
  clearInterval(timer);
  out({ type: "agent_end", isTerminal: true, messages: [] });
  out({ type: "session_settled" });
};

function emitActivity() {
  completedSubagents.clear();
  const taskCallId = `task-${promptNumber}`;
  const readCallId = `t${promptNumber}`;
  const toolMessage = { role: "assistant", content: [
    { type: "toolCall", id: `todo-${promptNumber}`, name: "todo", arguments: { phases: todoPhases } },
    { type: "toolCall", id: readCallId, name: "read", arguments: { path: "shared.txt" } },
    { type: "toolCall", id: taskCallId, name: "task", arguments: { tasks: ["WorkerOne", "WorkerTwo", "WorkerThree", "WorkerFour"] } },
  ], timestamp: Date.now() };
  messages.push(toolMessage);
  out({ type: "message_start", messageId: `tool-call-${promptNumber}`, message: toolMessage });
  persist(toolMessage);
  out({ type: "message_end", messageId: `tool-call-${promptNumber}`, message: toolMessage });

  const todoResult = { role: "toolResult", toolCallId: `todo-${promptNumber}`, toolName: "todo", content: [{ type: "text", text: "Plan recorded" }], details: { phases: todoPhases }, isError: false, timestamp: Date.now() };
  messages.push(todoResult);
  out({ type: "message_start", messageId: `todo-result-${promptNumber}`, message: todoResult });
  persist(todoResult);
  out({ type: "message_end", messageId: `todo-result-${promptNumber}`, message: todoResult });

  out({ type: "tool_execution_start", toolCallId: readCallId, toolName: "read", intent: "Read shared fixture", args: { path: "shared.txt" } });
  const result = { content: [{ type: "text", text: "one shared result" }], ...(currentPrompt === "from B" ? { details: { largeResult: "x".repeat(1_100_000) } } : {}) };
  out({ type: "tool_execution_end", toolCallId: readCallId, toolName: "read", result, isError: false });
  const toolResult = { role: "toolResult", toolCallId: readCallId, toolName: "read", content: result.content, ...(result.details ? { details: result.details } : {}), isError: false, timestamp: Date.now() };
  messages.push(toolResult);
  out({ type: "message_start", messageId: `tool-result-${promptNumber}`, message: toolResult });
  persist(toolResult);
  out({ type: "message_end", messageId: `tool-result-${promptNumber}`, message: toolResult });
  for (const [index, id] of ["WorkerOne", "WorkerTwo", "WorkerThree", "WorkerFour"].entries()) {
    const childId = `00000000-0000-4000-8000-00000000000${index + 1}`;
    const childFile = path.join(subagentRoot, `${id}.jsonl`);
    fs.mkdirSync(subagentRoot, { recursive: true });
    if (!fs.existsSync(childFile)) {
      fs.writeFileSync(childFile, `${JSON.stringify({ type: "session", version: 3, id: childId, cwd, timestamp: "2026-01-01T00:00:00.000Z" })}\n${JSON.stringify({ type: "message", id: `${id}-user`, parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: [{ type: "text", text: `Task for ${id}` }], timestamp: 1767225601000 } })}\n${JSON.stringify({ type: "message", id: `${id}-assistant`, parentId: `${id}-user`, timestamp: "2026-01-01T00:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: `${id} completed its deterministic task.` }], timestamp: 1767225602000 } })}\n`);
    }
    const payload = { id, index, agent: "fixture-worker", agentSource: "bundled", status: "started", description: `Inspect ${id}`, sessionFile: childFile, parentToolCallId: taskCallId };
    activeSubagents.set(id, payload);
    out({ type: "subagent_lifecycle", payload });
    out({ type: "subagent_progress", payload: { ...payload, progress: { id, index, agent: "fixture-worker", status: "running", task: `Inspect ${id}`, currentTool: "read", lastIntent: `Inspect ${id}` } } });
    out({ type: "subagent_event", payload: { id, event: { type: "tool_execution_start", toolName: "read", intent: `Inspect ${id}`, args: { path: "shared.txt" } } } });
  }
}

function completeSubagents() {
  if (activeSubagents.size === 0) return;
  const progress = [];
  const results = [];
  for (const [index, payload] of [...activeSubagents.values()].entries()) {
    const completed = { id: payload.id, index, agent: payload.agent, agentSource: payload.agentSource, status: "completed", task: payload.description, description: payload.description, lastIntent: payload.description };
    progress.push(completed);
    results.push({ ...completed, exitCode: 0, outputPath: payload.sessionFile });
    completedSubagents.set(payload.id, { ...payload, status: "completed", progress: completed });
    out({ type: "subagent_progress", payload: { ...payload, progress: completed } });
    out({ type: "subagent_lifecycle", payload: { ...payload, status: "completed" } });
  }
  const taskResult = { role: "toolResult", toolCallId: `task-${promptNumber}`, toolName: "task", content: [{ type: "text", text: "4 subagents completed" }], details: { progress, results }, isError: false, timestamp: Date.now() };
  messages.push(taskResult);
  out({ type: "message_start", messageId: `task-result-${promptNumber}`, message: taskResult });
  persist(taskResult);
  out({ type: "message_end", messageId: `task-result-${promptNumber}`, message: taskResult });
  activeSubagents.clear();
}

function startAssistant(initialText = "one") {
  assistant = { role: "assistant", content: [{ type: "text", text: "" }], timestamp: Date.now() };
  out({ type: "message_start", messageId: `a${promptNumber}`, message: assistant });
  if (initialText) {
    assistant.content[0].text = initialText;
    out({ type: "message_update", messageId: `a${promptNumber}`, message: { role: "assistant" }, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: initialText } });
  }
}

function finishAssistant(finalText = "one two") {
  if (!assistant) return end();
  const previous = assistant.content[0].text;
  const delta = finalText.startsWith(previous) ? finalText.slice(previous.length) : finalText;
  assistant.content[0].text = finalText;
  out({ type: "message_update", messageId: `a${promptNumber}`, message: { role: "assistant" }, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta } });
  messages.push(assistant);
  persist(assistant);
  out({ type: "message_end", messageId: `a${promptNumber}`, message: assistant });
  completeSubagents();
  end();
}

function approval(prompt, clientMessageId, requestId = ++dialogNumber, chainedSlow = false) {
  const definitions = {
    select: { method: "select", args: ["Select approval", ["Option A", { label: "Option B", description: "Chosen fixture option" }]] },
    input: { method: "input", args: ["Input approval", "Type a value", { secret: false }] },
    editor: { method: "editor", args: ["Editor approval", "prefilled body", null, { promptStyle: true }] },
    ask: { method: "askDialog", args: [[{ id: "pick", question: "Pick one", options: [{ label: "A" }, { label: "B" }], multi: false, recommended: 0 }]] },
    form: { method: "formDialog", args: ["<form><label for=\"fixture-name\">Display name</label><input id=\"fixture-name\" name=\"displayName\" required></form>"] },
  };
  const definition = definitions[prompt];
  const id = requestId;
  pendingDialogs.set(String(id), { method: definition.method, scenario: prompt, clientMessageId, chainedSlow });
  send({ t: "ui_request", id, ...definition });
}

function artifactTurn() {
  const artifacts = [
    ["Report", "report final.md", "# Acceptance report\n\nSpaces and Unicode: café 東京.\n"],
    ["Image café", "image café.png", null],
    ["Run log", "run log.log", "sequence=1\nresult=ok\n"],
    ["Notes", "notes.txt", "Deterministic fixture text.\n"],
    ["One-page PDF", "one page.pdf", null],
  ];
  writeAcceptanceArtifacts(localRoot);
  const markdown = artifacts.map(([label, name]) => `[${label}](local://${encodeURIComponent(name)})`).join("\n\n");
  startAssistant("");
  for (const [index, [, name]] of artifacts.entries()) {
    out({ type: "host_tool_call", id: `artifact-${promptNumber}-${index}`, toolName: "open_file", arguments: { path: `local://${name}` } });
  }
  finishAssistant(markdown);
}

send({ t: "hello", proto: 1, pid: process.pid, sessionId, sessionFile, cwd });
record({ type: "start", resumed, sessionFile });
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const command = JSON.parse(line);
  record({ type: "stdin", command });
  if (command.t === "ui_response") {
    const id = String(command.id);
    const pending = pendingDialogs.get(id);
    if (!pending) return;
    pendingDialogs.delete(id);
    record({ type: "answer", id, method: pending.method, scenario: pending.scenario, clientMessageId: pending.clientMessageId ?? null, cancelled: !Object.hasOwn(command, "value"), ...(Object.hasOwn(command, "value") ? { value: command.value } : {}) });
    if (pending.chainedSlow && Object.hasOwn(command, "value")) {
      if (pending.scenario === "select") approval("input", pending.clientMessageId, undefined, true);
      return;
    }
    return end();
  }
  if (command.t !== "cmd") return;
  const { args = {} } = command;
  const reply = (data = {}) => send({ t: "res", id: command.id, ok: true, data });
  switch (command.op) {
    case "get_state":
      return reply({ sessionId, sessionFile, cwd, supportsClientMessageIds: true, isStreaming: streaming, isSettled: !streaming, isCompacting: false, queuedMessages: { steering: [], followUp: [] }, messages, todoPhases });
    case "get_subagents":
      return reply({ subagents: [...activeSubagents.values(), ...completedSubagents.values()] });
    case "get_btw_history":
      return reply({ records: [] });
    case "abort":
    case "abort_and_restore_queue":
      record({ type: "command", command: command.op });
      pendingDialogs.clear();
      if (assistant && !messages.includes(assistant)) {
        messages.push(assistant);
        persist(assistant);
        out({ type: "message_end", messageId: `a${promptNumber}`, message: assistant });
      }
      completeSubagents();
      reply({ messages: [] });
      return end();
    case "prompt": {
      const clientMessageId = args.clientMessageId;
      if (clientMessageId && seenClientMessageIds.has(clientMessageId)) return reply({ agentInvoked: false, duplicate: true });
      if (clientMessageId) seenClientMessageIds.add(clientMessageId);
      currentPrompt = args.message;
      record({ type: "prompt", message: args.message, clientMessageId: clientMessageId ?? null });
      reply({ agentInvoked: true });
      streaming = true;
      assistant = null;
      const n = ++promptNumber;
      const user = { role: "user", content: [{ type: "text", text: args.message }], timestamp: Date.now() };
      messages.push(user);
      out({ type: "agent_start" });
      const correlation = clientMessageId ? { clientMessageId } : {};
      out({ type: "message_start", messageId: `u${n}`, message: user, ...correlation });
      persist(user, clientMessageId);
      out({ type: "message_end", messageId: `u${n}`, message: user, ...correlation });
      if (["select", "input", "editor", "ask", "form"].includes(args.message)) return approval(args.message, clientMessageId);
      if (args.message === "artifacts") return artifactTurn();
      if (args.message === "soak") {
        const count = Number(process.env.OMP_MULTI_SOAK_EVENTS ?? 10_000);
        for (let index = 0; index < count; index++) out({ type: "notice", message: `soak-${index}`, soakIndex: index, ...correlation });
        return end();
      }
      emitActivity();
      startAssistant();
      if (args.message === "stop" || args.message === "abort") return;
      if (args.message === "slow") {
        approval("select", clientMessageId, undefined, true);
        timer = setInterval(() => { if (releaseFile && fs.existsSync(releaseFile)) finishAssistant(); }, 50);
        return;
      }
      timer = setTimeout(() => finishAssistant(), args.message === "stream" ? 800 : 300);
      return;
    }
    default:
      return reply();
  }
});
process.stdin.on("end", () => {
  if (multiRoot && noSession) fs.rmSync(sessionFile, { force: true });
  process.exit(0);
});
