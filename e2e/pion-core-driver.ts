// still.fail's Pion core as the end-to-end runs drive it (this directory's devices and peer, station/side/*-e2e.ts):
// `core_runtime_e2e_stdio` (pion/client-core/scripts/build-e2e-stdio.sh: the real `core_runtime` on the real Rust shell,
// its secrets in files, core_secure_e2e.c) in a process of its own, spoken to as the TypeScript core's Node host was
// (`start(dir, origin, listener)` → `connect`, `receive`, `receiveRaw`, `close`), a JSON line each way
// (core_runtime_stdio.c; a call with bytes beside it goes as an `@B <n> <json>` frame, its bytes after).
//
// The program: E2E_PION_CORE_BIN (with E2E_PION_SHELL_LIB_DIR, where its shell library is), as scripts/e2e-local.sh
// and CI build it once a run; else built here the first time it is asked for, kept under the system's temporary
// directory by what it is built of (so the next run of the same sources takes it as it is), and set in this process's
// environment for the processes it starts.
//
// Calls are stamped with the auth the core last said (`{ id: 0, auth }`, client/client-auth.ts) where the caller did
// not stamp them, those asked before it said one held till it does. The core is another process, so an auth it moved
// can be on its way while a call goes out stamped with the one before: a call answered `auth_stale` is sent once more
// stamped with the auth heard since, where it did move (what the person told 请重试 does), and that answer alone is
// not passed on.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ClientAuthTracker } from "../client/client-auth.ts";
import { applyKeyed } from "../client/delta-apply.ts";

export { ClientAuthTracker };
/// A topic's delta applied to what it was (plain or keyed ops: what the core sends).
export const apply = (value: unknown, ops: unknown): unknown => applyKeyed(value, ops as Parameters<typeof applyKeyed>[1]);

type J = any;
const ROOT = join(import.meta.dirname, "..");

/// What the program is built of: its sources and the packages pion/client-core/pion.toml takes by path, the headers
/// its natives include, the toolchain it is built with and the script that builds it, as the checkout has them now
/// (edits not committed, and what files not yet added hold, too).
function sourcesKey(): string | undefined {
  const paths = [
    "pion/client-core", "pion/base", "pion/rules", "pion/plugin_sdk", "pion/plugin_registry", "pion/station/packages/sqlite_ffi",
    "pion/app/native", "pion/app/TOOLCHAIN", "pion/station/scripts/ensure-pionc.sh", "client/shell",
  ];
  try {
    const git = (...a: string[]) => execFileSync("git", ["-C", ROOT, ...a, "--", ...paths], { maxBuffer: 256 * 1024 * 1024 });
    const h = createHash("sha256");
    h.update(git("ls-files", "-s"));
    h.update(git("diff", "HEAD", "--binary"));
    for (const file of git("ls-files", "-o", "--exclude-standard", "-z").toString("utf8").split("\0").filter(Boolean)) {
      h.update(`${file}\0`);
      try {
        h.update(readFileSync(join(ROOT, file)));
      } catch {}
    }
    return h.digest("hex").slice(0, 20);
  } catch {
    return undefined;
  }
}

/// The program and its shell library's directory: given, kept from a run before of the same sources, or built now.
export function coreBinary(): { bin: string; libDir: string } {
  const given = process.env.E2E_PION_CORE_BIN;
  if (given && existsSync(given)) return { bin: given, libDir: process.env.E2E_PION_SHELL_LIB_DIR ?? "" };
  const key = sourcesKey();
  const at = key === undefined ? mkdtempSync(join(tmpdir(), "pion-core-e2e-stdio-")) : join(tmpdir(), `pion-core-e2e-stdio-${key}`);
  const bin = join(at, "core_runtime_e2e_stdio");
  const libFile = join(at, "shell-lib-dir");
  if (!existsSync(bin) || !existsSync(libFile)) {
    mkdirSync(at, { recursive: true });
    process.stderr.write(`pion-core-driver: building ${bin}\n`);
    let out: string;
    try {
      out = execFileSync("sh", [join(ROOT, "pion/client-core/scripts/build-e2e-stdio.sh"), bin], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 64 * 1024 * 1024 });
    } catch (e) {
      throw new Error(`pion-core-driver: building the Pion core's stdio driver failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    const libDir = out.split("\n").filter((l) => l.startsWith("SHELL_LIB_DIR=")).pop()?.slice("SHELL_LIB_DIR=".length) ?? "";
    // (written whole or not at all: another run building the same at once takes one or the other, both the same)
    const tmp = `${libFile}.${process.pid}`;
    writeFileSync(tmp, libDir);
    renameSync(tmp, libFile);
  }
  const libDir = readFileSync(libFile, "utf8").trim();
  process.env.E2E_PION_CORE_BIN = bin;
  process.env.E2E_PION_SHELL_LIB_DIR = libDir;
  return { bin, libDir };
}

export type StartOptions = {
  /// How the device keeps its secrets (core_secure_e2e.c, `STILLFAIL_E2E_DEVICE_MODE`): `sealed` (an app of today,
  /// the default), `plain` (one from before, sealing nothing) or `page` (a web page's).
  mode?: "sealed" | "plain" | "page";
  /// Where each time the person would have been asked is noted, a line each (`<time> <what> <reason>`): `asked.log` in
  /// the core's directory for a sealed device unless given; none for the others.
  askedLog?: string;
  /// More of the program's environment (`STILLFAIL_E2E_*`), over what is set here.
  env?: Record<string, string>;
  /// Each line it says on stderr, else written to this process's stderr.
  stderr?: (line: string) => void;
  /// It ended without being closed (else that is said on stderr).
  exited?: (code: number | null, signal: NodeJS.Signals | null) => void;
};

export type Core = {
  /// The one client this core has (its number, as the Node host's).
  connect(): number;
  /// A message of the protocol's JSON for the core.
  receive(client: number, json: string): void;
  /// A call with bytes beside it.
  receiveRaw(client: number, msg: { id: number; call: string; params?: unknown; bytes: Uint8Array; auth?: unknown }): void;
  /// Its stdin closed and the process waited for (4 s, then killed: this process alone).
  close(): Promise<void>;
  /// The process.
  child: ChildProcess;
};

/// The core started on `dir` (its data) against still.fail cloud at `origin`, `listener` told each message it sends.
/// (`_channel`: the Node host's, unused.)
export function start(dir: string, origin: string, listener: (client: number, json: string) => void, _channel?: string, opts: StartOptions = {}): Core {
  const { bin, libDir } = coreBinary();
  mkdirSync(dir, { recursive: true });
  const mode = opts.mode ?? "sealed";
  const askedLog = opts.askedLog ?? (mode === "sealed" ? join(dir, "asked.log") : "");
  if (askedLog) mkdirSync(dirname(askedLog), { recursive: true });
  const path = (was: string | undefined) => [libDir, was ?? ""].filter(Boolean).join(":");
  const child = spawn(bin, [dir, origin], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      ...(libDir ? { LD_LIBRARY_PATH: path(process.env.LD_LIBRARY_PATH), DYLD_LIBRARY_PATH: path(process.env.DYLD_LIBRARY_PATH) } : {}),
      STILLFAIL_E2E_DEVICE_MODE: mode,
      STILLFAIL_E2E_ASKED_LOG: askedLog,
      STILLFAIL_E2E_USE_MESH: "1",
      STILLFAIL_E2E_BETA: "0",
      ...opts.env,
    },
  });
  const auth = new ClientAuthTracker();
  let closing = false;
  const write = (s: string | Uint8Array) => {
    if (!child.stdin!.destroyed && child.stdin!.writable) child.stdin!.write(s);
  };
  type Out = { msg: Record<string, unknown>; bytes?: Uint8Array };
  const held: Out[] = [];
  const stamped = new Map<unknown, { out: Out; sent: string; again: boolean }>();
  const send = (out: Out, again = false) => {
    let msg = out.msg;
    const name = typeof msg.call === "string" ? msg.call : undefined;
    if (name !== undefined && msg.auth === undefined && auth.needsAuth(name)) {
      if (!auth.ready) return void held.push(out);
      const callAuth = auth.callAuth(name, msg.params);
      if (callAuth !== undefined) msg = { ...msg, auth: callAuth };
    }
    if (name !== undefined && msg.auth !== undefined) stamped.set(msg.id, { out, sent: JSON.stringify(msg.auth), again });
    const json = JSON.stringify(msg);
    if (out.bytes === undefined) write(`${json}\n`);
    else {
      write(`@B ${out.bytes.length} ${json}\n`);
      write(out.bytes);
    }
  };
  /// Whether an answer is to a call stamped with an auth that moved since, sent again in its place.
  const sentAgain = (m: J): boolean => {
    if (m?.error?.code !== "auth_stale") return false;
    const s = stamped.get(m.id);
    if (s === undefined || s.again) return false;
    const now = auth.callAuth(s.out.msg.call as string, s.out.msg.params);
    if (now === undefined || JSON.stringify(now) === s.sent) return false;
    const { auth: _, ...msg } = s.out.msg;
    send({ ...s.out, msg }, true);
    return true;
  };
  let outBuf = "";
  child.stdout!.setEncoding("utf8");
  child.stdout!.on("data", (chunk: string) => {
    outBuf += chunk;
    let nl: number;
    while ((nl = outBuf.indexOf("\n")) >= 0) {
      const line = outBuf.slice(0, nl).trim();
      outBuf = outBuf.slice(nl + 1);
      if (!line) continue;
      let m: J;
      try {
        m = JSON.parse(line);
      } catch {
        m = undefined;
      }
      if (m !== undefined) {
        if (auth.takeMessage(m)) {
          if (auth.ready && held.length > 0) for (const out of held.splice(0)) send(out);
        } else if (sentAgain(m)) continue;
        else if (typeof m?.id === "number" && ("ok" in m || "error" in m)) stamped.delete(m.id);
      }
      listener(1, line);
    }
  });
  let errBuf = "";
  const said = opts.stderr ?? ((line: string) => void process.stderr.write(`${line}\n`));
  child.stderr!.setEncoding("utf8");
  child.stderr!.on("data", (chunk: string) => {
    errBuf += chunk;
    let nl: number;
    while ((nl = errBuf.indexOf("\n")) >= 0) {
      said(errBuf.slice(0, nl));
      errBuf = errBuf.slice(nl + 1);
    }
  });
  child.stderr!.on("end", () => {
    if (errBuf !== "") said(errBuf);
    errBuf = "";
  });
  // (a pipe closed under a write: the process ended, told below)
  child.stdin!.on("error", () => {});
  const ended = new Promise<void>((resolve) =>
    child.once("close", (code, signal) => {
      resolve();
      if (closing) return;
      if (opts.exited) opts.exited(code, signal);
      else process.stderr.write(`pion-core exited unexpectedly (code=${code}, signal=${signal})\n`);
    }),
  );
  return {
    child,
    connect: () => 1,
    receive: (_client, json) => {
      let m: J;
      try {
        m = JSON.parse(json);
      } catch {
        return void write(`${json}\n`);
      }
      if (m && typeof m === "object" && typeof m.call === "string") send({ msg: m });
      else write(`${json}\n`);
    },
    receiveRaw: (_client, { bytes, ...msg }) => send({ msg, bytes: new Uint8Array(bytes) }),
    close: async () => {
      if (closing) return ended;
      closing = true;
      held.length = 0;
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.stdin!.end();
      const timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, 4000);
      await ended;
      clearTimeout(timer);
    },
  };
}
