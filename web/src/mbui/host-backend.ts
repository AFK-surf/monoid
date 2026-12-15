// Graphics backend diagnostics (`invar:backend` / `H.ready`) and fatal host handling (`invar:fatal`) for the web host.
// Kept free of DOM/Vite side effects so Node unit tests verify its behavior directly.
import { fatalText } from "./client-error.ts";

export interface GraphicsBackendState {
  readonly backend: string;
  readonly fallbackReason: string | null;
  readonly gen: number | null;
}

export interface HostBackendLike {
  readonly ready?: Promise<unknown>;
  backendInfo?(): { kind?: unknown; backend?: unknown; fallbackReason?: unknown; gen?: unknown } | null;
  backendKind?(): unknown;
}

export interface HostBackendTracker {
  current(): GraphicsBackendState | null;
  serialized(): string;
  onBackendEvent(event: Event): void;
  seedFromHost(host: HostBackendLike | undefined): void;
  onFatalEvent(
    event: Event,
    opts: {
      readonly firstFrameDrawn: boolean;
      reportFatal(text: string): void;
      onBootFailed(): void;
    },
  ): boolean;
}

function parseBackendDetail(detail: unknown): GraphicsBackendState | null {
  if (typeof detail !== "object" || detail === null) return null;
  const d = detail as { backend?: unknown; kind?: unknown; fallbackReason?: unknown; gen?: unknown };
  const raw = typeof d.backend === "string" ? d.backend : typeof d.kind === "string" ? d.kind : "";
  const backend = raw.trim();
  if (backend === "" || backend === "pending") return null;
  const fallbackReason =
    typeof d.fallbackReason === "string" && d.fallbackReason !== "" ? d.fallbackReason : null;
  const gen = typeof d.gen === "number" ? d.gen : null;
  return { backend, fallbackReason, gen };
}

export function createHostBackendTracker(
  onUpdate?: (state: GraphicsBackendState, fromEvent: boolean) => void,
): HostBackendTracker {
  let state: GraphicsBackendState | null = null;
  let seenEvent = false;

  const set = (next: GraphicsBackendState, fromEvent: boolean): void => {
    state = next;
    onUpdate?.(next, fromEvent);
  };

  const seedIfUnset = (candidate: unknown): void => {
    if (seenEvent || state !== null) return;
    const parsed = parseBackendDetail(candidate);
    if (parsed !== null) set(parsed, false);
  };

  return {
    current: () => state,
    serialized: () => (state ? JSON.stringify(state) : ""),
    onBackendEvent(event: Event): void {
      const detail = (event as CustomEvent<unknown>).detail;
      const parsed = parseBackendDetail(detail);
      if (parsed === null) return;
      seenEvent = true;
      set(parsed, true);
    },
    seedFromHost(host: HostBackendLike | undefined): void {
      if (!host) return;
      try {
        if (typeof host.backendInfo === "function") {
          seedIfUnset(host.backendInfo());
        } else if (typeof host.backendKind === "function") {
          seedIfUnset({ backend: host.backendKind() });
        }
      } catch {
        // Ignore synchronous probe failure; H.ready or invar:backend can still report.
      }
      if (host.ready && typeof host.ready.then === "function") {
        void host.ready.then(
          (resolved) => {
            seedIfUnset(resolved);
            if (!seenEvent && state === null && typeof host.backendInfo === "function") {
              try {
                seedIfUnset(host.backendInfo());
              } catch {
                // Ignore
              }
            }
          },
          () => undefined,
        );
      }
    },
    onFatalEvent(event, { firstFrameDrawn, reportFatal, onBootFailed }): boolean {
      const text = fatalText(event);
      if (text !== null) reportFatal(text);
      const detail = (event as CustomEvent<{ backend?: unknown }>).detail;
      const backendFailed = detail?.backend === "none";
      if (backendFailed || !firstFrameDrawn) {
        onBootFailed();
        return true;
      }
      return false;
    },
  };
}
