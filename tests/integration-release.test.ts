import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  checksumLine,
  integrationMetadata,
  resolveRunner,
  RUNNER_REPOSITORY,
  RUNNER_SHA,
  RUNNER_SHA256,
  RUNNER_TAG,
  SERVER_ASSET,
  SERVER_TARGET,
  verifyRunnerDigest,
} from "../scripts/build-integration-release";
import pin from "../omp-runner.json";
import packageJson from "../package.json";
import { installedRecoveryTag } from "../lib/recovery-release";

const root = path.join(import.meta.dir, "..");
const workflow = readFileSync(path.join(root, ".github/workflows/ompweb-integration-release.yml"), "utf8");

describe("immutable integration inputs", () => {
  test("pins the independently verified runner release and revision", () => {
    expect(pin).toEqual({ repo: "hieung1707/oh-my-pi-ompweb", tag: "v19.8.4-int.202612200926.g76e70b7" });
    expect(RUNNER_REPOSITORY).toBe(pin.repo);
    expect(RUNNER_TAG).toBe(pin.tag);
    expect(RUNNER_TAG.endsWith(`.g${RUNNER_SHA.slice(0, 7)}`)).toBe(true);
    expect(RUNNER_SHA).toBe("76e70b76e0265240c9432cdc6dfa598b49e4b13d");
    expect(RUNNER_SHA256).toBe("b86a84e44569b69a4686330456b49d96f6a7ee4b1cc21fecc41f4543da27be94");
    expect(SERVER_TARGET).toBe("bun-linux-x64-baseline");
    expect(SERVER_ASSET).toBe("ompweb-linux-x64.tar.gz");
  });

  test("verifies runner bytes rather than trusting a path or downloaded checksum alone", () => {
    const temporary = mkdtempSync(path.join(tmpdir(), "ompweb-release-test-"));
    try {
      const runner = path.join(temporary, "ompweb-omp-linux-x64");
      writeFileSync(runner, "runner fixture");
      const digest = createHash("sha256").update("runner fixture").digest("hex");
      expect(verifyRunnerDigest(runner, digest)).toBe(digest);
      expect(() => verifyRunnerDigest(runner, "0".repeat(64))).toThrow("runner SHA-256");
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  });

  test("an explicit runner never invokes the release downloader", async () => {
    const runner = path.join(tmpdir(), "already-verified-ompweb-omp");
    let downloads = 0;
    const selected = await resolveRunner({ OMP_WEB_OMP_BIN: runner }, async () => {
      downloads += 1;
      throw new Error("network fetch is forbidden with OMP_WEB_OMP_BIN");
    });
    expect(selected).toBe(path.resolve(runner));
    expect(downloads).toBe(0);
  });
});

describe("server release assets", () => {
  test("writes the canonical checksum line and complete provenance", () => {
    const uiSHA = "0123456789abcdef0123456789abcdef01234567";
    const serverSHA256 = "a".repeat(64);
    const webTag = "web-v0.8.0-int.202612201015.g0123456";
    expect(checksumLine(serverSHA256)).toBe(`${serverSHA256}  ompweb-linux-x64.tar.gz\n`);
    expect(integrationMetadata(webTag, uiSHA, serverSHA256)).toEqual({
      webTag,
      uiSHA,
      runnerRepo: RUNNER_REPOSITORY,
      runnerTag: RUNNER_TAG,
      runnerSHA: RUNNER_SHA,
      runnerSHA256: RUNNER_SHA256,
      serverSHA256,
    });
    expect(() => integrationMetadata(webTag, uiSHA.slice(0, 7), serverSHA256)).toThrow("full Git commit");
    expect(() => integrationMetadata(webTag, "abcdef0123456789abcdef0123456789abcdef01", serverSHA256)).toThrow("does not identify");
  });

  test("the existing binary builder accepts the exact integration tag", () => {
    const binaryBuilder = readFileSync(path.join(root, "scripts/build-binary.ts"), "utf8");
    const validation = binaryBuilder.match(/if \(!(\/[^\n]+\/)\.test\(releaseTag\)\)/);
    expect(validation).not.toBeNull();
    const literal = validation![1];
    const pattern = new RegExp(literal.slice(1, -1));
    expect("web-v0.8.0-int.202612201015.g0123456").toMatch(pattern);
    expect("web-v0.8.0-int.main.g0123456").not.toMatch(pattern);
    expect("web-v0.8.0-int.202612201015.g01234567").not.toMatch(pattern);
  });

  test("the runtime recovery validator accepts the integration build identity", () => {
    const temporary = mkdtempSync(path.join(tmpdir(), "ompweb-recovery-tag-test-"));
    const previous = process.env.OMP_WEB_PACKAGE_DIR;
    try {
      const releaseTag = "web-v0.8.0-int.202612201015.g0123456";
      writeFileSync(path.join(temporary, "build-info.json"), JSON.stringify({ version: packageJson.version, releaseTag }));
      process.env.OMP_WEB_PACKAGE_DIR = temporary;
      expect(installedRecoveryTag()).toBe(releaseTag);
      writeFileSync(path.join(temporary, "build-info.json"), JSON.stringify({ version: packageJson.version, releaseTag: "web-v0.8.0-int.main.g0123456" }));
      expect(() => installedRecoveryTag()).toThrow("invalid recovery release identity");
    } finally {
      if (previous === undefined) delete process.env.OMP_WEB_PACKAGE_DIR;
      else process.env.OMP_WEB_PACKAGE_DIR = previous;
      rmSync(temporary, { recursive: true, force: true });
    }
  });

  test("the builder packages the pin and validates the final archive", () => {
    const builder = readFileSync(path.join(root, "scripts/build-integration-release.ts"), "utf8");
    expect(builder).toContain('"--target", SERVER_TARGET, "--no-runner"');
    expect(builder).toContain('path.join(output, "ompweb-omp")');
    expect(builder).toContain('path.join(output, "omp-runner.json")');
    expect(builder).toContain('"scripts/check-host-release-archive.ts", archive');
    expect(builder.indexOf("verifyRunnerDigest(runner)")).toBeLessThan(builder.indexOf('"scripts/build-client.ts"'));
    expect(builder.indexOf("check-host-release-archive.ts")).toBeLessThan(builder.indexOf("sha256File(archive)"));
    expect(builder).not.toContain("fetch-runner.ts --latest");
  });
});

describe("Ubuntu integration release workflow", () => {
  test("checks out only the immutable UI commit with credential isolation", () => {
    expect(workflow).toContain("runs-on: ubuntu-latest");
    expect(workflow).toContain("branches: [integration/ompweb-0.8.0]");
    expect(workflow).toContain("ref: ${{ github.sha }}");
    expect(workflow).toContain("fetch-depth: 0");
    expect(workflow).toContain("persist-credentials: false");
    expect(workflow).toContain("actions/checkout@11d5960a326750d5838078e36cf38b85af677262");
    expect(workflow).toContain("actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020");
    expect(workflow).not.toMatch(/uses:\s+[^\s]+@(?:main|master|v\d+)\s*$/m);
  });

  test("runs both fake-runner browser acceptance and real-runner copied-session/PWA coverage", () => {
    expect(workflow).toContain("npx bun test tests/integration-release.test.ts");
    expect(workflow).toContain("npm run test:browser\n");
    expect(workflow).toContain('npm run test:browser -- --grep "drafts survive|authenticated PWA"');
    expect(workflow).toContain("OMP_WEB_OMP_BIN: ${{ env.RUNNER_PATH }}");
    expect(workflow).toContain("npx playwright install --with-deps chromium");
  });

  test("builds, smokes and preflights the exact packaged runner before publishing", () => {
    expect(workflow).toContain("bun scripts/build-integration-release.ts");
    expect(workflow).toContain("OMP_WEB_RELEASE_TAG: ${{ env.RELEASE_TAG }}");
    expect(workflow).toContain("name: Allow isolated native fixture scopes (Linux only)");
    expect(workflow).toContain("org.freedesktop.systemd1.manage-units");
    expect(workflow).toContain("systemd-run --scope --quiet --collect --no-ask-password true");
    expect(workflow).toContain("npm run smoke -- --binary release/ompweb-linux-x64/ompweb --omp \"$RUNNER_PATH\"");
    expect(workflow).toContain("OMP_WEB_DISABLE_AUTOUPDATE: \"1\"");
    expect(workflow).toContain("release/ompweb-linux-x64/ompweb preflight");
    const smoke = workflow.slice(workflow.indexOf("- name: Smoke the packaged server"), workflow.indexOf("- name: Preflight without fetching"));
    expect(smoke).not.toContain("OMP_WEB_DISABLE_AUTOUPDATE");
    expect(workflow.indexOf("npm run test:browser\n")).toBeLessThan(workflow.indexOf("bun scripts/build-integration-release.ts"));
    expect(workflow.indexOf("name: Allow isolated native fixture scopes")).toBeLessThan(workflow.indexOf("name: Smoke the packaged server"));
    expect(workflow.indexOf("bun scripts/build-integration-release.ts")).toBeLessThan(workflow.indexOf("gh release create"));
  });

  test("the release repository override cannot leak process.env into the client bundle", () => {
    const source = readFileSync(path.join(root, "lib/release-repo.ts"), "utf8");
    expect(source).toContain("globalThis.process?.env?.OMP_WEB_RELEASE_REPOSITORY");
    expect(source).not.toContain("process.env.OMP_WEB_RELEASE_REPOSITORY");
  });

  test("publishes exactly three assets to a non-draft immutable-tag release", () => {
    expect(workflow).toContain("if: github.ref == 'refs/heads/integration/ompweb-0.8.0'");
    expect(workflow).toContain('RELEASE_TAG="web-v$VERSION-int.$STAMP.g${GITHUB_SHA::7}"');
    expect(workflow).toContain('gh release create "$RELEASE_TAG" \\');
    expect(workflow).toContain('release/ompweb-linux-x64.tar.gz \\');
    expect(workflow).toContain('release/ompweb-linux-x64.tar.gz.sha256 \\');
    expect(workflow).toContain('release/ompweb-build.json \\');
    expect(workflow).toContain('--repo "$GITHUB_REPOSITORY" --target "$GITHUB_SHA" \\');
    expect(workflow).toContain("sha256sum -c ompweb-linux-x64.tar.gz.sha256");
    expect(workflow).toContain("gh release view \"$RELEASE_TAG\" --repo \"$GITHUB_REPOSITORY\" --json assets");
    expect(workflow).toContain("cmp \"$GITHUB_WORKSPACE/omp-runner.json\" ompweb-linux-x64/omp-runner.json");
    expect(workflow).toContain("b86a84e44569b69a4686330456b49d96f6a7ee4b1cc21fecc41f4543da27be94  $VERIFY/ompweb-linux-x64/ompweb-omp");
    expect(workflow).toContain("assert.deepEqual(metadata, {");
    expect(workflow).not.toMatch(/--draft|--prerelease|--latest|--clobber/);
    expect(workflow).not.toMatch(/secrets\.|GITHUB_TOKEN:\s|GH_TOKEN:\s\s*$/m);
  });
});
