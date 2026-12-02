// SPDX-License-Identifier: AGPL-3.0-only
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { E2E_DIST, NEXT_DIST, PRODUCTION_DIST, REPO_DIR } from "./fixtures";

const NO_REFRESH = { VITE_LUMINA_MATERIAL_SYNC_STARTUP_REFRESH: "0", VITE_LUMINA_MATERIAL_SYNC_REFRESH_INTERVAL_S: "0" };

function build(outDir: string, e2e: "0" | "1", version: "1" | "2"): void {
  execFileSync("pnpm", ["build"], {
    cwd: join(REPO_DIR, "web"),
    // A page refreshes the public catalogs when it starts, but tests may only use servers of this machine.
    // The registry tests start the refresh themselves.
    env: { ...process.env, ...NO_REFRESH, LUMINA_E2E: e2e, LUMINA_E2E_VERSION: version, LUMINA_OUT_DIR: outDir },
    stdio: ["ignore", "ignore", "inherit"],
  });
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));
  return port;
}

/** Build both versions of the test site and the normal site, and start one development server. Returns the cleanup function. */
export default async function setup(): Promise<() => Promise<void>> {
  build(E2E_DIST, "1", "1");
  build(NEXT_DIST, "1", "2");
  build(PRODUCTION_DIST, "0", "1");

  const port = await freePort();
  // Start Vite itself, so that stopping this process stops the server.
  const server = spawn(
    process.execPath,
    ["node_modules/vite/bin/vite.js", "--config", join(REPO_DIR, "web/vite.config.ts")],
    {
      cwd: join(REPO_DIR, "upstream/frontend"),
      // Same as the builds: the development server must not refresh the public catalogs by itself.
      env: { ...process.env, ...NO_REFRESH, LUMINA_E2E: "1", PORT: String(port) },
      stdio: ["ignore", "ignore", "inherit"],
    },
  );
  const stopped = new Promise<void>((done) => server.once("exit", () => done()));
  const stop = async () => {
    server.kill();
    await stopped;
  };
  process.env.LUMINA_DEV_URL = `http://localhost:${port}`;
  for (let attempt = 0; attempt < 150; attempt++) {
    if (server.exitCode !== null) throw new Error("The development server did not start");
    if (await fetch(`http://127.0.0.1:${port}/sw.js`).then((response) => response.ok, () => false)) return stop;
    await new Promise((done) => setTimeout(done, 200));
  }
  await stop();
  throw new Error("The development server did not answer");
}
