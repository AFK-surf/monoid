// A worker can be busy in SQLite and miss a hello. Its page can still answer a small probe.
// Keep these messages off the channel that carries the core's data.
import { BUILT_AT } from "./built.ts";

export const pageChannel = (tab: string) => new BroadcastChannel(`stillfail-page-${BUILT_AT}-${tab}`);

/** Consume the worker's lock and boot-progress notices here, before the app or the client sees them. */
export function workerPage(
  worker: Worker,
  receive: (data: unknown) => void,
  onProgress?: (loaded: number, total?: number) => void,
  onReady?: () => void,
) {
  const events = new AbortController();
  const { signal } = events;
  let tab: string | undefined;
  let channel: BroadcastChannel | undefined;
  let channelTab: string | undefined;
  let away = false, frozen = false, terminated = false;

  function closeChannel() {
    const active = channel;
    channel = undefined;
    channelTab = undefined;
    if (!active) return;
    active.onmessage = null;
    try {
      active.close();
    } catch {
      // Closing a broken channel must not block teardown or tab replacement.
    }
  }

  function update() {
    if (away || frozen || signal.aborted || !tab) {
      closeChannel();
      return;
    }
    if (channel && channelTab === tab) return;
    closeChannel();
    let active: BroadcastChannel | undefined;
    try {
      const next = active = pageChannel(tab);
      next.onmessage = ({ data }) => {
        if (next !== channel || typeof data?.ask !== "string") return;
        try {
          next.postMessage({ reply: data.ask });
        } catch {
          // Ignore races where the channel closes while answering a probe.
        }
      };
      channel = next;
      channelTab = tab;
    } catch {
      if (active) {
        active.onmessage = null;
        try { active.close(); } catch {}
      }
      // The waiting worker can still check the locks without a page reply.
    }
  }

  function stop() {
    events.abort();
    closeChannel();
    worker.onmessage = null;
    worker.onerror = null;
  }

  addEventListener("pagehide", () => { away = true; update(); }, { signal });
  addEventListener("pageshow", () => { away = false; update(); }, { signal });
  document.addEventListener("freeze", () => { frozen = true; update(); }, { signal });
  document.addEventListener("resume", () => { frozen = false; update(); }, { signal });
  worker.onmessage = ({ data }) => {
    if (signal.aborted) return;
    if (typeof data?.coreHolder === "string") {
      tab = data.coreHolder;
      update();
      return;
    }
    if (typeof data?.bootProgress?.loaded === "number") {
      const { loaded, total } = data.bootProgress;
      if (Number.isFinite(loaded)) {
        onProgress?.(loaded, typeof total === "number" && Number.isFinite(total) ? total : undefined);
      }
      return;
    }
    if (data?.coreReady === true) {
      onReady?.();
      return;
    }
    if (data?.rejoin === true) {
      onReady?.();
      if (signal.aborted) return;
    }
    if (data?.fatal !== undefined || data?.retired) stop();
    receive(data);
  };
  return {
    postMessage(message: unknown) {
      if (terminated) return;
      if (typeof message !== "object" || message === null || "join" in message || "bye" in message) {
        return worker.postMessage(message);
      }
      // A busy worker cannot timestamp the wait before its message handler runs.
      const sentAt = Date.now();
      worker.postMessage("withBytes" in message ? { ...message, sentAt } : { withBytes: message, sentAt });
    },
    terminate() {
      stop();
      if (terminated) return;
      terminated = true;
      worker.terminate();
    },
  };
}
