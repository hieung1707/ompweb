// A separate module/global registry per web server, with real routes and host bootstrap.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startProduction } from "../../server/app";

const server = await startProduction({ port: Number(process.env.OMP_MULTI_PORT ?? 0), hostname: "127.0.0.1" });
// This fixture runs under the production Bun runtime. The host daemon itself stays on the same
// pure-Node-compatible entrypoint used by lib/hosts/multi-server.integration.test.mjs.
const daemon = process.env.OMP_MULTI_WITH_DAEMON === "1" ? spawn(process.execPath, [fileURLToPath(new URL("../../bin/omp-web-host.js", import.meta.url))], {
  cwd: fileURLToPath(new URL("../../", import.meta.url)),
  env: { ...process.env },
  stdio: ["ignore", "pipe", "pipe"],
}) : null;
let daemonOutput = "";
let stopping = false;
if (daemon) {
  for (const pipe of [daemon.stdout, daemon.stderr]) {
    pipe.on("data", (chunk) => {
      const text = String(chunk);
      daemonOutput = `${daemonOutput}${text}`.slice(-16_000);
      process.stderr.write(`[multi-server-daemon] ${text}`);
    });
  }
  daemon.on("error", (error) => console.error(`[multi-server-daemon] spawn failed: ${error.message}`));
  daemon.on("exit", (code, signal) => {
    if (!stopping) console.error(`[multi-server-daemon] exited early (code=${code}, signal=${signal})\n${daemonOutput}`);
  });
}

async function stopDaemon() {
  if (!daemon || daemon.exitCode !== null || daemon.signalCode !== null) return;
  const { promise, resolve } = Promise.withResolvers<void>();
  daemon.once("exit", resolve);
  daemon.kill("SIGTERM");
  const forced = setTimeout(() => daemon.kill("SIGKILL"), 5_000);
  await promise;
  clearTimeout(forced);
}

async function shutdown() {
  if (stopping) return;
  stopping = true;
  server.stop();
  await stopDaemon();
}
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => void shutdown().then(() => process.exit(0)));
}
process.once("exit", () => {
  if (daemon && daemon.exitCode === null && daemon.signalCode === null) daemon.kill("SIGTERM");
});
console.log(`MULTI_SERVER_PORT=${server.port}`);
