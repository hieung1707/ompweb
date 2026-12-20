// Build the immutable Linux x64 integration release. The runner pin and its independently verified digest are source
// inputs; the UI commit and web tag identify this exact build. OMP_WEB_OMP_BIN may supply the already-downloaded runner,
// in which case this script performs no runner release fetch.
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import packageJson from "../package.json";
import runnerPin from "../omp-runner.json";
import { pinnedRunner } from "./fetch-runner";

export const RUNNER_REPOSITORY = "hieung1707/oh-my-pi-ompweb";
export const RUNNER_TAG = "v19.8.4-int.202612200926.g76e70b7";
export const RUNNER_SHA = "76e70b76e0265240c9432cdc6dfa598b49e4b13d";
export const RUNNER_SHA256 = "b86a84e44569b69a4686330456b49d96f6a7ee4b1cc21fecc41f4543da27be94";
export const SERVER_ASSET = "ompweb-linux-x64.tar.gz";
export const SERVER_TARGET = "bun-linux-x64-baseline";

const root = path.join(import.meta.dir, "..");
const release = path.join(root, "release");
const output = path.join(release, "ompweb-linux-x64");

export function sha256File(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

export function verifyRunnerDigest(file: string, expected = RUNNER_SHA256): string {
  const actual = sha256File(file);
  if (actual !== expected) throw new Error(`${file}: runner SHA-256 ${actual}, expected ${expected}`);
  return actual;
}

/** An explicit runner is authoritative: do not even call the pinned-release downloader in that case. */
export async function resolveRunner(
  env: NodeJS.ProcessEnv = process.env,
  download: () => Promise<string> = () => pinnedRunner("linux-x64"),
): Promise<string> {
  return env.OMP_WEB_OMP_BIN ? path.resolve(env.OMP_WEB_OMP_BIN) : download();
}

export function checksumLine(digest: string): string {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid server SHA-256");
  return `${digest}  ${SERVER_ASSET}\n`;
}

export function integrationMetadata(webTag: string, uiSHA: string, serverSHA256: string) {
  if (!/^[a-f0-9]{40}$/.test(uiSHA)) throw new Error("The UI revision must be a full Git commit");
  const tag = /^web-v(\d+\.\d+\.\d+)-int\.\d{12}\.g[a-f0-9]{7}$/.exec(webTag);
  if (!tag || tag[1] !== packageJson.version || !webTag.endsWith(`.g${uiSHA.slice(0, 7)}`)) {
    throw new Error("The web tag does not identify this UI revision");
  }
  checksumLine(serverSHA256);
  return {
    webTag,
    uiSHA,
    runnerRepo: RUNNER_REPOSITORY,
    runnerTag: RUNNER_TAG,
    runnerSHA: RUNNER_SHA,
    runnerSHA256: RUNNER_SHA256,
    serverSHA256,
  };
}

function run(command: string[], env: NodeJS.ProcessEnv = process.env): void {
  const child = Bun.spawnSync(command, { cwd: root, env, stdin: "ignore", stdout: "inherit", stderr: "inherit" });
  if (child.exitCode !== 0) throw new Error(`${command.join(" ")} exited with ${child.exitCode}`);
}

function uiRevision(): string {
  const fromEnv = process.env.UI_SHA ?? process.env.GITHUB_SHA;
  if (fromEnv) {
    if (!/^[a-f0-9]{40}$/.test(fromEnv)) throw new Error("UI_SHA/GITHUB_SHA must be a full lowercase Git commit");
    return fromEnv;
  }
  const result = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: root, stdout: "pipe", stderr: "inherit" });
  if (result.exitCode !== 0) throw new Error("Unable to resolve the UI revision");
  return result.stdout.toString().trim();
}

if (import.meta.main) {
  if (runnerPin.repo !== RUNNER_REPOSITORY || runnerPin.tag !== RUNNER_TAG) {
    throw new Error(`omp-runner.json must pin ${RUNNER_REPOSITORY} ${RUNNER_TAG}`);
  }
  const uiSHA = uiRevision();
  const webTag = process.env.OMP_WEB_RELEASE_TAG;
  if (!webTag) throw new Error("OMP_WEB_RELEASE_TAG is required");

  const runner = await resolveRunner();
  verifyRunnerDigest(runner);
  // The ordinary binary builder owns compilation, redistribution licences and the baseline target. Build without its
  // fetch step, then add the verified runner and pin before recreating and validating the final host-update archive.
  const buildEnv = { ...process.env, OMP_WEB_OMP_BIN: runner };
  run(["bun", "scripts/build-client.ts"], buildEnv);
  run(["bun", "scripts/build-binary.ts", "--target", SERVER_TARGET, "--no-runner"], buildEnv);
  copyFileSync(runner, path.join(output, "ompweb-omp"));
  chmodSync(path.join(output, "ompweb-omp"), 0o755);
  copyFileSync(path.join(root, "omp-runner.json"), path.join(output, "omp-runner.json"));

  const archive = path.join(release, SERVER_ASSET);
  rmSync(archive, { force: true });
  const tar = Bun.spawnSync(["tar", "-czf", SERVER_ASSET, "ompweb-linux-x64"], {
    cwd: release,
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  });
  if (tar.exitCode !== 0) throw new Error(`tar exited with ${tar.exitCode}`);
  run(["bun", "scripts/check-host-release-archive.ts", archive], buildEnv);

  const serverSHA256 = sha256File(archive);
  writeFileSync(`${archive}.sha256`, checksumLine(serverSHA256));
  writeFileSync(path.join(release, "ompweb-build.json"), `${JSON.stringify(integrationMetadata(webTag, uiSHA, serverSHA256), null, 2)}\n`);
  console.log(`built ${SERVER_ASSET} ${serverSHA256}`);
}
