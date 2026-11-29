// G4 Scale Latency Budget Harness: 20,000 transcriptManifest chunks + 5,000-file host-I/O tree.
// Spawns real Rust Launcher + Node station (`engine: "node"`) and Pion station (`engine: "pion"`),
// seeds a deterministic 20k-chunk replica manifest (real sha256(content) == chunk hash) + 5k-file
// workspace tree (providing concurrent host disk-I/O contention; station-side `#remote` 5k dirsync
// scale gating lands with W2-B2), probes `/mcp` (`tools/list` and `chat_state`) and `/healthz`
// heartbeat concurrently every 100ms, and reports:
//   - max_tick_ms
//   - mcp_p99_ms
//   - mcp_timeouts
//   - rss_delta_mib (null if process RSS unavailable)
//   - s3_puts_observed (verifying 20k replica upload planning actually ran)
//
// Set STILLFAIL_SCALE_ENFORCE=1 to hard-fail if `pion` exceeds the G4 latency budget
// (mcp_timeouts === 0, mcp_p99_ms < 50ms, max_tick_ms < 500ms, s3_puts_observed > 0).
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer, request as httpRequest, type Server as HttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { encodeTranscriptManifest } from "../src/replica/manifest.ts";
import { Store } from "../src/store/store.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));
const mainTs = fileURLToPath(new URL("../src/main.ts", import.meta.url));

const SCALE_CHUNKS = Number(process.env.STILLFAIL_SCALE_CHUNKS ?? 20_000);
const SCALE_DIRSYNC_FILES = Number(process.env.STILLFAIL_SCALE_DIRSYNC_FILES ?? 5_000);
const PROBE_INTERVAL_MS = 100;
const PROBE_WINDOW_MS = Number(process.env.STILLFAIL_SCALE_WINDOW_MS ?? 8_000);
const S3_WAIT_MAX_MS = Number(process.env.STILLFAIL_SCALE_S3_WAIT_MS ?? 18_000);
const MCP_TIMEOUT_MS = 2_000;
const BUDGET_MCP_P99_MS = 50;
const BUDGET_MAX_TICK_MS = 500;
const ENFORCE_PION_BUDGET = process.env.STILLFAIL_SCALE_ENFORCE === "1";

const trackedDirs: string[] = [];
const trackedChildren: Array<{ child: ChildProcess; dataDir?: string }> = [];
const trackedServers: HttpServer[] = [];

function freshDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `sf-scale-${tag}-`));
  trackedDirs.push(dir);
  return dir;
}

/// Measure resident set size in MiB on Linux (`/proc/<pid>/statm`) or macOS (`ps -o rss=`).
/// Returns `null` when unavailable rather than silently reporting `0`.
function rssMiBOf(pid: number): number | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === "linux") {
    try {
      const statm = readFileSync(`/proc/${pid}/statm`, "utf8").trim().split(/\s+/);
      const pages = Number(statm[1]);
      if (!Number.isFinite(pages) || pages <= 0) return null;
      return (pages * 4096) / (1024 * 1024);
    } catch {
      return null;
    }
  }
  if (process.platform === "darwin") {
    try {
      const out = execFileSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8", timeout: 1_000 }).trim();
      const kib = Number(out);
      if (!Number.isFinite(kib) || kib <= 0) return null;
      return kib / 1024;
    } catch {
      return null;
    }
  }
  return null;
}

function readPidFromJson(path: string): number | null {
  try {
    const j = JSON.parse(readFileSync(path, "utf8"));
    return typeof j.pid === "number" && j.pid > 0 ? j.pid : null;
  } catch {
    return null;
  }
}

function readPidFromFile(path: string): number | null {
  try {
    const n = Number(readFileSync(path, "utf8").trim());
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

function readRunningStationPid(data: string): number | null {
  return readPidFromJson(join(data, "run/health.json")) ?? readPidFromJson(join(data, "run/mcp.json"));
}

function readMcpPort(data: string): number | null {
  try {
    const j = JSON.parse(readFileSync(join(data, "run/mcp.json"), "utf8"));
    return typeof j.port === "number" && j.port > 0 ? j.port : null;
  } catch {
    return null;
  }
}

function readAdminPort(data: string): number | null {
  try {
    const j = JSON.parse(readFileSync(join(data, "run/admin.json"), "utf8"));
    return typeof j.port === "number" && j.port > 0 ? j.port : null;
  } catch {
    return null;
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/// Stop launcher process group plus any exact station/front child PIDs recorded under `<data>/run/`.
async function stopChild(child: ChildProcess, dataDir?: string): Promise<void> {
  const extraPids = new Set<number>();
  if (dataDir) {
    for (const p of [
      readPidFromJson(join(dataDir, "run/health.json")),
      readPidFromJson(join(dataDir, "run/mcp.json")),
      readPidFromFile(join(dataDir, "run/front.pid")),
    ]) {
      if (p !== null && p !== process.pid && p !== child.pid) extraPids.add(p);
    }
  }

  if (child.exitCode === null && child.signalCode === null) {
    try {
      if (child.pid) process.kill(-child.pid, "SIGTERM");
    } catch {}
    try {
      child.kill("SIGTERM");
    } catch {}
    await Promise.race([
      new Promise<void>((r) => child.once("exit", () => r())),
      new Promise<void>((r) => setTimeout(r, 1_500)),
    ]);
    if (child.exitCode === null && child.signalCode === null) {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {}
      try {
        child.kill("SIGKILL");
      } catch {}
      await Promise.race([
        new Promise<void>((r) => child.once("exit", () => r())),
        new Promise<void>((r) => setTimeout(r, 1_000)),
      ]);
    }
  }

  for (const pid of extraPids) {
    if (isPidAlive(pid)) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {}
    }
  }
  if (extraPids.size > 0) {
    await new Promise((r) => setTimeout(r, 150));
    for (const pid of extraPids) {
      if (isPidAlive(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
    }
  }

  child.stdout?.destroy();
  child.stderr?.destroy();
  child.unref();
}

after(async () => {
  for (const s of trackedServers.splice(0)) {
    try {
      s.closeAllConnections?.();
      s.close();
    } catch {}
  }
  await Promise.all(trackedChildren.splice(0).map(({ child, dataDir }) => stopChild(child, dataDir)));
  for (const d of trackedDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

function resolveTarget(): string {
  if (process.platform === "darwin") return "darwin-arm64";
  return process.arch === "arm64" ? "linux-arm64" : "linux-x64";
}

function resolvePionBinary(): string {
  const envBin = process.env.STILLFAIL_STATION_PION;
  if (envBin && existsSync(envBin)) return envBin;
  const target = resolveTarget();
  const out = join(root, "pion/station-main/_build", `stillfail-station-pion-${target}`);
  if (!existsSync(out)) {
    execFileSync("bash", [join(root, "pion/station-main/scripts/build.sh"), target, out], {
      cwd: root,
      stdio: "inherit",
    });
  }
  return out;
}

function resolveNativeTool(envKey: string, name: string, binName: string): string {
  const envBin = process.env[envKey];
  if (envBin && existsSync(envBin)) return envBin;
  const target = resolveTarget();
  const dir = execFileSync(process.execPath, [join(root, "scripts/native.ts"), "path", name, target], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  const candidate = join(dir, process.platform === "win32" ? `${binName}.exe` : binName);
  assert.ok(existsSync(candidate), `${name} binary not found at ${candidate}`);
  return candidate;
}

function installReleaseDir(appDir: string, pionBin: string, readerBin: string, runnerBin: string): void {
  mkdirSync(join(appDir, "station"), { recursive: true });
  for (const [src, dst] of [
    [pionBin, "stillfail-station-pion"],
    [readerBin, "stillfail-reader"],
    [runnerBin, "stillfail-runner"],
  ] as const) {
    const target = join(appDir, "station", dst);
    copyFileSync(src, target);
    chmodSync(target, 0o755);
  }
  mkdirSync(join(appDir, "node", "bin"), { recursive: true });
  const nodeLink = join(appDir, "node", "bin", "node");
  if (!existsSync(nodeLink)) symlinkSync(process.execPath, nodeLink);
  writeFileSync(join(appDir, "station", "main.js"), `import ${JSON.stringify(pathToFileURL(mainTs).href)};\n`);
  writeFileSync(join(appDir, "BUILD"), "9918\n");
}

function sha256Hex(s: string | Buffer): string {
  return createHash("sha256").update(s).digest("hex");
}

interface ScaleChunkSpec {
  plain: string;
  chunk: string;
  bytes: Buffer;
}

/// Deterministic 20,000-chunk two-level 256-bucket `transcriptManifest` + `export.db` generator.
/// Every chunk's hash strictly equals `sha256(bytes)` of its real payload.
export function generateScaleReplicaFixture(
  dataDir: string,
  workspace: string,
  origin: string,
  stationName: string,
  chunkCount: number,
): {
  rootHash: string;
  leafCount: number;
  chunkCount: number;
  gen: string;
  chunks: ScaleChunkSpec[];
} {
  const replicaDir = join(dataDir, "replica");
  const manifestsDir = join(replicaDir, "manifests");
  const chunksDir = join(replicaDir, "chunks");
  const gen = "00000001-a1b2c3d4";
  const ownGenDir = join(replicaDir, "own", workspace, gen);
  mkdirSync(manifestsDir, { recursive: true });
  mkdirSync(chunksDir, { recursive: true });
  mkdirSync(ownGenDir, { recursive: true });

  const files: Record<string, number> = {};
  const chunks: ScaleChunkSpec[] = [];
  for (let i = 0; i < chunkCount; i++) {
    const bytes = Buffer.from(`synthetic-scale-chunk-${i}\n`, "utf8");
    const chunk = sha256Hex(bytes);
    const plain = sha256Hex(`synthetic-scale-plain-${i}\n`);
    files[chunk] = bytes.length;
    chunks.push({ plain, chunk, bytes });
  }

  const encoded = encodeTranscriptManifest(files);
  writeFileSync(join(manifestsDir, encoded.rootHash), encoded.rootBytes);
  for (const [leafHash, leaf] of encoded.leaves) {
    writeFileSync(join(manifestsDir, leafHash), leaf.bytes);
  }

  // Write schema-valid own/<ws>/<gen>/head.json with compact transcriptManifest reference.
  const head = {
    v: 1,
    origin,
    workspace,
    gen,
    name: stationName,
    dataDir,
    made: 1_700_000_000_000,
    to: 1,
    batches: [],
    files: {},
    transcriptManifest: encoded.rootHash,
    chats: 1,
    messages: 0,
    bytes: 0,
    runs: [],
  };
  writeFileSync(join(ownGenDir, "head.json"), JSON.stringify(head));

  // Seed replica/export.db so `--internal-replica-export` / `--builder replica-export` immediately
  // knows all 20,000 transcript chunks and emits the compact `transcriptManifest` head on its first pass.
  const expDb = new DatabaseSync(join(replicaDir, "export.db"));
  expDb.exec(`
    PRAGMA synchronous = OFF;
    PRAGMA journal_mode = MEMORY;
    CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS digests (ws TEXT NOT NULL, k TEXT NOT NULL, d TEXT NOT NULL, PRIMARY KEY (ws, k)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS threads (ws TEXT NOT NULL, thread INTEGER NOT NULL, PRIMARY KEY (ws, thread)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, size INTEGER NOT NULL, mtime INTEGER NOT NULL, hash TEXT NOT NULL) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS files_hash ON files (hash);
    CREATE TABLE IF NOT EXISTS sent (ws TEXT NOT NULL, path TEXT NOT NULL, PRIMARY KEY (ws, path)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS entering (ws TEXT NOT NULL, thread INTEGER NOT NULL, tbl TEXT NOT NULL, after INTEGER NOT NULL, upto INTEGER NOT NULL, PRIMARY KEY (ws, thread, tbl)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS transcript_files (ws TEXT NOT NULL, path TEXT NOT NULL, room TEXT, size INTEGER NOT NULL, mtime INTEGER NOT NULL, mode INTEGER NOT NULL, chunks_json TEXT NOT NULL, PRIMARY KEY (ws, path)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS transcript_chunks (plain_hash TEXT PRIMARY KEY, chunk_hash TEXT NOT NULL, comp_size INTEGER NOT NULL) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS transcript_chunk_gc (chunk_hash TEXT PRIMARY KEY, gone_at INTEGER NOT NULL) WITHOUT ROWID;
  `);
  expDb.exec("BEGIN");
  const insChunk = expDb.prepare(
    "INSERT OR REPLACE INTO transcript_chunks (plain_hash, chunk_hash, comp_size) VALUES (?, ?, ?)",
  );
  for (const c of chunks) {
    insChunk.run(c.plain, c.chunk, c.bytes.length);
  }
  const insTf = expDb.prepare(
    "INSERT OR REPLACE INTO transcript_files (ws, path, room, size, mtime, mode, chunks_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  const groupSize = 100;
  for (let g = 0; g < chunks.length; g += groupSize) {
    const slice = chunks.slice(g, g + groupSize);
    const totalLen = slice.reduce((acc, s) => acc + s.bytes.length, 0);
    const chunksJson = JSON.stringify(slice.map((s) => [s.plain, s.chunk, s.bytes.length]));
    insTf.run(
      workspace,
      `transcripts/scale-session-${String(g / groupSize).padStart(4, "0")}.jsonl`,
      null,
      totalLen,
      1_700_000_000_000,
      0o644,
      chunksJson,
    );
  }
  const insMeta = expDb.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)");
  insMeta.run(`gen:${workspace}`, gen);
  insMeta.run(`to:${workspace}`, "1");
  expDb.exec("COMMIT");
  expDb.exec("CREATE INDEX IF NOT EXISTS transcript_chunks_hash ON transcript_chunks (chunk_hash);");
  expDb.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
  expDb.close();

  return { rootHash: encoded.rootHash, leafCount: encoded.leaves.size, chunkCount, gen, chunks };
}

/// Populate all 20,000 chunk files on disk with exact content matching each chunk's SHA-256 hash.
function populateReplicaChunkFiles(dataDir: string, chunks: ScaleChunkSpec[]): void {
  const chunksDir = join(dataDir, "replica", "chunks");
  mkdirSync(chunksDir, { recursive: true });
  for (const c of chunks) {
    writeFileSync(join(chunksDir, c.chunk), c.bytes);
  }
}

/// Deterministic 5,000-file tree generator (50 subdirs x 100 files) used for concurrent host
/// disk-I/O contention in an isolated child process during the probe window (station-side
/// `#remote` 5k dirsync scale gating lands with W2-B2).
export function generateDirsyncTree(targetDir: string, fileCount: number): { treeDir: string; count: number } {
  const treeDir = join(targetDir, "dirsync-tree");
  mkdirSync(treeDir, { recursive: true });
  const subdirs = 50;
  for (let d = 0; d < subdirs; d++) {
    mkdirSync(join(treeDir, `pkg-${String(d).padStart(2, "0")}`), { recursive: true });
  }
  for (let i = 0; i < fileCount; i++) {
    const d = i % subdirs;
    const f = Math.floor(i / subdirs);
    const p = join(treeDir, `pkg-${String(d).padStart(2, "0")}`, `mod-${String(f).padStart(4, "0")}.txt`);
    writeFileSync(p, `synthetic-dirsync-file-${i}\n`);
  }
  return { treeDir, count: fileCount };
}

async function startMockS3Server(): Promise<{ server: HttpServer; port: number; stats: { puts: number; gets: number; heads: number } }> {
  const stats = { puts: 0, gets: 0, heads: 0 };
  const server = createHttpServer((req, res) => {
    if (req.method === "PUT") stats.puts++;
    else if (req.method === "HEAD") stats.heads++;
    else stats.gets++;
    req.resume();
    req.on("end", () => {
      if (req.method === "GET" && (req.url ?? "").includes("list-type=2")) {
        res.writeHead(200, { "content-type": "application/xml" });
        res.end('<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>');
        return;
      }
      if (req.method === "HEAD") {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { etag: '"synthetic-etag"' });
      res.end();
    });
  });
  trackedServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  server.unref();
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  return { server, port: addr.port, stats };
}

/// Strictly validates JSON-RPC 200 OK with a real `result` (never counts 4xx or JSON-RPC errors as ok).
function httpMcpProbe(
  port: number,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
  requireJsonRpcResult: boolean,
): Promise<{ ok: boolean; status: number; latencyMs: number; timedOut: boolean }> {
  const started = performance.now();
  return new Promise((resolve) => {
    let settled = false;
    let hardTimer: ReturnType<typeof setTimeout> | undefined;
    const done = (ok: boolean, status: number, timedOut: boolean) => {
      if (settled) return;
      settled = true;
      if (hardTimer !== undefined) clearTimeout(hardTimer);
      resolve({ ok, status, latencyMs: performance.now() - started, timedOut });
    };
    const req = httpRequest(
      { host: "127.0.0.1", port, path: "/mcp", method: "POST", headers, timeout: timeoutMs, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        const finish = () => {
          const status = res.statusCode ?? 0;
          if (!requireJsonRpcResult) {
            done(status > 0, status, false);
            return;
          }
          if (status !== 200) {
            done(false, status, false);
            return;
          }
          const raw = Buffer.concat(chunks).toString("utf8").trim();
          // Support both plain JSON and SSE `data: {...}` Streamable HTTP framing.
          const jsonLine = raw.startsWith("data:")
            ? raw
                .split("\n")
                .map((l) => l.trim())
                .find((l) => l.startsWith("data:"))
                ?.slice(5)
                .trim() ?? ""
            : raw;
          try {
            const parsed = JSON.parse(jsonLine);
            const hasResult = parsed && typeof parsed === "object" && "result" in parsed && !("error" in parsed);
            done(Boolean(hasResult), status, false);
          } catch {
            done(false, status, false);
          }
        };
        res.on("end", finish);
        res.on("close", finish);
      },
    );
    hardTimer = setTimeout(() => {
      req.destroy();
      done(false, 0, true);
    }, timeoutMs);
    hardTimer.unref?.();
    req.on("timeout", () => {
      req.destroy();
      done(false, 0, true);
    });
    req.on("error", () => done(false, 0, false));
    req.write(body);
    req.end();
  });
}

function httpGetWithTimeout(
  port: number,
  path: string,
  timeoutMs: number,
): Promise<{ ok: boolean; status: number; latencyMs: number; timedOut: boolean }> {
  const started = performance.now();
  return new Promise((resolve) => {
    let settled = false;
    let hardTimer: ReturnType<typeof setTimeout> | undefined;
    const done = (ok: boolean, status: number, timedOut: boolean) => {
      if (settled) return;
      settled = true;
      if (hardTimer !== undefined) clearTimeout(hardTimer);
      resolve({ ok, status, latencyMs: performance.now() - started, timedOut });
    };
    const req = httpRequest({ host: "127.0.0.1", port, path, method: "GET", timeout: timeoutMs, agent: false }, (res) => {
      res.resume();
      const finish = () => done((res.statusCode ?? 0) === 200, res.statusCode ?? 0, false);
      res.on("end", finish);
      res.on("close", finish);
    });
    hardTimer = setTimeout(() => {
      req.destroy();
      done(false, 0, true);
    }, timeoutMs);
    hardTimer.unref?.();
    req.on("timeout", () => {
      req.destroy();
      done(false, 0, true);
    });
    req.on("error", () => done(false, 0, false));
    req.end();
  });
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

async function until<T>(what: string, fn: () => T | null | undefined | false | Promise<T | null | undefined | false>, ms = 25_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v as T;
    } catch {}
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`timeout waiting for ${what}`);
}

export interface ScaleMetrics {
  engine: "node" | "pion";
  chunks: number;
  host_io_tree_files: number;
  probes_total: number;
  mcp_ok: number;
  mcp_errors: number;
  mcp_timeouts: number;
  mcp_p50_ms: number;
  mcp_p99_ms: number;
  max_tick_ms: number;
  heartbeat_max_ms: number;
  rss_baseline_mib: number | null;
  rss_peak_mib: number | null;
  rss_delta_mib: number | null;
  s3_puts_observed: number;
  s3_gets_observed: number;
  budget_pass: boolean;
}

async function runEngineScaleBaseline(
  engine: "node" | "pion",
  appDir: string,
  launcherBin: string,
): Promise<ScaleMetrics> {
  const ws = "test-ws-01";
  const dataDir = freshDir(`data-${engine}`);
  const driveRoot = join(dataDir, "drive");
  mkdirSync(join(dataDir, "mesh"), { recursive: true });
  mkdirSync(driveRoot, { recursive: true });

  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pkcs8 = privateKey.export({ type: "pkcs8", format: "der" }) as Buffer;
  const spki = publicKey.export({ type: "spki", format: "der" }) as Buffer;
  const seed = pkcs8.subarray(pkcs8.length - 32);
  const stationId = spki.subarray(spki.length - 32).toString("hex");
  const encKey = sha256Hex("synthetic-s3-encryption-key");
  const stationName = `scale-${engine}`;

  writeFileSync(join(dataDir, "mesh/secret.key"), seed, { mode: 0o600 });
  writeFileSync(
    join(dataDir, "mesh/cloud.json"),
    JSON.stringify({
      origin: "",
      station: stationId,
      workspace: ws,
      workspace_name: "Synthetic Scale WS",
      name: stationName,
      relay_url: "",
      relay_urls: [],
      grant_keys: { keys: [] },
      peers: [],
      revocations: [],
    }),
    { mode: 0o600 },
  );

  const s3 = await startMockS3Server();
  const baseConfig = {
    engine,
    driveRoots: [driveRoot],
    backup: {
      stations: [],
      acceptOthers: true,
      uploadMbps: 0,
      s3: [
        {
          id: "local-s3",
          name: "local-s3",
          endpoint: `http://127.0.0.1:${s3.port}`,
          region: "us-east-1",
          bucket: "synthetic-scale-bucket",
          prefix: "scale/",
          accessKeyId: "synthetic-ak",
          secretAccessKey: "synthetic-sk",
          encryptionKey: encKey,
          includeTranscripts: true,
        },
      ],
    },
  };
  writeFileSync(join(dataDir, "config.json"), JSON.stringify(baseConfig) + "\n");

  // Seed 1 synthetic session + thread + 5,000-file tree for concurrent host disk-I/O contention
  // (generated strictly BEFORE the 100ms probe window; station-side `#remote` 5k dirsync scale
  // gating lands with W2-B2).
  const syntheticToken = sha256Hex(`synthetic-mcp-token-${engine}`);
  const sessWs = join(dataDir, "sessions/chat/scale-probe-01/workspace");
  mkdirSync(sessWs, { recursive: true });
  const { count: dirsyncCount } = generateDirsyncTree(sessWs, SCALE_DIRSYNC_FILES);
  assert.equal(dirsyncCount, SCALE_DIRSYNC_FILES);

  const seededStore = Store.open(join(dataDir, "stillfail.db"));
  seededStore.insertSession({
    key: "chat:scale-probe-01",
    connect: "chat",
    scope: "thread",
    title: "Scale Probe Session",
    createdBy: "lin@example.com",
    runtime: "claude",
    profile: "synthetic-prof",
    workspace: sessWs,
    cwd: sessWs,
    token: syntheticToken,
    createdAt: 1_700_000_000_000,
    lastActiveAt: 1_700_000_000_000,
    ws,
  });
  const thread = seededStore.openThread("chat", "CHAT", "1700000000.000001", "Scale Probe", "lin@example.com");
  seededStore.joinThread(thread.id, "chat:scale-probe-01", "chat");
  seededStore.close();

  // Seed 20,000 transcriptManifest chunks + export.db BEFORE boot.
  const tFix = performance.now();
  const replicaFixture = generateScaleReplicaFixture(dataDir, ws, stationId, stationName, SCALE_CHUNKS);
  process.stderr.write(`[scale-gate] ${engine}: manifest+db+5k-tree seeded (${SCALE_CHUNKS} chunks) in ${(performance.now() - tFix).toFixed(0)}ms\n`);

  const lc = spawn(launcherBin, ["run", "--app", appDir, "--data", dataDir], {
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
      STILLFAIL_NO_DISCOVERY: "1",
      STILLFAIL_NO_DHT: "1",
      STILLFAIL_NO_CLOUD: "1",
    },
  });
  trackedChildren.push({ child: lc, dataDir });
  let lcErr = "";
  lc.stderr?.on("data", (d: Buffer) => {
    if (lcErr.length < 16384) lcErr += d.toString("utf8");
  });
  lc.stdout?.resume();

  try {
    const tBoot = performance.now();
    const mcpPort = await until(`${engine} mcp.json port`, () => readMcpPort(dataDir), 15_000);
    await until(
      `${engine} /mcp ready`,
      async () => {
        const res = await httpMcpProbe(
          mcpPort,
          { "content-type": "application/json", host: `127.0.0.1:${mcpPort}` },
          "{}",
          1_000,
          false,
        );
        return !res.timedOut && res.status > 0;
      },
      25_000,
    ).catch((err) => {
      let stationLog = "";
      try {
        stationLog = readFileSync(join(dataDir, "logs/station.log"), "utf8").split("\n").slice(-30).join("\n");
      } catch {}
      throw new Error(`${(err as Error).message}\n--- ${engine} stderr ---\n${lcErr}\n--- station.log ---\n${stationLog}`);
    });
    process.stderr.write(`[scale-gate] ${engine}: /mcp ready on :${mcpPort} in ${(performance.now() - tBoot).toFixed(0)}ms\n`);

    const adminMatch = /serves admin on port (\d{1,5})(?:\D|$)/.exec(lcErr);
    const parsedAdmin = adminMatch ? Number(adminMatch[1]) : null;
    const adminPort = readAdminPort(dataDir) ?? (parsedAdmin !== null && parsedAdmin > 0 && parsedAdmin < 65536 ? parsedAdmin : null);
    const stationPid = readRunningStationPid(dataDir) ?? lc.pid ?? 0;
    const rssBaseline = rssMiBOf(stationPid);

    // Populate all 20,000 real-content chunk files on disk (outside the probe window), then trigger
    // a real chat write via /mcp `chat_create` so both engines schedule `replica-export` -> 20k manifest -> S3.
    populateReplicaChunkFiles(dataDir, replicaFixture.chunks);
    const authHeaders = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${syntheticToken}`,
      host: `127.0.0.1:${mcpPort}`,
    };
    const createRes = await httpMcpProbe(
      mcpPort,
      authHeaders,
      JSON.stringify({
        jsonrpc: "2.0",
        id: 9999,
        method: "tools/call",
        params: {
          name: "chat_create",
          arguments: { key: `scale-trig-${engine}`, for: "person", title: "Scale Trigger", text: "trigger 20k replica export" },
        },
      }),
      3_000,
      true,
    );
    assert.equal(createRes.ok, true, `${engine}: chat_create trigger must return HTTP 200 + JSON-RPC result`);

    // Spawn the 5,000-file host disk-I/O tree walk in a separate child process (strictly isolated
    // from this test process's 100ms probe event loop; station-side `#remote` 5k dirsync scale
    // gating lands with W2-B2) while probing `/mcp` (`tools/list` & `chat_state`) and `/healthz`
    // heartbeat every 100ms.
    const dirsyncWorker = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { listLocal } from ${JSON.stringify(pathToFileURL(join(root, "station/test/dirsync-reference.ts")).href)}; const r = await listLocal(process.argv[1]); if (r.files.length !== Number(process.argv[2])) process.exit(2);`,
        join(sessWs, "dirsync-tree"),
        String(SCALE_DIRSYNC_FILES),
      ],
      { stdio: "ignore", detached: true },
    );
    trackedChildren.push({ child: dirsyncWorker });
    const dirsyncDone = new Promise<number>((resolve) => {
      dirsyncWorker.once("exit", (code) => resolve(code ?? 1));
    });

    const mcpLatencies: number[] = [];
    const hbLatencies: number[] = [];
    let mcpOk = 0;
    let mcpErrors = 0;
    let mcpTimeouts = 0;
    let rssPeak = rssBaseline;
    let probesTotal = 0;

    const startedAt = Date.now();
    const minEndAt = startedAt + PROBE_WINDOW_MS;
    const maxEndAt = startedAt + Math.max(PROBE_WINDOW_MS, S3_WAIT_MAX_MS);
    let seq = 0;
    try {
      while (Date.now() < minEndAt || (s3.stats.puts === 0 && Date.now() < maxEndAt)) {
        const tickStart = performance.now();
        seq++;
        const payload =
          seq % 2 === 1
            ? JSON.stringify({ jsonrpc: "2.0", id: seq, method: "tools/list", params: {} })
            : JSON.stringify({
                jsonrpc: "2.0",
                id: seq,
                method: "tools/call",
                params: { name: "chat_state", arguments: { kind: "all_done", done: "scale probe" } },
              });
        const mcpPromise = httpMcpProbe(mcpPort, authHeaders, payload, MCP_TIMEOUT_MS, true);
        const hbPromise =
          adminPort !== null
            ? httpGetWithTimeout(adminPort, "/healthz", MCP_TIMEOUT_MS)
            : Promise.resolve({ ok: true, status: 200, latencyMs: 0, timedOut: false });

        const [mcpRes, hbRes] = await Promise.all([mcpPromise, hbPromise]);
        probesTotal++;
        if (mcpRes.timedOut) {
          mcpTimeouts++;
        } else if (mcpRes.ok) {
          mcpOk++;
        } else {
          mcpErrors++;
        }
        mcpLatencies.push(mcpRes.latencyMs);
        if (adminPort !== null) hbLatencies.push(hbRes.latencyMs);

        const curPid = readRunningStationPid(dataDir) ?? stationPid;
        const curRss = rssMiBOf(curPid);
        if (curRss !== null && (rssPeak === null || curRss > rssPeak)) rssPeak = curRss;

        const elapsed = performance.now() - tickStart;
        if (elapsed < PROBE_INTERVAL_MS) {
          await new Promise((r) => setTimeout(r, PROBE_INTERVAL_MS - elapsed));
        }
      }
    } finally {
      await stopChild(dirsyncWorker);
    }
    const dirsyncCode = await dirsyncDone;
    assert.equal(dirsyncCode, 0, `${engine}: isolated 5k dirsync worker must exit 0`);

    process.stderr.write(
      `[scale-gate] ${engine}: done (${probesTotal} probes, ok=${mcpOk}, err=${mcpErrors}, timeouts=${mcpTimeouts}, s3=${JSON.stringify(s3.stats)})\n`,
    );

    mcpLatencies.sort((a, b) => a - b);
    hbLatencies.sort((a, b) => a - b);

    const mcpP50 = Number(percentile(mcpLatencies, 50).toFixed(2));
    const mcpP99 = Number(percentile(mcpLatencies, 99).toFixed(2));
    const maxTick = Number(Math.max(mcpLatencies.at(-1) ?? 0, hbLatencies.at(-1) ?? 0).toFixed(2));
    const hbMax = Number((hbLatencies.at(-1) ?? 0).toFixed(2));
    const rssDelta =
      rssBaseline !== null && rssPeak !== null ? Number(Math.max(0, rssPeak - rssBaseline).toFixed(2)) : null;
    const budgetPass =
      mcpTimeouts === 0 &&
      mcpErrors === 0 &&
      mcpP99 < BUDGET_MCP_P99_MS &&
      maxTick < BUDGET_MAX_TICK_MS &&
      s3.stats.puts > 0;

    return {
      engine,
      chunks: SCALE_CHUNKS,
      host_io_tree_files: SCALE_DIRSYNC_FILES,
      probes_total: probesTotal,
      mcp_ok: mcpOk,
      mcp_errors: mcpErrors,
      mcp_timeouts: mcpTimeouts,
      mcp_p50_ms: mcpP50,
      mcp_p99_ms: mcpP99,
      max_tick_ms: maxTick,
      heartbeat_max_ms: hbMax,
      rss_baseline_mib: rssBaseline !== null ? Number(rssBaseline.toFixed(2)) : null,
      rss_peak_mib: rssPeak !== null ? Number(rssPeak.toFixed(2)) : null,
      rss_delta_mib: rssDelta,
      s3_puts_observed: s3.stats.puts,
      s3_gets_observed: s3.stats.gets,
      budget_pass: budgetPass,
    };
  } finally {
    await stopChild(lc, dataDir);
    s3.server.closeAllConnections?.();
    s3.server.close();
  }
}

test(
  "G4 scale latency budget: 20k transcriptManifest chunks + 5k host-I/O tree (Node baseline vs Pion)",
  { skip: process.platform === "win32" ? "Unix-only scale harness" : false, timeout: 120_000 },
  async () => {
    const pionBin = resolvePionBinary();
    const launcherBin = resolveNativeTool("STILLFAIL_LAUNCHER", "launcher", "stillfail-station");
    const readerBin = resolveNativeTool("STILLFAIL_MB_READER", "reader", "stillfail-reader");
    const runnerBin = resolveNativeTool("STILLFAIL_RUNNER", "runner", "stillfail-runner");

    const workDir = freshDir("work");
    const appDir = join(workDir, "app");
    installReleaseDir(appDir, pionBin, readerBin, runnerBin);

    const only = process.env.STILLFAIL_SCALE_ENGINE;
    const nodeMetrics = only === "pion" ? null : await runEngineScaleBaseline("node", appDir, launcherBin);
    const pionMetrics = only === "node" ? null : await runEngineScaleBaseline("pion", appDir, launcherBin);

    console.log("SCALE_GATE_BASELINE=" + JSON.stringify({ node: nodeMetrics, pion: pionMetrics }, null, 2));

    // Node baseline must stay responsive with 0 timeouts, 0 errors, and real S3 replica uploads observed.
    if (nodeMetrics) {
      assert.ok(nodeMetrics.probes_total >= 10, `expected >= 10 node probes, got ${nodeMetrics.probes_total}`);
      assert.equal(nodeMetrics.mcp_timeouts, 0, `node mcp_timeouts=${nodeMetrics.mcp_timeouts}`);
      assert.equal(nodeMetrics.mcp_errors, 0, `node mcp_errors=${nodeMetrics.mcp_errors}`);
      assert.ok(nodeMetrics.s3_puts_observed > 0, `expected node s3_puts_observed > 0, got ${nodeMetrics.s3_puts_observed}`);
      assert.ok(
        nodeMetrics.max_tick_ms < BUDGET_MAX_TICK_MS,
        `node max_tick_ms=${nodeMetrics.max_tick_ms} exceeded ${BUDGET_MAX_TICK_MS}ms`,
      );
    }

    // Pion measurements are always collected; hard-enforced when STILLFAIL_SCALE_ENFORCE=1.
    if (pionMetrics) {
      assert.ok(pionMetrics.probes_total >= 1, `expected >= 1 pion probe, got ${pionMetrics.probes_total}`);
      if (ENFORCE_PION_BUDGET) {
        assert.equal(pionMetrics.mcp_timeouts, 0, `pion mcp_timeouts=${pionMetrics.mcp_timeouts}`);
        assert.equal(pionMetrics.mcp_errors, 0, `pion mcp_errors=${pionMetrics.mcp_errors}`);
        assert.ok(pionMetrics.s3_puts_observed > 0, `expected pion s3_puts_observed > 0, got ${pionMetrics.s3_puts_observed}`);
        assert.ok(
          pionMetrics.mcp_p99_ms < BUDGET_MCP_P99_MS,
          `pion mcp_p99_ms=${pionMetrics.mcp_p99_ms} exceeded ${BUDGET_MCP_P99_MS}ms`,
        );
        assert.ok(
          pionMetrics.max_tick_ms < BUDGET_MAX_TICK_MS,
          `pion max_tick_ms=${pionMetrics.max_tick_ms} exceeded ${BUDGET_MAX_TICK_MS}ms`,
        );
      }
    }
  },
);
