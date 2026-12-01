// SPDX-License-Identifier: AGPL-3.0-only

/** Make sure that the service worker controls this page and that the page is cross-origin isolated. */

/** A problem that the user must solve before the app can start. The message is shown to the user. */
export class StartupError extends Error {}

const RELOAD_FLAG = "lumina-web-isolation-reload";

/** The first visit has no service worker yet, so it reloads once. This flag prevents a reload loop. */
const reloadFlag = {
  get: () => sessionStorage.getItem(RELOAD_FLAG) !== null,
  set: () => sessionStorage.setItem(RELOAD_FLAG, "1"),
  clear: () => sessionStorage.removeItem(RELOAD_FLAG),
};

function waitForController(timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    if (navigator.serviceWorker.controller) return resolve();
    const timer = setTimeout(resolve, timeoutMs);
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

/** Wait for the active service worker, or report why its installation failed. */
async function activeWorker(registration: ServiceWorkerRegistration): Promise<void> {
  if (registration.active) return;
  const worker = registration.installing ?? registration.waiting;
  await new Promise<void>((resolve, reject) => {
    const check = () => {
      if (worker?.state === "redundant") {
        reject(new StartupError(
          "无法下载完整的应用文件。请检查网络和浏览器存储空间，然后重新加载。 / " +
            "The app files could not be downloaded completely. Check your network and browser storage, then reload.",
        ));
      }
    };
    worker?.addEventListener("statechange", check);
    check();
    void navigator.serviceWorker.ready.then(() => resolve());
  });
}

/** Resolves when the app can start. During the one automatic reload, it never resolves. */
export async function prepareServiceWorker(): Promise<void> {
  if (!window.isSecureContext || !("serviceWorker" in navigator)) {
    throw new StartupError(
      "此浏览器或页面不能使用 Service Worker。请使用最新版浏览器，通过 HTTPS 打开，并且不要使用无痕窗口。 / " +
        "Service workers are not available. Use a current browser, open the page over HTTPS, " +
        "and do not use a private window.",
    );
  }
  try {
    const registration = await navigator.serviceWorker.register("/sw.js", { scope: "/", updateViaCache: "none" });
    await activeWorker(registration);
  } catch (error) {
    if (error instanceof StartupError) throw error;
    // Offline, or the server cannot be reached: an installed service worker is enough.
    if (!navigator.serviceWorker.controller) {
      throw new StartupError(
        "无法启动 Service Worker。请检查浏览器是否禁止了网站数据，然后重新加载。 / " +
          "The service worker could not start. Check whether site data is blocked, then reload.",
        { cause: error },
      );
    }
  }
  if (window.crossOriginIsolated) await waitForController(3000);
  if (window.crossOriginIsolated && navigator.serviceWorker.controller) {
    reloadFlag.clear();
    return;
  }
  if (!reloadFlag.get()) {
    reloadFlag.set();
    location.reload();
    return new Promise(() => undefined);
  }
  // Let a manual reload try once more.
  reloadFlag.clear();
  if (!navigator.serviceWorker.controller) {
    throw new StartupError(
      "Service Worker 没有控制此页面，因此应用不能启动。请正常重新加载（不要强制刷新）。 / " +
        "The service worker does not control this page, so the app cannot start. " +
        "Reload the page normally (not a forced reload).",
    );
  }
  throw new StartupError(
    "此浏览器没有启用跨源隔离，因此不能使用多线程计算，应用不能启动。请在最新版浏览器的独立标签页中打开。 / " +
      "Cross-origin isolation is not active, so multithreaded processing is not available and the app cannot start. " +
      "Open it in its own tab in a current browser.",
  );
}
