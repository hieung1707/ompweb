import { defineConfig } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BROWSER_SESSION_IDS, createAcceptanceFixture } from "./tests/fixtures/acceptance-fixtures.mjs";

const repo = dirname(fileURLToPath(import.meta.url));
const owned = !process.env.OMP_MULTI_ROOT;
const root = process.env.OMP_MULTI_ROOT ?? mkdtempSync(join(tmpdir(), "ompweb-playwright-"));
process.env.OMP_MULTI_ROOT = root;
process.env.OMP_MULTI_FIXTURE_OWNED = owned ? "1" : "0";
const fixture = createAcceptanceFixture(root, {
  sessionIds: BROWSER_SESSION_IDS,
  env: process.env.OMP_WEB_OMP_BIN ? { OMP_WEB_OMP_BIN: process.env.OMP_WEB_OMP_BIN } : {},
});
const port = Number(process.env.OMP_MULTI_PORT ?? 30179);
const baseURL = `http://127.0.0.1:${port}`;
process.env.OMPWEB_TEST_BASE_URL = baseURL;

export default defineConfig({
  testDir: join(repo, "e2e"),
  testMatch: "**/*.spec.mts",
  globalSetup: join(repo, "e2e", "global-setup.mts"),
  fullyParallel: false,
  workers: 1,
  forbidOnly: true,
  retries: 0,
  reporter: "list",
  use: {
    baseURL,
    browserName: "chromium",
    headless: true,
    acceptDownloads: true,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "off",
  },
  projects: [
    {
      name: "mobile-390",
      use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, reducedMotion: "reduce" },
    },
    {
      name: "desktop-1440",
      use: { viewport: { width: 1440, height: 1000 }, reducedMotion: "reduce" },
    },
  ],
  webServer: {
    command: "bun scripts/build-client.ts && bun tests/fixtures/multi-server-app.ts",
    cwd: repo,
    url: baseURL,
    reuseExistingServer: false,
    timeout: 120_000,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      ...fixture.env,
      OMP_MULTI_PORT: String(port),
      OMP_WEB_PACKAGE_DIR: repo,
    },
  },
});
