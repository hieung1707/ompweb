import { expect, test, type BrowserContext, type Download, type Locator, type Page } from "@playwright/test";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { selectAcceptanceSession } from "../tests/fixtures/acceptance-fixtures.mjs";

const root = process.env.OMP_MULTI_ROOT!;
let metadata = JSON.parse(readFileSync(join(root, "browser-fixture.json"), "utf8")) as {
  sessionId: string;
  sessionFile: string;
  project: string;
  releaseFile: string;
  password: string;
  artifacts: Array<{ name: string; path: string; kind: string }>;
};
const mobile = () => test.info().project.name === "mobile-390";
const testTitles = [
  "stream, plan/tool/subagents, approvals, stop/abort, export, artifacts and mobile keyboard remain usable",
  "slow select/input replay completes once after fixture release without prompt replay",
  "drafts survive same-tab reload but are not claimed by a new browser context",
  "authenticated PWA resources succeed and offline launch has no cached application shell",
];
const sessionUrl = () => `/?session=${encodeURIComponent(metadata.sessionId)}`;

function records() {
  return readdirSync(join(root, "logs"))
    .filter((name) => name.endsWith(".jsonl"))
    .flatMap((name) => readFileSync(join(root, "logs", name), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)))
    .filter((entry) => entry.sessionId === metadata.sessionId);
}

async function authenticate(page: Page) {
  await page.goto("/");
  const password = page.getByLabel("Password", { exact: true });
  if (await password.isVisible()) {
    await password.fill(metadata.password);
    await page.getByRole("button", { name: "Unlock workspace", exact: true }).click();
  }
  await expect(page.getByText("New Session", { exact: true }).first()).toBeVisible();
}

async function selectSession(page: Page) {
  await page.goto(sessionUrl());
  const composer = page.getByRole("textbox", { name: "Message composer" });
  await expect(composer).toBeVisible();
  await expect(page.getByText("Copied acceptance session", { exact: true }).first()).toBeVisible();
  await expect.poll(() => readdirSync(dirname(metadata.sessionFile)).filter((name) => name.includes(metadata.sessionId) && name.endsWith(".jsonl")).length).toBe(1);
}

async function noOverflow(page: Page) {
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
}

async function sendPrompt(page: Page, prompt: string) {
  const composer = page.getByRole("textbox", { name: "Message composer" });
  await composer.focus();
  await expect(composer).toBeFocused();
  await composer.fill(prompt);
  if (mobile()) await page.getByRole("button", { name: "Send", exact: true }).click();
  else await composer.press("Enter");
}

async function reachable(page: Page, locator: Locator) {
  await locator.scrollIntoViewIfNeeded();
  await expect(locator).toBeVisible();
  await expect(locator).toBeInViewport();
  await noOverflow(page);
}

async function keyboardResize(page: Page, action: Locator) {
  if (!mobile()) return;
  await page.setViewportSize({ width: 390, height: 500 });
  await reachable(page, action);
}

async function restoreViewport(page: Page) {
  if (mobile()) await page.setViewportSize({ width: 390, height: 844 });
}

async function answerApproval(page: Page, scenario: string) {
  const answeredBefore = records().filter((entry) => entry.type === "answer" && entry.scenario === scenario && !entry.cancelled).length;
  const cancelledBefore = records().filter((entry) => entry.type === "answer" && entry.scenario === scenario && entry.cancelled).length;
  await sendPrompt(page, scenario);
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  let action;
  if (scenario === "select") {
    action = dialog.getByRole("button", { name: /^Option B/ });
    await keyboardResize(page, action);
    await action.click();
    action = dialog.getByRole("button", { name: "Next", exact: true });
    await keyboardResize(page, action);
    await action.click();
  } else if (scenario === "input") {
    await dialog.getByRole("textbox", { name: "Input approval" }).fill("accepted input");
    action = dialog.getByRole("button", { name: "Submit", exact: true });
    await keyboardResize(page, action);
    await action.click();
  } else if (scenario === "editor") {
    await dialog.getByRole("textbox", { name: "Editor approval" }).fill("accepted editor body");
    action = dialog.getByRole("button", { name: "Submit", exact: true });
    await keyboardResize(page, action);
    await action.click();
  } else if (scenario === "ask") {
    const choice = dialog.getByRole("radio", { name: /B/ });
    await keyboardResize(page, choice);
    await choice.check();
    action = dialog.getByRole("button", { name: "Submit", exact: true });
    await keyboardResize(page, action);
    await action.click();
  } else if (scenario === "form") {
    await dialog.getByLabel("Display name").fill("Ada Lovelace");
    action = dialog.getByRole("button", { name: "Submit", exact: true });
    await keyboardResize(page, action);
    await action.click();
  } else {
    throw new Error(`Unknown approval scenario: ${scenario}`);
  }
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => records().filter((entry) => entry.type === "answer" && entry.scenario === scenario && !entry.cancelled).length).toBe(answeredBefore + 1);
  const answer = records().filter((entry) => entry.type === "answer" && entry.scenario === scenario && !entry.cancelled).at(-1)!;
  const duplicate = await page.request.post(`/api/agent/${metadata.sessionId}`, { data: { type: "ui_response", id: answer.id, value: answer.value } });
  expect(duplicate.status()).toBe(200);
  await expect.poll(() => records().filter((entry) => entry.type === "stdin" && entry.command?.t === "ui_response" && String(entry.command.id) === String(answer.id)).length).toBe(1);
  await restoreViewport(page);

  await sendPrompt(page, scenario);
  await expect(dialog).toBeVisible();
  const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
  await keyboardResize(page, cancel);
  await cancel.click();
  await expect(dialog).toHaveCount(0);
  await restoreViewport(page);
  await expect.poll(() => records().filter((entry) => entry.type === "answer" && entry.scenario === scenario && entry.cancelled).length).toBe(cancelledBefore + 1);
  await noOverflow(page);
}

async function downloadExport(page: Page): Promise<Download> {
  const pending = page.waitForEvent("download");
  const history = page.getByRole("button", { name: "Full history", exact: true });
  if (!await history.isVisible()) {
    const overflow = page.locator("details.shell-topbar-overflow > summary");
    await overflow.click();
  }
  await history.click();
  const download = await pending;
  expect(download.suggestedFilename()).toMatch(/\.html$/);
  expect(await download.failure()).toBeNull();
  return download;
}

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const slot = testTitles.indexOf(test.info().title);
  if (slot < 0) throw new Error(`No isolated session slot for ${test.info().title}`);
  metadata = { ...metadata, ...selectAcceptanceSession(root, slot + (mobile() ? 0 : testTitles.length)) };
  rmSync(metadata.releaseFile, { force: true });
  await authenticate(page);
  await selectSession(page);
});

test("stream, plan/tool/subagents, approvals, stop/abort, export, artifacts and mobile keyboard remain usable", async ({ page }) => {
  test.setTimeout(180_000);
  await noOverflow(page);
  if (mobile()) {
    const composer = page.getByRole("textbox", { name: "Message composer" });
    await composer.focus();
    await page.setViewportSize({ width: 390, height: 500 });
    await expect(composer).toBeFocused();
    await reachable(page, composer);
    await restoreViewport(page);
  }

  await sendPrompt(page, "stream");
  await page.getByRole("button", { name: /^Tasks/ }).click();
  await expect(page.getByText("Inspect acceptance plan", { exact: true }).last()).toBeVisible();
  await page.getByRole("button", { name: /Completed 1 step/ }).click();
  await expect(page.getByText("read", { exact: true }).first()).toBeVisible();
  await page.getByRole("button", { name: /^Subagents/ }).click();
  await page.getByRole("button", { name: "Completed (4)", exact: true }).click();
  for (const id of ["WorkerOne", "WorkerTwo", "WorkerThree", "WorkerFour"]) {
    await expect(page.getByRole("button", { name: new RegExp(`^${id} \\(`) })).toBeVisible();
  }
  await page.getByRole("button", { name: /^WorkerOne \(/ }).click();
  await expect(page).toHaveURL(/subagent=WorkerOne/);
  await page.goto(sessionUrl());
  await expect(page.getByRole("textbox", { name: "Message composer" })).toBeVisible();
  await expect(page.getByText("one two", { exact: true }).last()).toBeVisible();
  await page.getByRole("button", { name: /Completed 1 step/ }).click();
  await page.getByRole("button", { name: /read shared\.txt/ }).click();
  await expect(page.getByText("shared.txt", { exact: true }).last()).toBeVisible();
  await page.getByText("shared.txt", { exact: true }).last().click();
  await expect(page.getByText("one shared result", { exact: true }).last()).toBeVisible();
  if (mobile()) await page.getByRole("button", { name: "Hide file panel", exact: true }).click();
  await noOverflow(page);

  for (const scenario of ["select", "input", "editor", "ask", "form"]) {
    await answerApproval(page, scenario);
  }

  await sendPrompt(page, "stop");
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
  await sendPrompt(page, "abort");
  const abortResponse = await page.request.post(`/api/agent/${metadata.sessionId}`, { data: { type: "abort" } });
  expect(abortResponse.status()).toBe(200);
  await expect(page.getByRole("button", { name: /Stop/ })).toHaveCount(0);
  await expect.poll(() => records().filter((entry) => entry.type === "command").map((entry) => entry.command)).toEqual(["abort_and_restore_queue", "abort"]);
  for (const line of readFileSync(metadata.sessionFile, "utf8").trim().split("\n")) JSON.parse(line);
  await downloadExport(page);
  metadata = { ...metadata, ...selectAcceptanceSession(root, mobile() ? 8 : 9) };
  await page.goto(`/?session=${metadata.sessionId}`);
  await expect(page.getByRole("textbox", { name: "Message composer" })).toBeVisible();
  await sendPrompt(page, "artifacts");
  const expectedTypes = ["application/json", "image/png", "application/json", "application/json", "application/pdf"];
  for (const [index, artifact] of metadata.artifacts.entries()) {
    const tab = page.getByRole("tab").filter({ hasText: artifact.name }).first();
    await expect(tab).toBeVisible();
    await tab.click();
    if (artifact.kind === "report") {
      await expect(page.getByText("Spaces and Unicode: café 東京.", { exact: true })).toBeVisible();
    } else if (artifact.kind === "image") {
      const image = page.locator('img[alt$="/image café.png"]');
      await expect(image).toBeVisible();
      await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBeGreaterThan(0);
    } else if (artifact.kind === "log") {
      await expect(page.getByText("sequence=1", { exact: true }).last()).toBeVisible();
      await expect(page.getByText("result=ok", { exact: true }).last()).toBeVisible();
    } else if (artifact.kind === "text") {
      await expect(page.getByText("Deterministic fixture text.", { exact: true }).last()).toBeVisible();
    } else if (artifact.kind === "pdf") {
      const viewer = page.locator('iframe[title*="one page.pdf"]');
      await expect(viewer).toBeVisible();
      await expect(viewer).toHaveAttribute("src", /\/api\/files\//);
    }
    const encodedPath = artifact.path.split("/").filter(Boolean).map(encodeURIComponent).join("/");
    const response = await page.request.get(`/api/files/${encodedPath}?type=read&hostId=local&sessionId=${metadata.sessionId}`);
    expect(response.status()).toBe(200);
    expect(response.headers()["content-type"]).toContain(expectedTypes[index]);
    await noOverflow(page);
  }
});

test("slow select/input replay completes once after fixture release without prompt replay", async ({ page }) => {
  await sendPrompt(page, "slow");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: /^Option B/ }).click();
  await dialog.getByRole("button", { name: "Next", exact: true }).click();
  await expect(dialog.getByRole("textbox", { name: "Input approval" })).toBeVisible();
  await expect.poll(() => records().filter((entry) => entry.type === "answer" && entry.scenario === "select" && !entry.cancelled).length).toBe(1);
  const selectAnswer = records().find((entry) => entry.type === "answer" && entry.scenario === "select" && !entry.cancelled);
  expect(selectAnswer.id).toMatch(/^[1-9]\d*$/);
  expect(Number.isSafeInteger(Number(selectAnswer.id))).toBe(true);
  await expect.poll(() => records().find((entry) => entry.type === "prompt" && entry.message === "slow")?.clientMessageId).toBeTruthy();
  const outboxId = records().find((entry) => entry.type === "prompt" && entry.message === "slow").clientMessageId;

  // Wait for the real native hand-off, not for the slow turn to finish. Replaying the same outbox_add is
  // idempotent and exposes its settlement, runner correlation and PID without racing the first dispatch.
  const scopeResponse = await page.request.post(`/api/agent/${metadata.sessionId}`, { data: { type: "outbox_scope" } });
  expect(scopeResponse.status()).toBe(200);
  const { data: { scope } } = await scopeResponse.json();
  await expect.poll(async () => {
    const response = await page.request.post(`/api/agent/${metadata.sessionId}`, {
      data: { type: "outbox_add", id: outboxId, scope, mode: "prompt", message: "slow" },
    });
    expect(response.status()).toBe(200);
    const { data: { entry } } = await response.json();
    return entry.state === "delivered" ? entry.settlement : entry.state;
  }).toBe("native");
  const submittedPrompt = records().find((entry) => entry.type === "prompt" && entry.message === "slow");
  expect(submittedPrompt?.clientMessageId).toBe(outboxId);
  const beforeReload = records().filter((entry) => entry.type === "prompt" && entry.message === "slow")
    .map(({ clientMessageId, pid }) => ({ clientMessageId, pid }));
  expect(beforeReload).toEqual([{ clientMessageId: submittedPrompt.clientMessageId, pid: submittedPrompt.pid }]);

  await page.reload();
  const replayedInput = dialog.getByRole("textbox", { name: "Input approval" });
  await expect(replayedInput).toBeVisible();
  await expect.poll(() => records().filter((entry) => entry.type === "prompt" && entry.message === "slow")
    .map(({ clientMessageId, pid }) => ({ clientMessageId, pid }))).toEqual(beforeReload);
  await replayedInput.fill("accepted slow input");
  await dialog.getByRole("button", { name: "Submit", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => records().filter((entry) => entry.type === "answer" && entry.scenario === "input" && !entry.cancelled).length).toBe(1);
  const inputAnswer = records().find((entry) => entry.type === "answer" && entry.scenario === "input" && !entry.cancelled);
  expect(inputAnswer.id).toMatch(/^[1-9]\d*$/);
  expect(Number.isSafeInteger(Number(inputAnswer.id))).toBe(true);
  expect(inputAnswer.id).not.toBe(selectAnswer.id);
  for (const answer of [selectAnswer, inputAnswer]) {
    const replay = await page.request.post(`/api/agent/${metadata.sessionId}`, { data: { type: "ui_response", id: answer.id, value: answer.value } });
    expect(replay.status()).toBe(200);
    await expect.poll(() => records().filter((entry) => entry.type === "stdin" && entry.command?.t === "ui_response" && String(entry.command.id) === String(answer.id)).length).toBe(1);
  }
  expect(records().filter((entry) => entry.type === "event" && entry.event?.type === "session_settled")).toHaveLength(0);

  mkdirSync(dirname(metadata.releaseFile), { recursive: true });
  writeFileSync(metadata.releaseFile, "release\n");
  await expect(page.getByText("one two", { exact: true }).last()).toBeVisible();
  await expect.poll(() => records().filter((entry) => entry.type === "event" && entry.event?.type === "session_settled").length).toBe(1);
  expect(records().filter((entry) => entry.type === "prompt" && entry.message === "slow")
    .map(({ clientMessageId, pid }) => ({ clientMessageId, pid }))).toEqual(beforeReload);
  await noOverflow(page);
});

test("drafts survive same-tab reload but are not claimed by a new browser context", async ({ page, browser }) => {
  const composer = page.getByRole("textbox", { name: "Message composer" });
  await composer.fill("same-tab draft");
  await page.reload();
  await expect(page.getByRole("textbox", { name: "Message composer" })).toHaveValue("same-tab draft");

  const context: BrowserContext = await browser.newContext({ viewport: test.info().project.use.viewport });
  try {
    const other = await context.newPage();
    await other.emulateMedia({ reducedMotion: "reduce" });
    await authenticate(other);
    await other.goto(sessionUrl());
    await expect(other.getByRole("textbox", { name: "Message composer" })).toHaveValue("");
  } finally { await context.close(); }
});

test("authenticated PWA resources succeed and offline launch has no cached application shell", async ({ page, context }) => {
  const manifestResponse = await page.request.get("/api/manifest");
  expect(manifestResponse.status()).toBe(200);
  const manifest = await manifestResponse.json();
  expect(manifest.display).toBe("standalone");
  expect(manifest.icons).toHaveLength(2);
  for (const icon of manifest.icons) {
    expect(icon.src).toMatch(/^data:image\/png;base64,/);
    expect(Buffer.from(icon.src.split(",")[1], "base64").subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  }
  const worker = await page.request.get("/sw.js");
  expect(worker.status()).toBe(200);
  expect(worker.headers()["content-type"]).toContain("javascript");
  await expect.poll(() => page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length)).toBeGreaterThan(0);
  const cachedShells = await page.evaluate(async () => {
    const names = await caches.keys();
    const matches: string[] = [];
    for (const name of names) {
      const cache = await caches.open(name);
      for (const request of await cache.keys()) {
        const url = new URL(request.url);
        if (url.pathname === "/" || url.pathname === "/index.html") matches.push(request.url);
      }
    }
    return matches;
  });
  expect(cachedShells).toEqual([]);

  await context.setOffline(true);
  let navigationError = "";
  try {
    await page.goto("/", { waitUntil: "domcontentloaded" });
  } catch (error) {
    navigationError = String(error);
  }
  const browserError = await page.locator("body").textContent().catch(() => "");
  expect(navigationError.includes("ERR_INTERNET_DISCONNECTED") || browserError?.includes("ERR_INTERNET_DISCONNECTED") || page.url().startsWith("chrome-error://")).toBe(true);
  await expect(page.locator("#root")).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "Message composer" })).toHaveCount(0);
  await context.setOffline(false);
});
