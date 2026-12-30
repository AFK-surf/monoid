// The harness of mb-fault-replica-retire*.test.ts: two MoonBit stations (`stillfail-reader run`, no Node on their PATH)
// over real loopback iroh under a launcher of the test's, a control plane of the test's, a fake Claude Code, and the
// reads the three files hold them by. Each file is its own process: it calls setupRetireHarness() for its cleanup.
// Under scripts/native.ts run (mesh runner archive-rs reader launcher).
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as httpServer, request } from "node:http";
import { type AddressInfo, connect, createServer as netServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import * as nodeTest from "node:test";
import { after, afterEach, type TestContext } from "node:test";
import type { WebSocket } from "ws";
const { WebSocketServer } = createRequire(new URL("../../../../station/package.json", import.meta.url))("ws") as typeof import("ws");
import { mbStationBinary } from "../../../../station/test/mb-harness.ts";
import { TestStore } from "./test-store.ts";

export const binary = mbStationBinary();
export const runner = process.env.STILLFAIL_RUNNER ?? "";
export const skip =
  binary === null
    ? "the MoonBit program (stillfail-reader) is not built here"
    : process.platform === "win32"
      ? "the launcher's descriptors are Unix's"
      : runner === "" || !existsSync(runner)
        ? "no stillfail-runner (run under scripts/native.ts run runner)"
        : !existsSync("/usr/bin/curl")
          ? "no /usr/bin/curl for the fake runtime"
          : false;

export const dirs: string[] = [];
// (short: a runner's and the status's Unix sockets are at most 104 bytes on macOS)
export const fresh = (what: string) => {
  const dir = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), `sfrr-${what}-`));
  dirs.push(dir);
  owned.add(realpathSync(dir));
  return dir;
};
export const children: ChildProcess[] = [];
export const closers: (() => void)[] = [];
/// The stations started so far, for what they said when a test fails: each with the test it was started in (none outside
/// any, as in a hook of the file or a file whose tests' bodies run beside one another), and how much of it was printed.
const sayings: { by?: string; name: string; said: () => string; told: number }[] = [];
const SAID_MOST = 16_000;
/// The name of the test now running (Node's types do not have it yet; in a hook of the file it says "<root>").
const testNow = () => {
  const name = (nodeTest as unknown as { getTestContext?: () => { fullName: string } | undefined }).getTestContext?.()?.fullName;
  return name === "<root>" ? undefined : name;
};
let registered = false;
/// Recursively restores owner read/write/execute permissions on directories without following symlinks (and on
/// non-hardlinked regular files on Windows only), so `rmSync` never fails with EACCES on read-only test trees
/// while never mutating inode permissions of external hardlink or symlink targets.
function makeWritableTree(p: string): void {
  let st;
  try {
    st = lstatSync(p);
  } catch {
    return;
  }
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    try {
      chmodSync(p, (st.mode & 0o777) | 0o700);
    } catch {}
    let entries: string[];
    try {
      entries = readdirSync(p);
    } catch {
      return;
    }
    for (const name of entries) makeWritableTree(join(p, name));
  } else if (process.platform === "win32" && st.nlink === 1) {
    try {
      chmodSync(p, (st.mode & 0o777) | 0o600);
    } catch {}
  }
}

const validPid = (pid: unknown) => typeof pid === "number" && Number.isInteger(pid) && pid > 1 && pid <= 0x7fffffff;
const owned = new Set<string>();
const launched = new Set<string>();

/// Ask this station's runner to end its own child while it still holds it. A stale info file alone
/// cannot identify a process. Derive the socket from the test directory as native/runner does.
async function endAgent(data: string, file: string) {
  const dir = join(data, "run", "runners");
  const id = file.slice(0, -5);
  if (!id || realpathSync(dir) !== join(data, "run", "runners")) return;
  const info: { id: string; runner: number; pid: number; pgid: number; socket: string } = JSON.parse(readFileSync(join(dir, file), "utf8"));
  if (info.id !== id || !validPid(info.runner) || !validPid(info.pid) || info.pgid !== info.pid) return;
  const direct = join(dir, id + ".sock");
  let socket = direct;
  if (!existsSync(direct)) {
    const hash = createHash("sha256").update(dir).update("\0").update(id).digest("hex").slice(0, 24);
    const short = `/tmp/sf-r-${process.geteuid!()}`;
    const st = lstatSync(short);
    if (!st.isDirectory() || st.uid !== process.geteuid!() || (st.mode & 0o777) !== 0o700) return;
    socket = join(short, hash + ".sock");
  }
  if (!lstatSync(socket).isSocket() || realpathSync(info.socket) !== realpathSync(socket)) return;
  // The runner's own lines (pion/runner): taken up, its child killed, and let go. What it says meanwhile is not read.
  const conn = connect(socket);
  conn.on("error", () => {});
  conn.on("connect", () => conn.end([{ op: "attach" }, { op: "signal", signal: "KILL", group: false }, { op: "done" }].map((m) => `${JSON.stringify(m)}\n`).join("")));
  conn.resume();
  await new Promise<void>((resolve) => conn.once("close", () => resolve()));
}

/// Close the stations and their agents before removing the directories this test made.
export function setupRetireHarness(): void {
  if (registered) return;
  registered = true;
  // (a failed test's error gives what a station answered; why it did is in what it said: its own stations and those of
  // no test alone, as other tests may run beside it)
  afterEach(async (t) => {
    const { fullName, passed } = t as TestContext;
    if (!passed) {
      // (what one just ended said last is read from its pipe as the event loop goes round)
      await new Promise((r) => setImmediate(r));
      for (const s of sayings) {
        if (s.by !== undefined && s.by !== fullName && !fullName.startsWith(`${s.by} > `)) continue;
        const said = s.said();
        if (s.told > 0 && s.told === said.length) continue;
        console.log(`station ${s.name} said:\n${said.slice(Math.max(s.told, said.length - SAID_MOST))}`);
        s.told = said.length;
      }
    }
    sayings.splice(0, sayings.length, ...sayings.filter((s) => s.by !== fullName));
  });
  after(async () => {
    for (const c of closers.splice(0).reverse()) {
      try {
        c();
      } catch {}
    }
    const left = children.filter((c) => validPid(c.pid) && c.exitCode === null && c.signalCode === null);
    for (const c of left) c.kill("SIGKILL");
    await Promise.all(left.map((c) => (c.exitCode === null && c.signalCode === null ? new Promise<void>((r) => c.once("exit", () => r())) : undefined)));
    for (const data of launched) {
      const runners = join(data, "run", "runners");
      if (!existsSync(runners)) continue;
      for (const f of readdirSync(runners).filter((n) => n.endsWith(".json"))) {
        // A runner may already have removed its files.
        try { await endAgent(data, f); } catch {}
      }
    }
    if (process.env.STATION_KEEP !== "1") {
      for (const d of dirs) {
        makeWritableTree(d);
        rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      }
    }
  });
}

/// Looked at until `look` gives something (real processes: 5 ms backing off to 50 ms), or failing with `what` after `ms`.
export async function given<T>(
  what: string,
  look: () => T | null | undefined | false | Promise<T | null | undefined | false>,
  detail: () => string | Promise<string> = () => "",
  ms = 20_000,
): Promise<T> {
  const end = Date.now() + ms;
  let last: unknown = null;
  let step = 5;
  for (;;) {
    try {
      const v = await look();
      if (v !== null && v !== undefined && v !== false) return v as T;
    } catch (e) {
      last = e;
    }
    if (Date.now() > end) throw new Error(`never came: ${what}${last ? ` (${(last as Error).message})` : ""}; ${await detail()}`);
    await new Promise((r) => setTimeout(r, step));
    if (step < 50) step = Math.min(50, step * 2);
  }
}

export const readJson = (p: string) => {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return null;
  }
};
export const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

export const TOOLS = ["sh", "ps", "mv", "cat", "curl", "sleep", "echo", "printf", "env", "git", "ls", "find", "sort", "rm", "mkdir", "cp", "dirname", "basename", "sed", "tr", "head", "wc", "uname", "lsof"];

/// What binOf's fake Claude Code was prompted with, under `FAKE_OUT` `out`, oldest first: each prompt's words as one
/// text (a station notice comes as `<message via="station" …>`, sessions/chat.ts).
export function promptsIn(out: string): string[] {
  const words = (v: unknown): string[] => typeof v === "string" ? [v] : Array.isArray(v) ? v.flatMap(words) : v !== null && typeof v === "object" ? Object.values(v).flatMap(words) : [];
  const files = existsSync(out) ? readdirSync(out).filter((f) => /^prompt-.*-\d+\.json$/.test(f)) : [];
  const n = (f: string) => Number(/-(\d+)\.json$/.exec(f)![1]);
  return files.sort((x, y) => n(x) - n(y)).map((f) => { try { return words(JSON.parse(readFileSync(join(out, f), "utf8"))).join("\n"); } catch { return ""; } });
}

/// The last station notice an agent was told matching `re`, or null.
export function toldAgent(out: string, re: RegExp): string | null {
  const notices = promptsIn(out).flatMap((p) => [...p.matchAll(/<message via="station"[^>]*>\n([\s\S]*?)\n<\/message>/g)].map((m) => m[1]!));
  return notices.filter((t) => re.test(t)).at(-1) ?? null;
}

let resolvedToolsCache: [string, string][] | null = null;
function resolvedTools(): [string, string][] {
  if (resolvedToolsCache !== null) return resolvedToolsCache;
  const search = [...(process.env.PATH ?? "").split(":").filter((d) => d !== ""), "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
  const out: [string, string][] = [];
  for (const t of TOOLS) {
    const found = search.map((d) => join(d, t)).find((p) => existsSync(p));
    if (found !== undefined && !found.includes("node")) out.push([t, found]);
  }
  resolvedToolsCache = out;
  return out;
}

/// A PATH of the tools a station runs, Node not among them, with a fake Claude Code whose every prompt posts
/// `<prefix>-<n>` and all_done to the thread it was asked in (n counts a session's prompts across its processes and
/// stations), keeping a transcript where Claude Code keeps one so the session can be taken up elsewhere.
export function binOf(prefix: string): string {
  const dir = fresh("path");
  for (const [t, found] of resolvedTools()) {
    symlinkSync(found, join(dir, t));
  }
  assert.equal(existsSync(join(dir, "node")), false, "no Node on PATH");
  const claude = `#!/bin/sh
mode=new; case " $* " in *" --resume "*) mode=resume ;; esac
sid=""; cfg=""
while [ $# -gt 0 ]; do
  case "$1" in
    --session-id|--resume) sid="$2"; shift ;;
    --mcp-config) cfg="$2"; shift ;;
  esac
  shift
done
[ -n "$sid" ] && printf '%s %s %s\\n' "$FAKE_STATION" "$mode" "$sid" >> "$FAKE_OUT/started"
if [ -n "$CLAUDE_CONFIG_DIR" ]; then /bin/mkdir -p "$CLAUDE_CONFIG_DIR/projects/fake" && printf '{"sessionId":"%s"}\\n' "$sid" >> "$CLAUDE_CONFIG_DIR/projects/fake/$sid.jsonl"; fi
url=$(printf '%s' "$cfg" | /usr/bin/sed -n 's/.*"stillfail":{[^}]*"url":"\\([^"]*\\)".*/\\1/p')
say() { printf '%s\\n' "$1"; }
while IFS= read -r line; do
  case "$line" in *'"type":"user"'*) ;; *) continue ;; esac
  n=$(( $(/bin/cat "$FAKE_OUT/n-$sid" 2>/dev/null || echo 0) + 1 )); printf '%s' "$n" > "$FAKE_OUT/n-$sid"
  printf '%s\n' "$line" > "$FAKE_OUT/prompt-$sid-$n.json"
  say '{"type":"system","subtype":"init","session_id":"'"$sid"'","model":"default","tools":[],"mcp_servers":[]}'
  to=$(printf '%s' "$line" | /usr/bin/sed -n 's/.*thread=\\\\"\\([^\\\\]*\\)\\\\".*/\\1/p')
  if [ -n "$to" ]; then printf '%s' "$to" > "$FAKE_OUT/to-$sid"; else to=$(/bin/cat "$FAKE_OUT/to-$sid" 2>/dev/null); fi
  /usr/bin/curl -s -X POST "$url" -H 'content-type: application/json' -H "authorization: Bearer $STILLFAIL_MCP_TOKEN" \\
    -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"chat_post","arguments":{"to":"'"$to"'","title":"A chat","text":"${prefix}-'"$n"'","kind":"all_done","done":"replied turn '"$n"'"}}}' > "$FAKE_OUT/post-$sid-$n.json"
  say '{"type":"assistant","message":{"id":"m'$n'","role":"assistant","content":[{"type":"text","text":"posted"}]},"session_id":"'"$sid"'"}'
  say '{"type":"result","subtype":"success","is_error":false,"duration_ms":1,"num_turns":1,"session_id":"'"$sid"'","result":"posted"}'
done
`;
  writeFileSync(join(dir, "claude"), claude);
  chmodSync(join(dir, "claude"), 0o755);
  return dir;
}

/// A data directory (its key made by the program), its release `app`, config.json as given.
export function stationDir(config: object): { data: string; app: string; id: string } {
  const data = fresh("data");
  const app = fresh("app");
  writeFileSync(join(app, "BUILD"), "9400\n");
  const made = spawnSync(binary!, ["id", "--data", data], { env: { PATH: fresh("empty"), HOME: data, TMPDIR: tmpdir() }, encoding: "utf8" });
  assert.equal(made.status, 0, made.stderr);
  const id = made.stdout.trim();
  assert.match(id, /^[0-9a-f]{64}$/);
  writeFileSync(join(data, "config.json"), JSON.stringify(config));
  return { data, app, id };
}

export const cloudJson = (data: string, o: { origin: string; id: string; name: string; peers: unknown[]; grantKeys?: unknown }) => {
  mkdirSync(join(data, "mesh"), { recursive: true });
  writeFileSync(join(data, "mesh", "cloud.json"), JSON.stringify({
    origin: o.origin, station: o.id, workspace: "w1", workspace_name: "团队", name: o.name, relay_url: "", relay_urls: [], grant_keys: o.grantKeys ?? null, peers: o.peers, revocations: [],
  }));
};

/// The control plane of the test's: its HTTP answered `{}`, its presence socket given each station its state.
/// The control plane a station dials: its presence socket says `stateOf(station)` as it connects and on `push()`, and
/// `send(frame)` says one frame more (a `revoke`); `http`, given, answers its requests (path, body) where `{}` would not.
export async function plane(stateOf: (station: string) => object, http?: (path: string, body: string) => [number, unknown] | null) {
  const sockets = new Map<WebSocket, string>();
  const sendState = (ws: WebSocket, station: string) => {
    if (ws.readyState === 1) ws.send(JSON.stringify({ type: "state", relay_urls: [], revocations: [], ...stateOf(station) }));
  };
  const server = httpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const said = http?.(String(req.url ?? ""), Buffer.concat(chunks).toString("utf8")) ?? null;
      const [status, body] = said ?? [200, {}];
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    });
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    if (!req.url?.startsWith("/v1/stations/connect")) return void socket.destroy();
    const station = String(req.headers["x-stillfail-station"] ?? "");
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.set(ws, station);
      ws.on("close", () => sockets.delete(ws));
      ws.on("error", () => sockets.delete(ws));
      ws.on("message", (m) => {
        if (String(m) === "ping") ws.send("pong");
      });
      sendState(ws, station);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  closers.push(() => {
    for (const s of sockets.keys()) s.terminate();
    sockets.clear();
    wss.close();
    server.closeAllConnections();
    server.close();
  });
  const push = () => {
    for (const [ws, station] of sockets) sendState(ws, station);
  };
  const send = (frame: object) => {
    for (const ws of sockets.keys()) if (ws.readyState === 1) ws.send(JSON.stringify(frame));
  };
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, push, send };
}

export type Launched = {
  child: ChildProcess;
  door: number;
  stop: () => Promise<void>;
  kill: () => Promise<void>;
  err: () => string;
  /// Everything it said so far (stdout and stderr), not only the tail `err` gives.
  said: () => string;
  /// Every message it gave its launcher so far.
  channelSaid: () => any[];
  alive: () => boolean;
  meshPort: () => number | null;
};

// Match `mesh listening ... sockets=[...]` including IPv6 literals like "[::]:41002" without stopping at the inner `]`.
// No word boundary before it: another thread's line may still lack its line's end when the mesh's own is written.
const MESH_LISTENING_RE = /mesh listening\b[^\n]*?\bsockets=\[((?:"(?:\\.|[^"\\])*"|\s|,)*)\]/g;
const MESH_SOCKET_PRIORITY = [
  /"127\.0\.0\.1:(\d+)"/,
  /"0\.0\.0\.0:(\d+)"/,
  /"\[::1\]:(\d+)"/,
  /"\[::\]:(\d+)"/,
] as const;
const MESH_TAIL_MAX = 8192;
const MESH_IDLE_TAIL = 256;

function parseMeshSocketsPort(sockets: string): number | null {
  for (const re of MESH_SOCKET_PRIORITY) {
    const m = re.exec(sockets);
    if (!m) continue;
    const port = Number(m[1]);
    if (port >= 1 && port <= 65535) return port;
  }
  return null;
}

export type MeshPortScanner = {
  stdout: (chunk: string) => void;
  stderr: (chunk: string) => void;
  port: () => number | null;
};

/// Capture the latest mesh listening port from separate stdout/stderr line buffers so interleaved chunks and tail truncation cannot drop it.
export function createMeshPortScanner(): MeshPortScanner {
  let cachedPort: number | null = null;
  const makeStream = () => {
    let tail = "";
    return (chunk: string) => {
      if (chunk === "") return;
      const window = tail + chunk;
      let consumed = 0;
      if (window.includes("mesh listening")) {
        const re = new RegExp(MESH_LISTENING_RE.source, "g");
        for (const m of window.matchAll(re)) {
          const port = parseMeshSocketsPort(m[1] ?? "");
          if (port !== null) cachedPort = port;
          consumed = m.index! + m[0].length;
        }
      }
      const lastNl = window.lastIndexOf("\n");
      const rest = window.slice(Math.max(lastNl + 1, consumed));
      const pending = rest.lastIndexOf("mesh listening");
      tail = pending >= 0 ? rest.slice(pending).slice(-MESH_TAIL_MAX) : rest.slice(-MESH_IDLE_TAIL);
    };
  };
  return {
    stdout: makeStream(),
    stderr: makeStream(),
    port: () => cachedPort,
  };
}

/// `stillfail-reader run` under a launcher of the test's (its descriptors: the agents' door, the loopback port and its
/// channel), ready and its door open.
export async function launch(data: string, app: string, env: Record<string, string>): Promise<Launched> {
  const listener = () => new Promise<Server>((resolve) => {
    const s = netServer();
    s.listen(0, "127.0.0.1", () => resolve(s));
  });
  const [mcp, loop] = [await listener(), await listener()];
  const fd = (s: Server) => (s as any)._handle.fd as number;
  const child = spawn(binary!, ["run", "--app", app, "--data", data, "--launcher-fds", "3,4,5", "--launcher-carries", "--launcher-heartbeat"], {
    stdio: ["ignore", "pipe", "pipe", fd(mcp), fd(loop), "pipe"],
    env: {
      HOME: fresh("home"), TMPDIR: tmpdir(),
      STILLFAIL_RUNNER: runner, STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_NO_DHT: "1", STILLFAIL_AGENT_NICE: "0", STILLFAIL_HELD_EVERY_MS: "200",
      // Hermetic loopback defaults (matching hub_rig/src/main.pion) so fake OAuth creds / update checks never probe live public endpoints.
      STILLFAIL_ANTHROPIC_API: "http://127.0.0.1:1", STILLFAIL_CLAUDE_TOKEN_URL: "http://127.0.0.1:1/v1/oauth/token",
      STILLFAIL_DEVIN_MANIFEST_URL: "http://127.0.0.1:1/devin-manifest.json", STILLFAIL_AGY_MANIFESTS_URL: "http://127.0.0.1:1/agy-manifests",
      npm_config_registry: "http://127.0.0.1:1",
      ...env,
    },
  });
  children.push(child);
  const own = realpathSync(data);
  if (owned.has(own)) launched.add(own);
  mcp.close();
  loop.close();
  const said: any[] = [];
  const channel = (child.stdio as readonly unknown[])[5] as Socket;
  let resolveReady!: () => void;
  let resolveDoor!: (port: number) => void;
  const readyP = new Promise<void>((r) => { resolveReady = r; });
  const doorP = new Promise<number>((r) => { resolveDoor = r; });
  createInterface({ input: channel }).on("line", (line) => {
    try {
      const m = JSON.parse(line);
      said.push(m);
      if (m.ready === true) resolveReady();
      if (m.serving === "mcp" && typeof m.port === "number") resolveDoor(m.port);
    } catch {}
  });
  let err = "";
  const mesh = createMeshPortScanner();
  child.stdout!.on("data", (d) => { const s = String(d); err += s; mesh.stdout(s); });
  child.stderr!.on("data", (d) => { const s = String(d); err += s; mesh.stderr(s); });
  const ended = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  const tail = () => err.slice(-3000);
  const waitChan = async <T>(what: string, p: Promise<T>): Promise<T> => {
    const sig = AbortSignal.timeout(20_000);
    let onAbort: (() => void) | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      onAbort = () => reject(new Error(`never came: ${what}; said=${JSON.stringify(said)}; ${tail()}`));
      sig.addEventListener("abort", onAbort, { once: true });
    });
    try {
      const res = await Promise.race([
        p.then((v) => ({ ok: true as const, v })),
        ended.then((code) => ({ ok: false as const, why: `exited (${code})` })),
        timedOut,
      ]);
      if (!res.ok) throw new Error(`never came: ${what} (${res.why}); said=${JSON.stringify(said)}; ${tail()}`);
      return res.v;
    } finally {
      if (onAbort) sig.removeEventListener("abort", onAbort);
    }
  };
  await waitChan("the station ready", readyP);
  const door = await waitChan("the agents' door", doorP);
  const alive = () => child.exitCode === null && child.signalCode === null;
  const stop = async () => {
    if (!alive()) return;
    channel.write(`${JSON.stringify({ op: "stop" })}\n`);
    assert.equal(await ended, 0, tail());
  };
  const kill = async () => {
    if (!alive() || !validPid(child.pid)) return;
    child.kill("SIGKILL");
    await ended;
  };
  sayings.push({ by: testNow(), name: env.FAKE_STATION === undefined ? data : `${env.FAKE_STATION} (${data})`, said: () => err, told: 0 });
  return { child, door, stop, kill, err: tail, said: () => err, channelSaid: () => said, alive, meshPort: mesh.port };
}

export type Answer = { status: number; text: string; json: any };

export function http(port: number, path: string, o: { method?: string; body?: unknown; raw?: Buffer } = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (o.body !== undefined) headers["content-type"] = "application/json";
    if (o.raw !== undefined) headers["content-type"] = "application/octet-stream";
    const req = request({ host: "127.0.0.1", port, path, method: o.method ?? (o.body === undefined && o.raw === undefined ? "GET" : "POST"), headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (d) => chunks.push(d as Buffer));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json: any = null;
        try { json = text === "" ? null : JSON.parse(text); } catch {}
        resolve({ status: res.statusCode!, text, json });
      });
      // (an answer cut short ends its request at once, saying how much came, not when the test's own time is out)
      res.on("close", () => {
        if (!res.complete) reject(new Error(`${path}: answer cut after ${Buffer.concat(chunks).length} of ${res.headers["content-length"] ?? "?"} bytes`));
      });
    });
    req.on("error", reject);
    req.end(o.raw ?? (o.body === undefined ? undefined : JSON.stringify(o.body)));
  });
}

/// Every file under `dir` (its links not followed): its path, mode and SHA-256.
export function treeOf(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (at: string) => {
    for (const name of readdirSync(at)) {
      const full = join(at, name);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else out[relative(dir, full)] = `${(st.mode & 0o777).toString(8)} ${sha(readFileSync(full))}`;
    }
  };
  walk(dir);
  return out;
}

/// Every file under `dir` whose name is `name`.
export function findNamed(dir: string, name: string): string[] {
  const out: string[] = [];
  const walk = (at: string) => {
    for (const n of readdirSync(at)) {
      const full = join(at, n);
      const st = statSync(full, { throwIfNoEntry: false });
      if (st === undefined) continue;
      if (st.isDirectory()) walk(full);
      else if (n === name) out.push(full);
    }
  };
  if (existsSync(dir)) walk(dir);
  return out;
}

/// A query of a station's database as it is now (a reader's own connection; the Store keeps rows in memory).
export function rows<T>(data: string, sql: string, ...params: (string | number)[]): T[] {
  const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    return db.prepare(sql).all(...params) as T[];
  } finally {
    db.close();
  }
}

export const handedTo = (data: string, key: string) => rows<{ station: string }>(data, "SELECT station FROM handed_over WHERE session = ?", key)[0] ?? null;

let blank: Promise<string> | null = null;
/// Puts an empty database of a station's in `data`, for a test that writes in it before its station first starts: what
/// one with no accounts and in no workspace made as it started (one of those for the whole file), copied.
export async function emptyStore(data: string): Promise<void> {
  blank ??= (async () => {
    const made = stationDir({ language: "en" });
    await (await launch(made.data, made.app, { PATH: binOf("blank") })).stop();
    return join(made.data, "stillfail.db");
  })();
  const db = new DatabaseSync(await blank, { timeout: 5000 });
  try {
    db.prepare("VACUUM INTO ?").run(join(data, "stillfail.db"));
  } finally {
    db.close();
  }
}

/// Two stations of workspace `w1` on loopback iroh (both on the test channel, where moving is offered), each with the
/// config given; the fakes of both writing their notes in one place.
/// `named`: whether each station is started with its data directory named through a link (`<alias>/data`, the real one
/// beside it), as a person's data directory on another disk is.
/// `grantKeys`: the keys members' credentials are signed with (member-door.ts), where the test asks over the member door.
export async function pair(names: [string, string], configs: [object, object], env: [Record<string, string>, Record<string, string>] = [{}, {}], named: [boolean, boolean] = [false, false], grantKeys: unknown = null) {
  const [a, b] = [stationDir(configs[0]), stationDir(configs[1])];
  const linked = (data: string, i: 0 | 1) => {
    if (!named[i]) return data;
    const alias = join(fresh("alias"), "data");
    symlinkSync(data, alias);
    return alias;
  };
  const runAs = [linked(a.data, 0), linked(b.data, 1)] as const;
  const peers: [{ id: string; name: string; ips: string[] }, { id: string; name: string; ips: string[] }] = [
    { id: a.id, name: names[0], ips: [] },
    { id: b.id, name: names[1], ips: [] },
  ];
  const p = await plane((station) => ({ workspace: "w1", workspace_name: "团队", name: station === a.id ? names[0] : names[1], peers, ...(grantKeys === null ? {} : { grant_keys: grantKeys }) }));
  cloudJson(a.data, { origin: p.origin, id: a.id, name: names[0], peers, grantKeys });
  cloudJson(b.data, { origin: p.origin, id: b.id, name: names[1], peers, grantKeys });
  const out = fresh("out");
  const bins = [binOf(`${names[0]}-reply`), binOf(`${names[1]}-reply`)];
  const datas = [a.data, b.data] as const;
  const live: [Launched | null, Launched | null] = [null, null];
  const hasPeerIp = (data: string, peerId: string, ip: string) => {
    const saved = readJson(join(data, "mesh", "cloud.json"));
    const entry = Array.isArray(saved?.peers) ? saved.peers.find((x: any) => x?.id === peerId) : null;
    return Array.isArray(entry?.ips) && entry.ips.includes(ip);
  };
  const boot = async (i: 0 | 1) => {
    // Bind UDP port 0 directly so the kernel assigns a free port atomically (no pre-probe TOCTOU against other test workers).
    const launched = await launch(runAs[i], i === 0 ? a.app : b.app, {
      PATH: bins[i]!,
      FAKE_OUT: out,
      FAKE_STATION: names[i]!,
      STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
      ...env[i],
    });
    live[i] = launched;
    const got = await given(
      `${names[i]} mesh listening`,
      () => {
        const port = launched.meshPort();
        if (port !== null) return { port };
        if (!launched.alive()) return { dead: true as const };
        return null;
      },
      launched.err,
    );
    if ("dead" in got) throw new Error(`${names[i]} exited before mesh listening:\n${launched.err()}`);
    peers[i].ips = [`127.0.0.1:${got.port}`];
    return launched;
  };
  const start = async (i: 0 | 1) => {
    const launched = await boot(i);
    const ip = peers[i].ips[0]!;
    p.push();
    const other = (1 - i) as 0 | 1;
    const otherIp = peers[other].ips[0];
    if (otherIp !== undefined) {
      await given(
        `${names[i]} sees ${names[other]} at ${otherIp}`,
        () => !launched.alive() || hasPeerIp(datas[i], peers[other].id, otherIp),
        launched.err,
      );
      if (!launched.alive()) throw new Error(`${names[i]} exited before seeing ${names[other]} at ${otherIp}:\n${launched.err()}`);
    }
    const peerLive = live[other];
    if (peerLive !== null && peerLive.alive()) {
      await given(
        `${names[other]} sees ${names[i]} at ${ip}`,
        () => !peerLive.alive() || hasPeerIp(datas[other], peers[i].id, ip),
        () => `${launched.err()}\n${peerLive.err()}`,
      );
      if (!peerLive.alive()) throw new Error(`${names[other]} exited before seeing ${names[i]} at ${ip}:\n${peerLive.err()}`);
    }
    return launched;
  };
  const [first, second] = await Promise.all([boot(0), boot(1)]);
  p.push();
  await Promise.all([
    given(`${names[0]} sees ${names[1]} at ${peers[1].ips[0]}`, () => !first.alive() || hasPeerIp(datas[0], peers[1].id, peers[1].ips[0]!), first.err),
    given(`${names[1]} sees ${names[0]} at ${peers[0].ips[0]}`, () => !second.alive() || hasPeerIp(datas[1], peers[0].id, peers[0].ips[0]!), second.err),
    given("online at the plane (0)", () => readJson(join(a.data, "run", "presence.json"))?.online === true, first.err),
    given("online at the plane (1)", () => readJson(join(b.data, "run", "presence.json"))?.online === true, second.err),
  ]);
  if (!first.alive()) throw new Error(`${names[0]} exited before seeing ${names[1]}:\n${first.err()}`);
  if (!second.alive()) throw new Error(`${names[1]} exited before seeing ${names[0]}:\n${second.err()}`);
  const store = (data: string) => {
    const s = new TestStore(data);
    closers.push(() => s.close());
    return s;
  };
  /// How each runtime process began, in order: its station, `new` or `resume`, its runtime session.
  const started = () => (existsSync(join(out, "started")) ? readFileSync(join(out, "started"), "utf8").trim().split("\n") : []);
  return { a, b, stations: [first, second] as [Launched, Launched], start, store, started, out };
}

/// The texts of the messages of a thread, as the station's admin API reads them.
export async function texts(port: number, thread: number): Promise<string[]> {
  const r = await http(port, `/admin-api/threads/${thread}/entries`);
  assert.equal(r.status, 200, r.text);
  return (r.json.entries as any[]).filter((e) => e.kind === "message").map((e) => String(e.text));
}

/// A chat made on the station at `port` on account `profile`, its first message answered: its key and thread.
export async function chat(port: number, store: TestStore, profile: string, text: string, detail: () => string): Promise<{ key: string; thread: number }> {
  const made = await http(port, "/admin-api/sessions", { body: { runtime: "claude", profile } });
  assert.equal(made.status, 200, made.text);
  const key: string = made.json.key;
  const thread: number = made.json.thread?.id ?? made.json.thread?.thread?.id;
  const sent = await http(port, `/admin-api/threads/${thread}/messages`, { body: { text } });
  assert.ok(sent.status < 300, sent.text);
  await given(`${key}'s first turn ended`, () => store.listTurns(key).some((t) => t.summary.endedAt != null), detail);
  return { key, thread };
}

/// A file sent in a chat as the app sends one: uploaded, then named in a message. Its bytes' SHA-256.
export async function attach(port: number, thread: number, name: string, bytes: Buffer, text: string): Promise<string> {
  const up = await http(port, `/admin-api/uploads?name=${encodeURIComponent(name)}`, { raw: bytes });
  assert.equal(up.status, 200, up.text);
  const sent = await http(port, `/admin-api/threads/${thread}/messages`, { body: { text, attachments: [{ path: up.json.path, name }] } });
  assert.ok(sent.status < 300, sent.text);
  return sha(bytes);
}

/// The newest generation of `origin`'s copy kept at `data` (`replicas/w1/<origin>/<gen>/head.json`), or of the
/// station's own (`replica/own/w1/<gen>`).
export function newestHead(dir: string): { gen: string; dir: string; head: any } | null {
  if (!existsSync(dir)) return null;
  let best: { gen: string; dir: string; head: any } | null = null;
  for (const gen of readdirSync(dir)) {
    const head = readJson(join(dir, gen, "head.json"));
    if (head === null || typeof head.gen !== "string") continue;
    if (best === null || (head.made ?? 0) > (best.head.made ?? 0) || ((head.made ?? 0) === (best.head.made ?? 0) && head.to > best.head.to)) best = { gen, dir: join(dir, gen), head };
  }
  return best;
}

/// What a fresh station takes back of `origin`'s copy kept at `keeper` (`--builder replica-restore`, as a new station
/// restores a lost one before its store opens): its database's sessions and their messages, and the attached files
/// where its messages say. The keeper goes on writing while it is read (a newer head put, batches folded, files
/// dropped): the head is read once and only what it names is taken, and null is answered when that is gone already
/// (a newer head took its place; asked again, it is taken).
export async function restoreFrom(keeper: string, origin: string, name: string, from: string, bin: string) {
  const kept = join(keeper, "replicas", "w1", origin);
  const newest = newestHead(kept);
  assert.ok(newest !== null, `no copy of ${origin} kept at ${keeper}`);
  let headRaw: string;
  const taken = new Map<string, Buffer>();
  try {
    headRaw = readFileSync(join(newest.dir, "head.json"), "utf8");
    const head = JSON.parse(headRaw);
    for (const b of head.batches as string[]) taken.set(join(newest.gen, "log", b), readFileSync(join(newest.dir, "log", b)));
    for (const h of [...Object.keys(head.files ?? {}), ...Object.keys(head.transcriptFiles ?? {})]) taken.set(join("files", h), readFileSync(join(kept, "files", h)));
    newest.head = head;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT" || e instanceof SyntaxError) return null;
    throw e;
  }
  const to = fresh("restore");
  const copy = join(to, "restore", "copy");
  mkdirSync(join(copy, newest.gen, "log"), { recursive: true });
  mkdirSync(join(copy, "files"), { recursive: true });
  writeFileSync(join(copy, newest.gen, "head.json"), headRaw);
  for (const [p, bytes] of taken) writeFileSync(join(copy, p), bytes);
  writeFileSync(join(to, "restore", "ready.json"), JSON.stringify({ origin, workspace: "w1", gen: newest.gen, name, from }));
  await emptyStore(to);
  const r = spawnSync(binary!, ["--builder", "replica-restore", "--db", join(to, "stillfail.db"), "--data", to, "--now", "1000", "--sep", "/"], { encoding: "utf8", env: { PATH: bin, HOME: to, TMPDIR: tmpdir() } });
  assert.equal(r.status, 0, r.stderr);
  const said = JSON.parse(r.stdout.trim().split("\n").at(-1)!);
  assert.equal(said.error, undefined, JSON.stringify(said));
  assert.equal(said.ready?.origin, origin, JSON.stringify(said));
  const sessions = rows<{ key: string }>(to, "SELECT key FROM sessions ORDER BY key").map((x) => x.key);
  const said_ = (key: string) => rows<{ text: string }>(to, "SELECT e.text AS text FROM entries e JOIN thread_sessions t ON t.thread = e.thread WHERE t.session = ? AND e.kind = 'message' ORDER BY e.n", key).map((x) => x.text);
  const files = rows<{ attachments: string }>(to, "SELECT attachments FROM entries WHERE attachments IS NOT NULL AND attachments != '[]'")
    .flatMap((x) => JSON.parse(x.attachments) as { path: string; name: string }[])
    .map((f) => ({ name: f.name, path: f.path, sha: existsSync(f.path) ? sha(readFileSync(f.path)) : null }));
  return { to, gen: newest.gen, head: newest.head, sessions, said: said_, files };
}

/// The move page of `port` toward `to`.
export const movePage = async (port: number, to: string) => (await http(port, `/admin-api/move?to=${to}`)).json;
export const itemOf = (page: any, module: string, id: string) => page?.modules?.find((m: any) => m.id === module)?.items?.find((x: any) => x.id === id);

const RELAY = process.env.STILLFAIL_IROH_RELAY_DIR ? join(process.env.STILLFAIL_IROH_RELAY_DIR, "iroh-relay") : "";
export const relaySkip: string | false = RELAY === "" || !existsSync(RELAY) ? "no iroh-relay (STILLFAIL_IROH_RELAY_DIR)" : false;

/// A real iroh-relay of this run's own, ended with it: its URL.
export async function relayUp(): Promise<string> {
  const dir = fresh("relay");
  writeFileSync(join(dir, "relay.toml"), `enable_relay = true\nhttp_bind_addr = "127.0.0.1:0"\nenable_metrics = false\nenable_quic_addr_discovery = false\n`);
  const child = spawn(RELAY, ["--dev", "--config-path", join(dir, "relay.toml")], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, RUST_LOG: "info" } });
  children.push(child);
  let log = "";
  child.stdout!.on("data", (d) => (log += d));
  child.stderr!.on("data", (d) => (log += d));
  const address = await given("the relay serving", () => /relay: serving on (127\.0\.0\.1:[1-9]\d*)/.exec(log)?.[1], () => log.slice(-2000));
  return `http://${address}`;
}
