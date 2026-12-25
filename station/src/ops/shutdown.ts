// Station stop and handover ordering (main.ts): presence retires before any handover carry or fiber interruption so
// the outgoing process never replaces the incoming process's cloud presence socket.
import type { Control } from "./launcher.ts";

export type StationShutdownDeps = {
  retire: (handover: boolean) => void;
  markHandover: () => void;
  carry: () => Promise<void>;
  onCarryError: (error: unknown) => void;
  beforeRetire: (why: string, exitCode: number) => void;
  interruptAndExit: () => void;
};

export type StationShutdown = {
  readonly stopping: boolean;
  stop(why: string, exitCode?: number): void;
  handover(): Promise<void>;
  bind(control: Pick<Control, "on">): void;
};

export function createStationShutdown(deps: StationShutdownDeps): StationShutdown {
  let stopping = false;

  function stop(why: string, exitCode = 0) {
    if (stopping) return;
    stopping = true;
    deps.beforeRetire(why, exitCode);
    deps.retire(false);
    deps.interruptAndExit();
  }

  function handover(): Promise<void> {
    deps.retire(true);
    deps.markHandover();
    const carried = stopping
      ? Promise.resolve()
      : deps.carry().catch((error) => deps.onCarryError(error));
    return carried.then(() => stop("handed over to the next station process"));
  }

  function bind(control: Pick<Control, "on">) {
    control.on("stop", () => stop("asked to stop"));
    control.on("handover", () => void handover());
  }

  return {
    get stopping() {
      return stopping;
    },
    stop,
    handover,
    bind,
  };
}
