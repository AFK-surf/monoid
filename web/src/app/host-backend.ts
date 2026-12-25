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

function validBackendName(value: unknown): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  return trimmed === "" || trimmed === "pending" ? "" : trimmed;
}

function parseBackendDetail(detail: unknown): GraphicsBackendState | null {
  if (typeof detail !== "object" || detail === null) return null;
  const d = detail as { backend?: unknown; kind?: unknown; fallbackReason?: unknown; gen?: unknown };
  const backend = validBackendName(d.backend) || validBackendName(d.kind);
  if (backend === "") return null;
  const fallbackReason =
    typeof d.fallbackReason === "string" && d.fallbackReason !== "" ? d.fallbackReason : null;
  const gen = typeof d.gen === "number" && Number.isFinite(d.gen) ? d.gen : null;
  return { backend, fallbackReason, gen };
}

export function createHostBackendTracker(
  onUpdate?: (state: GraphicsBackendState, fromEvent: boolean) => void,
): HostBackendTracker {
  let state: GraphicsBackendState | null = null;
  let seenEvent = false;

  const set = (next: GraphicsBackendState, fromEvent: boolean): void => {
    state = next;
    try {
      onUpdate?.(next, fromEvent);
    } catch {
      // Keep tracked state updated even if an observer fails.
    }
  };

  const seedIfUnset = (candidate: unknown): void => {
    if (seenEvent || state !== null) return;
    const parsed = parseBackendDetail(candidate);
    if (parsed !== null) set(parsed, false);
  };

  const probeHost = (host: HostBackendLike): void => {
    if (!seenEvent && state === null && typeof host.backendInfo === "function") {
      try {
        seedIfUnset(host.backendInfo());
      } catch {
        // Fall through to backendKind or H.ready.
      }
    }
    if (!seenEvent && state === null && typeof host.backendKind === "function") {
      try {
        seedIfUnset({ backend: host.backendKind() });
      } catch {
        // Ignore probe failure; H.ready or invar:backend can still report.
      }
    }
  };

  return {
    current: () => state,
    serialized: () => (state ? JSON.stringify(state) : ""),
    onBackendEvent(event: Event): void {
      let detail: unknown;
      try {
        detail = (event as CustomEvent<unknown>).detail;
      } catch {
        return;
      }
      const parsed = parseBackendDetail(detail);
      if (parsed === null) return;
      seenEvent = true;
      set(parsed, true);
    },
    seedFromHost(host: HostBackendLike | undefined): void {
      if (!host) return;
      probeHost(host);
      if (host.ready && typeof host.ready.then === "function") {
        void host.ready.then(
          (resolved) => {
            seedIfUnset(resolved);
            probeHost(host);
          },
          () => undefined,
        );
      }
    },
    onFatalEvent(event, { firstFrameDrawn, reportFatal, onBootFailed }): boolean {
      try {
        const text = fatalText(event);
        if (text !== null) reportFatal(text);
      } catch {
        // Reporting failure must never block boot recovery on fatal errors.
      }
      let backendFailed = false;
      try {
        const detail = (event as CustomEvent<{ backend?: unknown }>).detail;
        backendFailed = detail?.backend === "none";
      } catch {
        backendFailed = false;
      }
      if (backendFailed || !firstFrameDrawn) {
        onBootFailed();
        return true;
      }
      return false;
    },
  };
}
