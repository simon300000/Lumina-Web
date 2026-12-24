// SPDX-License-Identifier: AGPL-3.0-only

/** Entry of the site: prepare the service worker and the engine, then start the upstream interface. */
import axios from "axios";
import { createEngineAdapter } from "./axios_adapter";
import {
  installBeacon, installDownloads, installFetch, installImages, installServiceWorkerRequests,
} from "./browser_requests";
import { EngineClient } from "./engine_client";
import { prepareServiceWorker } from "./service_worker";

function showStartupError(error: unknown): void {
  console.error(error);
  const section = document.createElement("section");
  section.id = "lumina-startup-error";
  section.setAttribute("role", "alert");
  section.style.cssText = "max-width:40rem;margin:4rem auto;padding:1.5rem;font:16px/1.6 sans-serif";
  const title = document.createElement("h1");
  title.style.cssText = "font-size:1.25rem;margin:0 0 .75rem";
  title.textContent = "Lumina Web 无法启动 / cannot start";
  const message = document.createElement("p");
  message.textContent = error instanceof Error ? error.message : String(error);
  section.append(title, message);
  document.getElementById("root")!.replaceChildren(section);
}

async function start(): Promise<void> {
  await prepareServiceWorker();
  const engine = new EngineClient();
  await engine.start();

  // Upstream `api/client.ts` puts its job and retry adapters around axios's default adapter when it is
  // loaded, so this must happen before the interface is imported.
  axios.defaults.adapter = createEngineAdapter(engine, axios.getAdapter(axios.defaults.adapter));
  if (__LUMINA_E2E__) window.__luminaAxios = axios;
  installFetch(engine);
  installImages();
  installBeacon(engine);
  installDownloads(engine);
  installServiceWorkerRequests(engine);

  // This lowers the risk that the browser deletes user data, but does not prevent it.
  void navigator.storage.persist().catch(() => false);
  await import("@upstream/main");
}

start().catch(showStartupError);
