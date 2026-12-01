// SPDX-License-Identifier: AGPL-3.0-only
// The outer Worker, in the role of the app's compute Worker. It loads the module once and records what
// happens to the Workers that it starts.
const LIMIT_MS = 15_000; // only ends the wait of this test; a Worker that has not started by then is "stuck"
const now = () => performance.timeOrigin + performance.now();
const events = [];
let workers = 0;

const NativeWorker = globalThis.Worker;
globalThis.Worker = class extends NativeWorker {
  constructor(url, options) {
    super(url, options);
    const id = workers++;
    const record = (type, detail = "") => events.push({ id, type, detail, time: now() });
    record("created", String(url).replace(location.origin, "").replace(/^blob:.*/, "blob:"));
    this.addEventListener("message", () => record("message"), { once: true });
    this.addEventListener("messageerror", () => record("messageerror"));
    this.addEventListener("error", (event) => record("error", event.message ?? ""));
  }
};

function startPlainWorker() {
  return new Promise((resolve, reject) => {
    const worker = new Worker("/plain.js", { type: "module" });
    worker.onmessage = ({ data }) => resolve(data);
    worker.onerror = (event) => reject(new Error(`Worker error: ${event.message ?? ""}`));
  });
}

async function startPthreads({ mode, threads, integrity }) {
  const options = { threads, locateFile: (file) => new URL(`/${file}`, location.origin).href };
  let blobUrl;
  try {
    if (mode === "other-url") options.mainScriptUrlOrBlob = new URL("/probe.js?worker", location.origin).href;
    if (mode === "blob") {
      const response = await fetch("/probe.js", { integrity });
      blobUrl = URL.createObjectURL(new Blob([await response.arrayBuffer()], { type: "text/javascript" }));
      options.mainScriptUrlOrBlob = blobUrl;
    }
    const { default: createModule } = await import("/probe.js");
    const module = await createModule(options);
    return module._probe(threads);
  } finally {
    if (blobUrl) URL.revokeObjectURL(blobUrl);
  }
}

onmessage = async ({ data }) => {
  const started = now();
  let outcome;
  let timer;
  const controlled = await fetch("/whoami").then((response) => response.json());
  try {
    const value = await Promise.race([
      data.mode === "plain" ? startPlainWorker() : startPthreads(data),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve("stuck"), LIMIT_MS);
      }),
    ]);
    outcome = value;
  } catch (error) {
    outcome = `${error.name}: ${error.message}`;
  }
  clearTimeout(timer);
  postMessage({ outcome, controlled, isolated: crossOriginIsolated, started, ended: now(), events });
};
