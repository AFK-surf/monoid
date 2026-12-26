// What the native launcher hands this process ( §2): `--launcher-fds a,b,c`: the MCP
// listener, the loopback listener (bound by the launcher, so a handover has no gap on them) and the control channel,
// one JSON line each way. Run without a launcher (a checkout), there is no channel and this process binds for itself.
import { Socket, createConnection } from "node:net";
import { StringDecoder } from "node:string_decoder";
import { log } from "./log.ts";
import { flag } from "./files.ts";

export const SLEEP_EXIT = 42;

/// A standalone station stops itself. An older launcher cannot stop without restarting its child.
export function sleepAction(control: Pick<Control, "managed" | "sleep">, stop: () => void): (() => void) | undefined {
  return control.managed ? control.sleep : stop;
}

export type Control = {
  managed: boolean;
  sleep?: () => void;
  /// The MCP and loopback listeners' fds, when the launcher bound them and hands them down (Unix).
  mcpFd?: number;
  loopbackFd?: number;
  /// The launcher's own ports, when it holds them and carries their connections to this process (Windows: Node cannot
  /// listen on a socket handed down): this process listens on any port of 127.0.0.1, says where (`serving`), and tells
  /// agents and the CLI these.
  ports?: { mcp: number; admin: number };
  /// Up (its sessions not taken over yet: a handover's new process waits for the old one to hand them over).
  ready(version: string): void;
  /// Serving on `port` (the agents' door: once the sessions are taken over): the launcher's entrance goes there.
  serving(name: "mcp" | "admin", port: number): void;
  /// Still taking over, and getting on with it: the launcher ends one that says nothing for its limit (lifecycle.rs
  /// `take`), not one the machine only makes slow.
  taking(): void;
  /// Could not take over (the agents' side did not start): the launcher ends this process and starts one again.
  failed(why: string): void;
  drained(how: "idle" | "timeout"): void;
  on(op: "handover" | "stop" | "drain" | "hup", f: () => void): void;
  /// Whether the launcher carries what this process gives it at a handover (`carry`) over to the next one (it says so
  /// with `--launcher-carries`; one from before would write it to its log as a line it does not know).
  carries: boolean;
  /// What this process holds only in memory, given at a handover to the next process (StationParts `carried`).
  carry(what: Record<string, unknown>): void;
  /// What the process before carried over, as it comes.
  carried(f: (what: Record<string, unknown>) => void): void;
  /// Whether the launcher delivered a handover `carried` payload from a retiring predecessor.
  handedOver?: () => boolean;
  /// This process's main thread runs: said every HELD_EVERY_MS from its loop (main.ts), where the launcher asks for it
  /// (`--launcher-heartbeat`; one from before would write each to its log as a line it does not know). Silent for its
  /// limit once it has taken over (lifecycle.rs `heartbeat`), it is killed and started again.
  heartbeat(): void;
  /// Asks the launcher to end its front (the reader that keeps the station's endpoint, native/launcher's
  /// front.rs) and start it anew, then hand this process over to one linked to the new one (lifecycle.rs
  /// `restart_front`). Given where the launcher hands down its sockets (Unix's, which keeps a front) and asks for
  /// heartbeats: one from before would take the line for one it does not know, and nothing would be done.
  restartFront?: () => void;
  /// Asks the launcher to start the release's installer `script`, told `env`, as platform.startInstaller would, where
  /// this process could not (updates.ts `startPlanned`): the launcher, which changes seldom, is the station's way to
  /// update when the station's own start of the installer is broken (0.1.9984 to 0.1.9996 never started one again
  /// after an update). Given where the launcher says it does (`--launcher-installer`).
  runInstaller?: (script: string, env: Record<string, string>) => void;
};

function parseDecimal(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

function parseLauncherFds(raw: string | undefined): [number, number, number] | null {
  if (raw === undefined) return null;
  const parts = raw.split(",");
  if (parts.length < 3) return null;
  const nums = parts.map(parseDecimal);
  if (nums.some((n) => n === null)) return null;
  const [mcp, loopback, control] = nums as number[];
  if (control! < 3 || mcp === loopback || mcp === control || loopback === control) return null;
  return [mcp!, loopback!, control!];
}

function parseLauncherPorts(raw: string | undefined): { mcp: number; admin: number } | undefined {
  if (raw === undefined) return undefined;
  const parts = raw.split(",");
  if (parts.length !== 2) return undefined;
  const mcp = parseDecimal(parts[0]!);
  const admin = parseDecimal(parts[1]!);
  if (mcp === null || admin === null || mcp <= 0 || mcp > 65535 || admin <= 0 || admin > 65535) return undefined;
  return { mcp, admin };
}

function plainRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function launcher(args: string[]): Control {
  const fds = parseLauncherFds(flag(args, "--launcher-fds"));
  // Windows' launcher (native/launcher/src/run_windows.rs): no descriptors handed down, so this process binds its ports
  // itself; the control channel is a named pipe, the same lines on it.
  const pipe = flag(args, "--launcher-pipe");
  const handlers = new Map<string, (() => void)[]>();
  const on: Control["on"] = (op, f) => handlers.set(op, [...(handlers.get(op) ?? []), f]);
  const dispatch = (op: string) => {
    const list = handlers.get(op);
    if (!list) return;
    for (const f of [...list]) {
      try {
        f();
      } catch (error) {
        log.warn("launcher", "launcher control handler failed", {
          op,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  };
  // What came before anyone took it.
  let came: Record<string, unknown> | null = null;
  let receivedCarried = false;
  let taker: ((what: Record<string, unknown>) => void) | null = null;
  const carried: Control["carried"] = (f) => {
    taker = f;
    const pending = came;
    came = null;
    if (pending !== null) f(pending);
  };
  const handed = fds !== null;
  if (!handed && pipe === undefined) {
    // On its own: SIGTERM and ^C stop it, as they would through a launcher.
    for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => dispatch("stop"));
    return { managed: false, ready() {}, serving() {}, taking() {}, failed() {}, drained() {}, on, carries: false, carry() {}, carried, handedOver: () => false, heartbeat() {} };
  }
  const ports = parseLauncherPorts(flag(args, "--launcher-ports"));
  const [mcpFd, loopbackFd, controlFd] = handed ? fds : [undefined, undefined, undefined];
  const channel = controlFd !== undefined ? new Socket({ fd: controlFd, readable: true, writable: true }) : createConnection(pipe!);
  const decoder = new StringDecoder("utf8");
  let carry = "";
  channel.on("data", (chunk) => {
    carry += typeof chunk === "string" ? chunk : decoder.write(chunk);
    for (let at = carry.indexOf("\n"); at >= 0; at = carry.indexOf("\n")) {
      const raw = carry.slice(0, at);
      carry = carry.slice(at + 1);
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      // A launcher taking over from one before it ends with a newline what that one may have left halfway (run.rs).
      if (line === "") continue;
      let said: unknown;
      try {
        said = JSON.parse(line);
      } catch {
        // Not the line itself: one carried over holds secrets.
        log.warn("launcher", "unreadable line from the launcher", { length: line.length });
        continue;
      }
      if (said === null || typeof said !== "object" || Array.isArray(said)) {
        log.warn("launcher", "unreadable line from the launcher", { length: line.length });
        continue;
      }
      const msg = said as Record<string, unknown>;
      if (msg.op === "carried") {
        receivedCarried = true;
        const payload = plainRecord(msg.carried);
        if (taker !== null) {
          try {
            taker(payload);
          } catch (error) {
            log.warn("launcher", "launcher carried handler failed", {
              error: error instanceof Error ? error.message : String(error),
            });
          }
        } else {
          came = payload;
        }
      } else if (typeof msg.op === "string") {
        dispatch(msg.op);
      }
    }
  });
  // The launcher gone: nothing will hand this process over or stop it, so it stops.
  let closed = false;
  channel.on("close", () => {
    if (closed) return;
    closed = true;
    dispatch("stop");
  });
  // A launcher that closes its end first (a handover, a stop) makes the next line written fail with EPIPE, told
  // later as "error": heard here, so it never becomes an uncaughtException; "close" follows and stops the process.
  channel.on("error", () => {});
  const say = (value: unknown) => {
    if (closed || channel.destroyed || !channel.writable) return;
    try {
      const line = `${JSON.stringify(value)}\n`;
      channel.write(line, () => {});
    } catch (error) {
      log.warn("launcher", "could not write launcher control line", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };
  const carries = args.includes("--launcher-carries");
  const heartbeats = args.includes("--launcher-heartbeat");
  // Signals reach the launcher; this process hears of them on the channel.
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP", "SIGUSR1", "SIGUSR2"] as const) process.on(signal, () => {});
  return {
    managed: true,
    ...(args.includes("--launcher-sleep") ? { sleep: () => say({ sleep: true }) } : {}),
    mcpFd,
    loopbackFd,
    ports,
    ready: (version) => say({ ready: true, version }),
    serving: (name, port) => say({ serving: name, port }),
    taking: () => say({ taking: true }),
    failed: (why) => say({ failed: why }),
    drained: (how) => say({ drained: how }),
    on,
    carries,
    carry: (what) => void (carries && say({ carry: what })),
    carried,
    handedOver: () => receivedCarried,
    heartbeat: () => void (heartbeats && say({ heartbeat: true })),
    ...(handed && heartbeats ? { restartFront: () => void say({ restartFront: true }) } : {}),
    ...(args.includes("--launcher-installer") ? { runInstaller: (script: string, env: Record<string, string>) => void say({ installer: { script, env } }) } : {}),
  };
}
