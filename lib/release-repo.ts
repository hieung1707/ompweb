import packageJson from "../package.json";

/** `owner/name` of the GitHub repository whose releases ship ompweb (binaries, the omp runner): an explicit
 * integration override, otherwise package.json's `repository`. Loaded by Node/jiti and the compiled binary: no `@/` imports. */
export function releaseRepo(): string {
  const override = typeof process === "undefined" ? undefined : process.env.OMP_WEB_RELEASE_REPOSITORY;
  if (override !== undefined) {
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/.test(override)) {
      throw new Error("OMP_WEB_RELEASE_REPOSITORY must be an exact GitHub owner/repository");
    }
    return override;
  }
  const match = /github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(packageJson.repository?.url ?? "");
  if (!match) throw new Error(`package.json's repository (${packageJson.repository?.url}) is not a GitHub repository`);
  return match[1];
}
