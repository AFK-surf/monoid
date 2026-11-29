// G4 Scale Latency Budget Harness: 20,000 transcriptManifest chunks + 5,000 dirsync files.
// Spawns real Rust Launcher + Node station (`engine: "node"`) and Pion station (`engine: "pion"`),
// seeds a deterministic 20k-chunk replica manifest + 5k-file dirsync tree, probes `/mcp` (`tools/list`
// & `chat_state`) and `/healthz` heartbeat concurrently every 100ms, and reports:
//   - max_tick_ms
//   - mcp_p99_ms
//   - mcp_timeouts
//   - rss_delta_mib
//
// Set STILLFAIL_SCALE_ENFORCE=1 to hard-fail if `pion` exceeds the G4 latency budget
// (mcp_timeouts === 0, mcp_p99_ms < 50ms, max_tick_ms < 500ms).
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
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
import { listLocal } from "../test/dirsync-reference.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));
const mainTs = fileURLToPath(new URL("../src/main.ts", import.meta.url));

const SCALE_CHUNKS = Number(process.env.STILLFAIL_SCALE_CHUNKS ?? 20_000);
const SCALE_DIRSYNC_FILES = Number(process.env.STILLFAIL_SCALE_DIRSYNC_FILES ?? 5_000);
const PROBE_INTERVAL_MS = 100;
const PROBE_WINDOW_MS = Number(process.env.STILLFAIL_SCALE_WINDOW_MS ?? 8_000);
const MCP_TIMEOUT_MS = 2_000;
const BUDGET_MCP_P99_MS = 50;
const BUDGET_MAX_TICK_MS = 500;
const ENFORCE_PION_BUDGET = process.env.STILLFAIL_SCALE_ENFORCE === "1";

const trackedDirs: string[] = [];
const trackedChildren: ChildProcess[] = [];
const trackedServers: HttpServer[] = [];

function freshDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `sf-scale-${tag}-`));
  trackedDirs.push(dir);
  return dir;
}

function rssMiBOf(pid: number): number {
  try {
    const statm = readFileSync(`/proc/${pid}/statm`, "utf8").trim().split(/\s+/);
    const pages = Number(statm[1] ?? 0);
    return (pages * 4096) / (1024 * 1024);
  } catch {
    return 0;
  }
}

function readRunningStationPid(data: string): number | null {
  try {
    const raw = readFileSync(join(data, "run/health.json"), "utf8");
    const j = JSON.parse(raw);
    if (typeof j.pid === "number" && j.pid > 0) return j.pid;
  } catch {}
  try {
    const raw = readFileSync(join(data, "run/mcp.json"), "utf8");
    const j = JSON.parse(raw);
    if (typeof j.pid === "number" && j.pid > 0) return j.pid;
  } catch {}
  return null;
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

async function stopChild(child: ChildProcess): Promise<void> {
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
  await Promise.all(trackedChildren.splice(0).map((c) => stopChild(c)));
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

/// Deterministic 20,000-chunk two-level 256-bucket `transcriptManifest` + `export.db` generator.
/// Chunks on disk (`replica/chunks/<hash>`) are populated separately via `populateReplicaChunkFiles`
/// so station boot stays fast while the full 20,000-chunk manifest + DB + chunk files are active
/// during the measurement window.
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
  chunkHashes: string[];
} {
  const replicaDir = join(dataDir, "replica");
  const manifestsDir = join(replicaDir, "manifests");
  const chunksDir = join(replicaDir, "chunks");
  const gen = "00000001-a1b2c3d4";
  const ownGenDir = join(replicaDir, "own", workspace, gen);
  mkdirSync(manifestsDir, { recursive: true });
  mkdirSync(chunksDir, { recursive: true });
  mkdirSync(ownGenDir, { recursive: true });

  const templateBytes = Buffer.from("synthetic-scale-chunk-payload-v1\n", "utf8");
  const files: Record<string, number> = {};
  const chunkEntries: Array<{ plain: string; chunk: string; size: number }> = [];
  const chunkHashes: string[] = [];
  for (let i = 0; i < chunkCount; i++) {
    const plain = sha256Hex(`scale-plain-${i}`);
    const chunk = sha256Hex(`scale-chunk-${i}`);
    const size = templateBytes.length;
    files[chunk] = size;
    chunkEntries.push({ plain, chunk, size });
    chunkHashes.push(chunk);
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
  for (const e of chunkEntries) {
    insChunk.run(e.plain, e.chunk, e.size);
  }
  const insTf = expDb.prepare(
    "INSERT OR REPLACE INTO transcript_files (ws, path, room, size, mtime, mode, chunks_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  // Group into 200 synthetic transcript files of 100 chunks each (20,000 chunks total).
  const groupSize = 100;
  for (let g = 0; g < chunkEntries.length; g += groupSize) {
    const slice = chunkEntries.slice(g, g + groupSize);
    const chunksJson = JSON.stringify(slice.map((s) => [s.plain, s.chunk, s.size]));
    insTf.run(
      workspace,
      `transcripts/scale-session-${String(g / groupSize).padStart(4, "0")}.jsonl`,
      null,
      slice.length * templateBytes.length,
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

  return { rootHash: encoded.rootHash, leafCount: encoded.leaves.size, chunkCount, gen, chunkHashes };
}

function populateReplicaChunkFiles(dataDir: string, chunkHashes: string[]): void {
  const chunksDir = join(dataDir, "replica", "chunks");
  mkdirSync(chunksDir, { recursive: true });
  const templateChunk = join(chunksDir, "_template.bin");
  const templateBytes = Buffer.from("synthetic-scale-chunk-payload-v1\n", "utf8");
  writeFileSync(templateChunk, templateBytes);
  for (const chunk of chunkHashes) {
    const dst = join(chunksDir, chunk);
    if (!existsSync(dst)) {
      try {
        linkSync(templateChunk, dst);
      } catch {
        writeFileSync(dst, templateBytes);
      }
    }
  }
}

/// Deterministic 5,000-file dirsync tree generator (50 subdirs x 100 files).
export function generateDirsyncTree(baseDir: string, fileCount: number): string {
  const treeDir = join(baseDir, "dirsync-tree");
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
  return treeDir;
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

function httpPostWithTimeout(
  port: number,
  path: string,
  headers: Record<string, string>,
  body: string,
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
    const req = httpRequest(
      { host: "127.0.0.1", port, path, method: "POST", headers, timeout: timeoutMs, agent: false },
      (res) => {
        res.resume();
        res.on("end", () => done((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 500, res.statusCode ?? 0, false));
        res.on("close", () => done((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 500, res.statusCode ?? 0, false));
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
      res.on("end", () => done((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 500, res.statusCode ?? 0, false));
      res.on("close", () => done((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 500, res.statusCode ?? 0, false));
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
  dirsync_files: number;
  probes_total: number;
  mcp_ok: number;
  mcp_timeouts: number;
  mcp_p50_ms: number;
  mcp_p99_ms: number;
  max_tick_ms: number;
  heartbeat_max_ms: number;
  rss_baseline_mib: number;
  rss_peak_mib: number;
  rss_delta_mib: number;
  s3_puts_observed: number;
  dirsync_walk_ms: number;
  budget_pass: boolean;
}

async function runEngineScaleBaseline(
  engine: "node" | "pion",
  appDir: string,
  launcherBin: string,
  dirsyncTree: string,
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
  const peerId = sha256Hex("synthetic-peer-scale");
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
      name: `scale-${engine}`,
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

  // Seed 1 synthetic session with a real 64-hex Bearer token in stillfail.db so /mcp
  // executes real authenticated tools/list and chat_state handlers on both engines.
  const syntheticToken = sha256Hex(`synthetic-mcp-token-${engine}`);
  const sessWs = join(dataDir, "sessions/chat/scale-probe-01/workspace");
  mkdirSync(sessWs, { recursive: true });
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

  // Seed 20,000 transcriptManifest chunks + export.db BEFORE boot while backup.s3 is empty
  // (no export/upload runs during boot, so /mcp becomes ready cleanly in ~2s).
  const tFix = performance.now();
  const replicaFixture = generateScaleReplicaFixture(dataDir, ws, stationId, stationName, SCALE_CHUNKS);
  process.stderr.write(`[scale-gate] ${engine}: manifest+db seeded (${SCALE_CHUNKS} chunks) in ${(performance.now() - tFix).toFixed(0)}ms\n`);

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
  trackedChildren.push(lc);
  let lcErr = "";
  lc.stderr?.on("data", (d: Buffer) => {
    if (lcErr.length < 8192) lcErr += d.toString("utf8");
  });
  lc.stdout?.resume();

  try {
    const tBoot = performance.now();
    const mcpPort = await until(`${engine} mcp.json port`, () => readMcpPort(dataDir), 15_000);
    process.stderr.write(`[scale-gate] ${engine}: mcp.json port=${mcpPort} in ${(performance.now() - tBoot).toFixed(0)}ms\n`);
    // Wait until the station process itself has finished booting and answers /mcp (401 without bearer).
    let readyTries = 0;
    await until(
      `${engine} /mcp ready`,
      async () => {
        readyTries++;
        const res = await httpPostWithTimeout(
          mcpPort,
          "/mcp",
          {
            "content-type": "application/json",
            host: `127.0.0.1:${mcpPort}`,
          },
          "{}",
          1_000,
        );
        if (readyTries % 10 === 0) {
          process.stderr.write(`[scale-gate] ${engine}: ready try #${readyTries} status=${res.status} timedOut=${res.timedOut}\n`);
        }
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
    const adminMatch = /serves admin on port (\d+)/.exec(lcErr);
    const adminPort = readAdminPort(dataDir) ?? (adminMatch ? Number(adminMatch[1]) : null);
    const stationPid = readRunningStationPid(dataDir) ?? lc.pid ?? 0;
    const rssBaseline = stationPid > 0 ? rssMiBOf(stationPid) : 0;

    // Populate the 20,000 chunk files now that /mcp is ready, then trigger a chat write via /mcp `chat_create`
    // so both Node and Pion mark the store dirty and run `replica-export` -> 20k `transcriptManifest` planning -> S3.
    populateReplicaChunkFiles(dataDir, replicaFixture.chunkHashes);
    const createRes = await httpPostWithTimeout(
      mcpPort,
      "/mcp",
      {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${syntheticToken}`,
        host: `127.0.0.1:${mcpPort}`,
      },
      JSON.stringify({
        jsonrpc: "2.0",
        id: 9999,
        method: "tools/call",
        params: { name: "chat_create", arguments: { key: `scale-trig-${engine}`, for: "person", title: "Scale Trigger", text: "trigger 20k replica export" } },
      }),
      3_000,
    );
    process.stderr.write(`[scale-gate] ${engine}: backup.s3 armed + chat_create status=${createRes.status} (${createRes.latencyMs.toFixed(0)}ms)\n`);

    // Collect concurrent 100ms `/mcp` (`tools/list` + `chat_state`) + heartbeat probes
    // while the 20,000-chunk replica export/upload planner and 5,000-file dirsync tree walk run.
    const mcpLatencies: number[] = [];
    const hbLatencies: number[] = [];
    let mcpOk = 0;
    let mcpTimeouts = 0;
    let rssPeak = rssBaseline;
    let probesTotal = 0;

    // Kick off a real 5,000-file dirsync listing in parallel with the 20k replica window.
    const dirsyncStart = performance.now();
    const dirsyncPromise = listLocal(dirsyncTree).then(
      (listing) => {
        assert.equal(listing.files.length, SCALE_DIRSYNC_FILES, "dirsync listing must cover all files");
        return performance.now() - dirsyncStart;
      },
      (err) => {
        throw err;
      },
    );

    const endAt = Date.now() + PROBE_WINDOW_MS;
    let seq = 0;
    try {
      while (Date.now() < endAt) {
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
        const mcpPromise = httpPostWithTimeout(
          mcpPort,
          "/mcp",
          {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${syntheticToken}`,
            host: `127.0.0.1:${mcpPort}`,
          },
          payload,
          MCP_TIMEOUT_MS,
        );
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
        }
        mcpLatencies.push(mcpRes.latencyMs);
        if (adminPort !== null) hbLatencies.push(hbRes.latencyMs);

        const curPid = readRunningStationPid(dataDir) ?? stationPid;
        if (curPid > 0) {
          const curRss = rssMiBOf(curPid);
          if (curRss > rssPeak) rssPeak = curRss;
        }

        const elapsed = performance.now() - tickStart;
        if (elapsed < PROBE_INTERVAL_MS) {
          await new Promise((r) => setTimeout(r, PROBE_INTERVAL_MS - elapsed));
        }
      }
    } finally {
      await dirsyncPromise.catch(() => {});
    }

    const dirsyncWalkMs = await dirsyncPromise;
    process.stderr.write(`[scale-gate] ${engine}: probe window done (${probesTotal} probes, ${mcpTimeouts} timeouts, dirsync ${dirsyncWalkMs.toFixed(0)}ms, s3=${JSON.stringify(s3.stats)})\n`);
    mcpLatencies.sort((a, b) => a - b);
    hbLatencies.sort((a, b) => a - b);

    const mcpP50 = Number(percentile(mcpLatencies, 50).toFixed(2));
    const mcpP99 = Number(percentile(mcpLatencies, 99).toFixed(2));
    const maxTick = Number(Math.max(mcpLatencies.at(-1) ?? 0, hbLatencies.at(-1) ?? 0).toFixed(2));
    const hbMax = Number((hbLatencies.at(-1) ?? 0).toFixed(2));
    const rssDelta = Number(Math.max(0, rssPeak - rssBaseline).toFixed(2));
    const budgetPass = mcpTimeouts === 0 && mcpP99 < BUDGET_MCP_P99_MS && maxTick < BUDGET_MAX_TICK_MS;

    return {
      engine,
      chunks: SCALE_CHUNKS,
      dirsync_files: SCALE_DIRSYNC_FILES,
      probes_total: probesTotal,
      mcp_ok: mcpOk,
      mcp_timeouts: mcpTimeouts,
      mcp_p50_ms: mcpP50,
      mcp_p99_ms: mcpP99,
      max_tick_ms: maxTick,
      heartbeat_max_ms: hbMax,
      rss_baseline_mib: Number(rssBaseline.toFixed(2)),
      rss_peak_mib: Number(rssPeak.toFixed(2)),
      rss_delta_mib: rssDelta,
      s3_puts_observed: s3.stats.puts,
      dirsync_walk_ms: Number(dirsyncWalkMs.toFixed(2)),
      budget_pass: budgetPass,
    };
  } finally {
    await stopChild(lc);
    s3.server.closeAllConnections?.();
    s3.server.close();
  }
}

test(
  "G4 scale latency budget: 20k transcriptManifest chunks + 5k dirsync files (Node baseline vs Pion)",
  { skip: process.platform === "win32" ? "Unix-only scale harness" : false, timeout: 120_000 },
  async () => {
    const pionBin = resolvePionBinary();
    const launcherBin = resolveNativeTool("STILLFAIL_LAUNCHER", "launcher", "stillfail-station");
    const readerBin = resolveNativeTool("STILLFAIL_MB_READER", "reader", "stillfail-reader");
    const runnerBin = resolveNativeTool("STILLFAIL_RUNNER", "runner", "stillfail-runner");

    const workDir = freshDir("work");
    const appDir = join(workDir, "app");
    installReleaseDir(appDir, pionBin, readerBin, runnerBin);
    const dirsyncTree = generateDirsyncTree(workDir, SCALE_DIRSYNC_FILES);

    const only = process.env.STILLFAIL_SCALE_ENGINE;
    const nodeMetrics = only === "pion" ? null : await runEngineScaleBaseline("node", appDir, launcherBin, dirsyncTree);
    const pionMetrics = only === "node" ? null : await runEngineScaleBaseline("pion", appDir, launcherBin, dirsyncTree);

    console.log("SCALE_GATE_BASELINE=" + JSON.stringify({ node: nodeMetrics, pion: pionMetrics }, null, 2));

    // Node baseline must always stay responsive (0 timeouts, max tick < 500ms).
    if (nodeMetrics) {
      assert.ok(nodeMetrics.probes_total >= 10, `expected >= 10 node probes, got ${nodeMetrics.probes_total}`);
      assert.equal(nodeMetrics.mcp_timeouts, 0, `node mcp_timeouts=${nodeMetrics.mcp_timeouts}`);
      assert.ok(
        nodeMetrics.max_tick_ms < BUDGET_MAX_TICK_MS,
        `node max_tick_ms=${nodeMetrics.max_tick_ms} exceeded ${BUDGET_MAX_TICK_MS}ms`,
      );
    }

    // Pion measurements are always collected; hard-enforced when STILLFAIL_SCALE_ENFORCE=1 (post W2-C'/W3-A).
    if (pionMetrics) {
      assert.ok(pionMetrics.probes_total >= 1, `expected >= 1 pion probe, got ${pionMetrics.probes_total}`);
      if (ENFORCE_PION_BUDGET) {
        assert.equal(pionMetrics.mcp_timeouts, 0, `pion mcp_timeouts=${pionMetrics.mcp_timeouts}`);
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
