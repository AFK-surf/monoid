// Generates SFDELTA1 binary deltas for web WASM builds (`stillfail_web.wasm`, `core.wasm`) against recent bases in R2
// (`web-deltas/bases.json`, `web-deltas/bases/<name>-<hash16>.wasm.zst`) and publishes them to
// `web-deltas/<name>-<from16>-to-<to16>.delta` for `web/public/sw.js` to reconstruct and verify with SHA-256.
// Never fails or holds back a release: any error warns and exits 0.
//   node scripts/web-deltas.ts <mbui-dir> [--bases N] [--jobs N] [--deadline SECONDS] [--dry-run] [--local-store DIR]
// Needs CLOUDFLARE_API_TOKEN (and CLOUDFLARE_ACCOUNT_ID, else the token's first account) unless --local-store is set.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants as zlibConstants, zstdCompress, zstdDecompress } from "node:zlib";
import { ensureNativeDelta, makeTreeFromBufferAsync } from "./delta.ts";
import { apiWithRetry, encodeObjectKey, listKeys, parseWebDeltaBasesManifest, type ListPage, type Sleep } from "./release-prune.ts";

const brotliCompressAsync = promisify(brotliCompress);
const zstdCompressAsync = promisify(zstdCompress);
const zstdDecompressAsync = promisify(zstdDecompress);
const defaultJobs = () => Math.min(4, Math.max(1, availableParallelism()));

const BUCKET = "stillfail-releases";
const WEB_DELTAS_PREFIX = "web-deltas/";
const BASES_KEY = "web-deltas/bases.json";
const WEB_FEED_KEY = "web.json";
const KEPT_BELOW = 0.8;
const DEFAULT_BASES = 10;
const DEFAULT_DEADLINE_SECONDS = 180;

const TARGETS = [
  { file: "stillfail_web.wasm", baseName: "stillfail_web" },
  { file: "core.wasm", baseName: "core" },
] as const;

type BaseName = (typeof TARGETS)[number]["baseName"];
export type BasesManifest = Record<BaseName, string[]>;

export interface DeltaStore {
  has(key: string): Promise<boolean>;
  get(key: string): Promise<Buffer | null>;
  put(key: string, body: Buffer | Uint8Array | string, contentType: string): Promise<void>;
}

export interface WebDeltaOptions {
  mbuiDir: string;
  store: DeltaStore;
  bases?: number;
  jobs?: number;
  deadlineSeconds?: number;
  deadlineMs?: number;
  dryRun?: boolean;
  writeManifest?: boolean;
  extraBases?: Partial<Record<BaseName, string[]>>;
  nowMs?: () => number;
  log?: (line: string) => void;
  warn?: (line: string) => void;
}

export interface WebDeltaSummary {
  uploaded: string[];
  skippedExisting: string[];
  skippedTooLarge: string[];
  uploadedBases: string[];
  bases: BasesManifest;
  basesUpdated: boolean;
}

const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const why = (e: unknown) => (e instanceof Error ? e.message : String(e));

function defaultWarn(line: string): void {
  if (process.env.GITHUB_ACTIONS === "true") console.log(`::warning::web-deltas: ${line}`);
  else console.warn(`web-deltas: warning: ${line}`);
}

export function createLocalStore(rootDir: string): DeltaStore {
  const pathOf = (key: string) => join(rootDir, key);
  return {
    async has(key) {
      return existsSync(pathOf(key));
    },
    async get(key) {
      const p = pathOf(key);
      return existsSync(p) ? readFileSync(p) : null;
    },
    async put(key, body) {
      const p = pathOf(key);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, body);
    },
  };
}

/**
 * R2 REST API store using a single `prefix=web-deltas/` listing to track existing keys (Cloudflare's R2 REST object
 * endpoint does not support `HEAD` and would return 405).
 */
async function createR2Store(token: string, deadlineMs: number): Promise<DeltaStore> {
  const sleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const api = (path: string, init: RequestInit = {}) =>
    apiWithRetry(fetch, sleep, token, path, init, { deadlineMs });
  let account = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!account) {
    const res = await api("/accounts");
    if (!res.ok) throw new Error(`/accounts: HTTP ${res.status}`);
    const body = await res.json() as { result?: { id?: string }[] };
    account = body.result?.[0]?.id;
    if (!account) throw new Error("no Cloudflare account found for token");
  }
  const objects = `/accounts/${account}/r2/buckets/${BUCKET}/objects`;
  const { keys } = await listKeys(
    async (cursor): Promise<ListPage> => {
      const query = new URLSearchParams({ prefix: WEB_DELTAS_PREFIX, per_page: "1000" });
      if (cursor) query.set("cursor", cursor);
      const res = await api(`${objects}?${query}`);
      if (!res.ok) throw new Error(`LIST ${WEB_DELTAS_PREFIX}: HTTP ${res.status}`);
      return await res.json() as ListPage;
    },
    { deadlineMs },
  );
  const existing = new Set<string>(keys);
  return {
    async has(key) {
      return existing.has(key);
    },
    async get(key) {
      const res = await api(`${objects}/${encodeObjectKey(key)}`);
      if (res.status === 404) {
        await res.arrayBuffer().catch(() => {});
        return null;
      }
      if (!res.ok) {
        await res.arrayBuffer().catch(() => {});
        throw new Error(`GET ${key}: HTTP ${res.status}`);
      }
      return Buffer.from(await res.arrayBuffer());
    },
    async put(key, body, contentType) {
      const res = await api(`${objects}/${encodeObjectKey(key)}`, {
        method: "PUT",
        headers: { "Content-Type": contentType },
        body: typeof body === "string" ? body : new Uint8Array(body),
      });
      await res.arrayBuffer().catch(() => {});
      if (!res.ok) throw new Error(`PUT ${key}: HTTP ${res.status}`);
      existing.add(key);
    },
  };
}

function stableHashesFromWebFeed(raw: unknown): Partial<Record<BaseName, string>> {
  const out: Partial<Record<BaseName, string>> = {};
  if (!raw || typeof raw !== "object") return out;
  const obj = raw as Record<string, unknown>;
  const hashes = (obj.wasmHashes && typeof obj.wasmHashes === "object" ? obj.wasmHashes : obj) as Record<string, unknown>;
  for (const { file, baseName } of TARGETS) {
    const candidate = hashes[file] ?? hashes[baseName];
    if (typeof candidate === "string" && /^[0-9a-f]{16,}$/.test(candidate)) {
      out[baseName] = candidate.slice(0, 16);
    }
  }
  return out;
}

export function updateBaseList(prev: string[], current: string, maxBases: number, pinStable?: string): string[] {
  const deduped = [current, ...prev.filter((h) => h !== current)];
  const trimmed = deduped.slice(0, maxBases);
  if (pinStable && !trimmed.includes(pinStable) && maxBases > 1) {
    if (trimmed.length < maxBases) trimmed.push(pinStable);
    else trimmed[trimmed.length - 1] = pinStable;
  }
  return trimmed;
}

interface TargetPlan {
  file: string;
  baseName: BaseName;
  newPath: string;
  to16: string;
  fullBrSize: number;
  priorBases: string[];
}

export async function runWebDeltas(opts: WebDeltaOptions): Promise<WebDeltaSummary> {
  const maxBases = opts.bases ?? DEFAULT_BASES;
  const jobs = Math.max(1, Math.floor(opts.jobs ?? defaultJobs()));
  const deadlineSeconds = opts.deadlineSeconds ?? DEFAULT_DEADLINE_SECONDS;
  const dryRun = Boolean(opts.dryRun);
  const writeManifest = opts.writeManifest ?? true;
  const nowMs = opts.nowMs ?? Date.now;
  const log = opts.log ?? console.log;
  const warn = opts.warn ?? defaultWarn;
  const deadlineMs = opts.deadlineMs ?? (nowMs() + deadlineSeconds * 1000);

  // Pre-compile and cache delta-fast once before launching parallel workers.
  ensureNativeDelta();

  let bases: BasesManifest = { stillfail_web: [], core: [] };
  let basesReadFailed = false;
  try {
    const raw = await opts.store.get(BASES_KEY);
    if (raw !== null) {
      const parsed = parseWebDeltaBasesManifest(raw.toString("utf8"));
      if (parsed === null) {
        basesReadFailed = true;
        warn(`invalid ${BASES_KEY} structure; will not overwrite ${BASES_KEY}`);
      } else {
        bases = parsed;
      }
    }
  } catch (err) {
    basesReadFailed = true;
    warn(`could not read ${BASES_KEY} (${why(err)}); will not overwrite ${BASES_KEY}`);
  }

  let stablePinned: Partial<Record<BaseName, string>> = {};
  try {
    const rawFeed = await opts.store.get(WEB_FEED_KEY);
    if (rawFeed) stablePinned = stableHashesFromWebFeed(JSON.parse(rawFeed.toString("utf8")));
  } catch {
    // Optional pin hint; ignore when absent or unreadable.
  }

  const uploaded: string[] = [];
  const skippedExisting: string[] = [];
  const skippedTooLarge: string[] = [];
  const uploadedBases: string[] = [];
  let basesUpdated = false;
  const workDir = mkdtempSync(join(tmpdir(), "web-deltas-"));

  try {
    // Phase 1: hash current builds, upload current base snapshots first, and plan historical delta lists.
    const plans: TargetPlan[] = [];
    const nextBases: BasesManifest = {
      stillfail_web: [...bases.stillfail_web],
      core: [...bases.core],
    };

    const prepareTarget = async ({ file, baseName }: (typeof TARGETS)[number]) => {
      const newPath = join(opts.mbuiDir, file);
      if (!existsSync(newPath)) {
        warn(`missing ${newPath}, skipping ${baseName}`);
        return null;
      }
      const newBuf = readFileSync(newPath);
      const to16 = sha256(newBuf).slice(0, 16);
      const brPath = `${newPath}.br`;

      const extra = (opts.extraBases?.[baseName] ?? []).filter((h) => /^[0-9a-f]{16}$/.test(h) && h !== to16);
      const seenPrior = new Set<string>();
      const priorBases: string[] = [];
      for (const h of [...extra, ...bases[baseName]]) {
        if (h === to16 || seenPrior.has(h)) continue;
        seenPrior.add(h);
        priorBases.push(h);
        if (priorBases.length >= maxBases) break;
      }
      const pinned = stablePinned[baseName];
      if (pinned && pinned !== to16 && !priorBases.includes(pinned)) {
        if (priorBases.length < maxBases) priorBases.push(pinned);
        else if (priorBases.length > 0) priorBases[priorBases.length - 1] = pinned;
      }

      const computeFullBrSize = async (): Promise<number> => {
        if (existsSync(brPath)) return statSync(brPath).size;
        const compressed = await brotliCompressAsync(newBuf, {
          params: {
            [zlibConstants.BROTLI_PARAM_QUALITY]: 10,
            [zlibConstants.BROTLI_PARAM_SIZE_HINT]: newBuf.length,
          },
        });
        return compressed.length;
      };

      const currentBaseKey = `web-deltas/bases/${baseName}-${to16}.wasm.zst`;
      const uploadCurrentBase = async (): Promise<{ baseReady: boolean; uploadedKey: string | null }> => {
        try {
          if (await opts.store.has(currentBaseKey)) {
            return { baseReady: true, uploadedKey: null };
          }
          const packed = await zstdCompressAsync(newBuf);
          if (!dryRun) await opts.store.put(currentBaseKey, packed, "application/zstd");
          return { baseReady: true, uploadedKey: currentBaseKey };
        } catch (err) {
          warn(`failed to upload base ${currentBaseKey}: ${why(err)}`);
          return { baseReady: false, uploadedKey: null };
        }
      };

      const [fullBrSize, baseResult] = jobs > 1
        ? await Promise.all([computeFullBrSize(), uploadCurrentBase()])
        : [await computeFullBrSize(), await uploadCurrentBase()];

      return {
        plan: { file, baseName, newPath, to16, fullBrSize, priorBases } satisfies TargetPlan,
        pinned,
        baseReady: baseResult.baseReady,
        uploadedKey: baseResult.uploadedKey,
      };
    };

    const prepared = jobs > 1
      ? await Promise.all(TARGETS.map((t) => prepareTarget(t)))
      : [await prepareTarget(TARGETS[0]), await prepareTarget(TARGETS[1])];

    for (const item of prepared) {
      if (!item) continue;
      if (item.uploadedKey) uploadedBases.push(item.uploadedKey);
      if (item.baseReady) {
        nextBases[item.plan.baseName] = updateBaseList(bases[item.plan.baseName], item.plan.to16, maxBases, item.pinned);
      }
      plans.push(item.plan);
    }

    // Phase 2: persist updated bases.json before generating historical deltas (never overwrite on read/parse error).
    if (writeManifest && !basesReadFailed && !dryRun) {
      try {
        await opts.store.put(BASES_KEY, `${JSON.stringify(nextBases, null, 2)}\n`, "application/json");
        basesUpdated = true;
      } catch (err) {
        warn(`failed to update ${BASES_KEY}: ${why(err)}`);
      }
    }
    bases = nextBases;

    // Phase 3: interleave delta generation across stillfail_web and core (newest bases first) under shared deadlineMs.
    const tasks: { plan: TargetPlan; from16: string }[] = [];
    const maxLen = plans.reduce((m, p) => Math.max(m, p.priorBases.length), 0);
    for (let i = 0; i < maxLen; i++) {
      for (const plan of plans) {
        const from16 = plan.priorBases[i];
        if (from16) tasks.push({ plan, from16 });
      }
    }

    let nextIndex = 0;
    let deadlineWarned = false;
    const workerCount = Math.min(jobs, tasks.length);
    const runWorker = async () => {
      while (true) {
        if (deadlineWarned || nextIndex >= tasks.length) return;
        if (nowMs() >= deadlineMs) {
          if (!deadlineWarned) {
            deadlineWarned = true;
            warn(`deadline reached; skipping remaining historical deltas`);
          }
          return;
        }
        const { plan, from16 } = tasks[nextIndex++]!;
        const deltaKey = `web-deltas/${plan.baseName}-${from16}-to-${plan.to16}.delta`;
        try {
          if (await opts.store.has(deltaKey)) {
            skippedExisting.push(deltaKey);
            continue;
          }
          const baseKey = `web-deltas/bases/${plan.baseName}-${from16}.wasm.zst`;
          const packedBase = await opts.store.get(baseKey);
          if (!packedBase) {
            warn(`missing base ${baseKey}, skipping ${deltaKey}`);
            continue;
          }
          const oldBuf = await zstdDecompressAsync(packedBase);
          const outDelta = join(workDir, `${plan.baseName}-${from16}-to-${plan.to16}.delta`);
          await makeTreeFromBufferAsync([plan.file], [{ at: 0, len: oldBuf.length }], oldBuf, plan.newPath, outDelta);
          const deltaBuf = readFileSync(outDelta);
          rmSync(outDelta, { force: true });
          const ratio = plan.fullBrSize > 0 ? deltaBuf.length / plan.fullBrSize : 1;
          if (deltaBuf.length < plan.fullBrSize * KEPT_BELOW) {
            if (!dryRun) await opts.store.put(deltaKey, deltaBuf, "application/octet-stream");
            uploaded.push(deltaKey);
            const savedPct = ((1 - ratio) * 100).toFixed(1);
            log(`${dryRun ? "[dry-run] " : ""}${deltaKey}: ${(deltaBuf.length / 1024).toFixed(1)} KB vs ${(plan.fullBrSize / 1024).toFixed(1)} KB br (-${savedPct}%)`);
          } else {
            skippedTooLarge.push(deltaKey);
            log(`skipped ${deltaKey}: ${(deltaBuf.length / 1024).toFixed(1)} KB >= ${(KEPT_BELOW * 100).toFixed(0)}% of ${(plan.fullBrSize / 1024).toFixed(1)} KB br`);
          }
        } catch (err) {
          warn(`failed ${deltaKey}: ${why(err)}`);
        }
      }
    };
    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }

  return { uploaded, skippedExisting, skippedTooLarge, uploadedBases, bases, basesUpdated };
}

export function parseArgs(argv: string[]): {
  mbuiDir: string;
  bases: number;
  jobs: number;
  deadlineSeconds: number;
  dryRun: boolean;
  writeManifest: boolean;
  extraBases: Partial<Record<BaseName, string[]>>;
  localStore: string | null;
} {
  let mbuiDir = "";
  let bases = DEFAULT_BASES;
  let jobs = defaultJobs();
  let deadlineSeconds = DEFAULT_DEADLINE_SECONDS;
  let dryRun = false;
  let writeManifest = true;
  const extraBases: Partial<Record<BaseName, string[]>> = {};
  let localStore: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--no-manifest-write") {
      writeManifest = false;
    } else if (arg === "--extra-base" || arg.startsWith("--extra-base=")) {
      const raw = (arg === "--extra-base" ? argv[++i] : arg.slice("--extra-base=".length)) ?? "";
      const m = /^(stillfail_web|core):([0-9a-f]{16})$/.exec(raw);
      if (!m) throw new Error(`Invalid --extra-base value: ${raw || "(missing)"}`);
      const name = m[1] as BaseName;
      (extraBases[name] ??= []).push(m[2]!);
    } else if (arg === "--bases" || arg.startsWith("--bases=")) {
      const raw = arg === "--bases" ? argv[++i] : arg.slice("--bases=".length);
      bases = Number(raw);
      if (!Number.isInteger(bases) || bases < 1) throw new Error(`Invalid --bases value: ${raw ?? "(missing)"}`);
    } else if (arg === "--jobs" || arg.startsWith("--jobs=")) {
      const raw = arg === "--jobs" ? argv[++i] : arg.slice("--jobs=".length);
      jobs = Number(raw);
      if (!Number.isInteger(jobs) || jobs < 1) throw new Error(`Invalid --jobs value: ${raw ?? "(missing)"}`);
    } else if (arg === "--deadline" || arg.startsWith("--deadline=")) {
      const raw = arg === "--deadline" ? argv[++i] : arg.slice("--deadline=".length);
      deadlineSeconds = Number(raw);
      if (!Number.isFinite(deadlineSeconds) || deadlineSeconds <= 0) throw new Error(`Invalid --deadline value: ${raw ?? "(missing)"}`);
    } else if (arg === "--local-store" || arg.startsWith("--local-store=")) {
      localStore = (arg === "--local-store" ? argv[++i] : arg.slice("--local-store=".length)) ?? "";
      if (!localStore) throw new Error("Missing --local-store path");
    } else if (!arg.startsWith("-") && !mbuiDir) {
      mbuiDir = arg;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!mbuiDir) throw new Error("Usage: node scripts/web-deltas.ts <mbui-dir> [--bases N] [--jobs N] [--deadline SECONDS] [--dry-run] [--no-manifest-write] [--extra-base NAME:HASH16] [--local-store DIR]");
  return { mbuiDir, bases, jobs, deadlineSeconds, dryRun, writeManifest, extraBases, localStore };
}

if (import.meta.main) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const deadlineMs = Date.now() + args.deadlineSeconds * 1000;
    let store: DeltaStore;
    if (args.localStore) {
      store = createLocalStore(args.localStore);
    } else {
      const token = process.env.CLOUDFLARE_API_TOKEN;
      if (!token) throw new Error("CLOUDFLARE_API_TOKEN is not set");
      store = await createR2Store(token, deadlineMs);
    }
    await runWebDeltas({
      mbuiDir: args.mbuiDir,
      store,
      bases: args.bases,
      jobs: args.jobs,
      deadlineMs,
      dryRun: args.dryRun,
      writeManifest: args.writeManifest,
      extraBases: args.extraBases,
    });
  } catch (err) {
    defaultWarn(`non-fatal error: ${why(err)}`);
  }
}
