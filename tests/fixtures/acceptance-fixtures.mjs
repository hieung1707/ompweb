import { scryptSync } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const SESSION_ID = "ba7c0e5e-0000-4000-8000-000000000004";
export const SESSION_IDS = [
  SESSION_ID,
  "ba7c0e5e-0000-4000-8000-000000000005",
  "ba7c0e5e-0000-4000-8000-000000000006",
];
export const BROWSER_SESSION_IDS = Array.from({ length: 8 }, (_, index) => `ba7c0e5e-0000-4000-8000-${String(0x101 + index).padStart(12, "0")}`);
export const BROWSER_PASSWORD = "ompweb-fixture-password";
export const APPROVAL_SCENARIOS = [
  {
    prompt: "select",
    method: "select",
    args: ["Select approval", ["Option A", { label: "Option B", description: "Chosen fixture option" }]],
    answer: "Option B",
  },
  {
    prompt: "input",
    method: "input",
    args: ["Input approval", "Type a value", { secret: false }],
    answer: "accepted input",
  },
  {
    prompt: "editor",
    method: "editor",
    args: ["Editor approval", "prefilled body", null, { promptStyle: true }],
    answer: "accepted editor body",
  },
  {
    prompt: "ask",
    method: "askDialog",
    args: [[{ id: "pick", question: "Pick one", options: [{ label: "A" }, { label: "B" }], multi: false, recommended: 0 }]],
    answer: { kind: "submit", results: [{ id: "pick", question: "Pick one", options: ["A", "B"], multi: false, selectedOptions: ["B"] }] },
  },
  {
    prompt: "form",
    method: "formDialog",
    args: ["<form><label for=\"fixture-name\">Display name</label><input id=\"fixture-name\" name=\"displayName\" required></form>"],
    answer: { data: { displayName: "Ada Lovelace" } },
  },
];

const fixtureDir = dirname(fileURLToPath(import.meta.url));
export const RUNNER_PATH = join(fixtureDir, "multi-server-omp.mjs");
const SESSION_TEMPLATE = join(fixtureDir, "session-v3.jsonl");
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");

function pdfBytes() {
  const stream = "BT /F1 18 Tf 72 720 Td (Fixture one-page PDF) Tj ET\n";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream`,
  ];
  let output = "%PDF-1.4\n";
  const offsets = [0];
  for (let index = 0; index < objects.length; index++) {
    offsets.push(Buffer.byteLength(output));
    output += `${index + 1} 0 obj\n${objects[index]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(output);
  output += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) output += `${String(offset).padStart(10, "0")} 00000 n \n`;
  output += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(output, "ascii");
}

function passwordHash() {
  const salt = Buffer.from("ompweb-fixture!!");
  const digest = scryptSync(BROWSER_PASSWORD, salt, 32, { N: 2 ** 12, r: 8, p: 1, maxmem: 16 * 1024 * 1024 });
  return `scrypt$12$8$1$${salt.toString("base64url")}$${digest.toString("base64url")}`;
}

export function writeAcceptanceArtifacts(localRoot) {
  mkdirSync(localRoot, { recursive: true });
  const artifacts = [
    { kind: "report", name: "report final.md", path: join(localRoot, "report final.md"), bytes: Buffer.from("# Acceptance report\n\nSpaces and Unicode: café 東京.\n") },
    { kind: "image", name: "image café.png", path: join(localRoot, "image café.png"), bytes: PNG },
    { kind: "log", name: "run log.log", path: join(localRoot, "run log.log"), bytes: Buffer.from("sequence=1\nresult=ok\n") },
    { kind: "text", name: "notes.txt", path: join(localRoot, "notes.txt"), bytes: Buffer.from("Deterministic fixture text.\n") },
    { kind: "pdf", name: "one page.pdf", path: join(localRoot, "one page.pdf"), bytes: pdfBytes() },
  ];
  for (const artifact of artifacts) writeFileSync(artifact.path, artifact.bytes);
  return artifacts;
}

export function createAcceptanceFixture(root, options = {}) {
  const sessionIds = options.sessionIds ?? [SESSION_ID];
  const home = join(root, "home");
  const agentDir = join(home, ".omp", "agent");
  const project = join(root, "project");
  const sessionDir = join(agentDir, "sessions", "--fixture--");
  const logDir = join(root, "logs");
  for (const dir of [home, agentDir, project, sessionDir, logDir, join(root, "releases")]) mkdirSync(dir, { recursive: true });

  const sessionFiles = [];
  const sessions = [];
  for (const [index, sessionId] of sessionIds.entries()) {
    const sessionFile = join(sessionDir, `2026-01-0${index + 1}_${sessionId}.jsonl`);
    const template = readFileSync(SESSION_TEMPLATE, "utf8")
      .replaceAll("__OMP_FIXTURE_SESSION_ID__", sessionId)
      .replaceAll("__OMP_FIXTURE_PROJECT__", project);
    writeFileSync(sessionFile, template);
    sessionFiles.push(sessionFile);
    const localRoot = join(sessionDir, basename(sessionFile, ".jsonl"), "local");
    const artifacts = writeAcceptanceArtifacts(localRoot);
    sessions.push({ sessionId, sessionFile, localRoot, releaseFile: join(root, "releases", sessionId), artifacts });
  }

  chmodSync(RUNNER_PATH, 0o755);
  const env = {
    HOME: home,
    USERPROFILE: home,
    PI_CODING_AGENT_DIR: agentDir,
    NODE_ENV: "production",
    OMP_WEB_OMP_BIN: RUNNER_PATH,
    OMP_MULTI_ROOT: root,
    OMP_MULTI_WITH_DAEMON: "1",
    OMP_MULTI_RELEASE_FILE: sessions[0].releaseFile,
    OMP_WEB_DISABLE_AUTOUPDATE: "1",
    OMP_WEB_NO_OPEN: "1",
    OMP_WEB_DISCONNECT_DESTROY_MS: "0",
    OMP_WEB_PASSWORD: "",
    OMP_WEB_PASSWORD_HASH: passwordHash(),
    OMP_WEB_TRUSTED_HEADER_SECRET: "",
    OMP_WEB_TRUSTED_HEADER_SHA256: "",
    ...options.env,
  };
  const metadata = {
    ...sessions[0],
    home,
    agentDir,
    project,
    logDir,
    password: BROWSER_PASSWORD,
    sessionFiles,
    sessions,
  };
  writeFileSync(join(root, "browser-fixture.json"), JSON.stringify(metadata, null, 2));
  return { root, home, agentDir, project, logDir, env, ...metadata };
}

export function selectAcceptanceSession(root, slot) {
  const path = join(root, "browser-fixture.json");
  const metadata = JSON.parse(readFileSync(path, "utf8"));
  const session = metadata.sessions[slot];
  if (!session) throw new Error(`No isolated browser session was pre-created for slot ${slot}`);
  writeFileSync(path, JSON.stringify({ ...metadata, ...session }, null, 2));
  return session;
}

export function readRunnerRecords(root, sessionId) {
  const logDir = join(root, "logs");
  if (!existsSync(logDir)) return [];
  return readdirSync(logDir)
    .filter((name) => name.endsWith(".jsonl"))
    .flatMap((name) => readFileSync(join(logDir, name), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)))
    .filter((entry) => sessionId === undefined || entry.sessionId === sessionId);
}
