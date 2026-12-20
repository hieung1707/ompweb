import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

export default async function globalSetup() {
  const root = process.env.OMP_MULTI_ROOT;
  if (!root) throw new Error("Playwright configuration did not create OMP_MULTI_ROOT");
  const metadataPath = join(root, "browser-fixture.json");
  if (!existsSync(metadataPath)) throw new Error(`Missing deterministic browser fixture: ${metadataPath}`);
  const metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
  if (!existsSync(metadata.sessionFile)) throw new Error("The copied schema-v3 session is missing");
  if (!metadata.sessionId || !metadata.releaseFile || !metadata.password) throw new Error("Incomplete browser fixture metadata");

  return async () => {
    if (process.env.OMP_MULTI_FIXTURE_OWNED === "1") rmSync(root, { recursive: true, force: true });
  };
}
