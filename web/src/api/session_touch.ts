// SPDX-License-Identifier: AGPL-3.0-only

/** Renews a session of another tab. The engine and the service worker both use this module, so it must stay small. */
import { TOUCH_CHANNEL, type TouchMessage } from "../engine/protocol";
import { runningEngineIds } from "../engine/storage";

/** Ask the engine that owns the session to renew it. Null means that the engine or session is gone. */
export async function touchSession(sessionId: string, engineId: string): Promise<number | null> {
  const channel = new BroadcastChannel(TOUCH_CHANNEL);
  const id = crypto.randomUUID();
  let checkTimer: ReturnType<typeof setInterval> | undefined;
  try {
    return await new Promise<number | null>((resolve) => {
      channel.onmessage = ({ data }: MessageEvent<TouchMessage>) => {
        if (data.type === "touched" && data.id === id) resolve(data.expiresAt);
      };
      const message: TouchMessage = { type: "touch", id, engineId, sessionId };
      channel.postMessage(message);
      // The engine may be busy, so only give up when it is no longer running.
      const check = () => void runningEngineIds().then((ids) => !ids.has(engineId) && resolve(null));
      check();
      checkTimer = setInterval(check, 1000);
    });
  } finally {
    clearInterval(checkTimer);
    channel.close();
  }
}
