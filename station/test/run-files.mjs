// Node's --test CLI sorts positional files; run() keeps the slice's longest-first order.
import { run } from "node:test";
import { spec } from "node:test/reporters";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

// Worker mode: run one isolated file or a batch of pure small files in-process (`isolation: "none"`),
// streaming spec output and writing per-file durations to the timing file for the parent's `[timing]` report.
if (process.argv[2] === "--batch") {
  const timingFile = process.argv[3];
  const files = process.argv.slice(4);
  const fileMs = new Map();
  const record = (event) => {
    const entry = files.length === 1 ? files[0] : (event.entryFile ?? event.file);
    if (event.nesting !== 0 || typeof entry !== "string") return;
    const ms = event.details?.duration_ms;
    if (typeof ms !== "number" || !Number.isFinite(ms)) return;
    const rel = (entry.startsWith("/") ? relative(process.cwd(), entry) : entry).replaceAll("\\", "/");
    fileMs.set(rel, (fileMs.get(rel) ?? 0) + ms);
  };
  const stream = run({ files, isolation: "none", concurrency: false, timeout: 600000 });
  stream.on("test:pass", record);
  stream.on("test:fail", (event) => { record(event); process.exitCode = 1; });
  stream.on("error", (error) => { console.error(error); process.exitCode = 1; });
  const out = stream.compose(spec);
  out.on("end", () => {
    if (timingFile) {
      try { writeFileSync(timingFile, JSON.stringify([...fileMs])); } catch {}
    }
  });
  out.pipe(process.stdout);
} else {
  function makeTestTmp() {
    if (process.env.STILLFAIL_TEST_TMP_BASE) return mkdtempSync(join(process.env.STILLFAIL_TEST_TMP_BASE, "sft-"));
    if (process.platform === "win32") return mkdtempSync(join(tmpdir(), "sft-"));
    // On Linux, prefer /dev/shm (tmpfs) when >= 1.5 GiB is free and executable to avoid ext4 fsync stalls in SQLite/git tests.
    if (process.platform === "linux") {
      try {
        const st = statfsSync("/dev/shm");
        if (Number(st.bavail) * Number(st.bsize) >= 1.5 * 1024 ** 3) {
          const dir = mkdtempSync("/dev/shm/sft-");
          const probe = join(dir, "exec-probe");
          try {
            writeFileSync(probe, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
            const r = spawnSync(probe, [], { stdio: "ignore" });
            rmSync(probe, { force: true });
            if (!r.error && r.status === 0) return dir;
          } catch {}
          rmSync(dir, { recursive: true, force: true });
        }
      } catch {}
    }
    return mkdtempSync("/tmp/sft-");
  }

  for (const key of ["SSL_CERT_FILE", "SSL_CERT_DIR", "CODEX_CA_CERTIFICATE"]) delete process.env[key];
  if (!process.env.STILLFAIL_TEST_TMP) {
    const own = makeTestTmp();
    process.env.STILLFAIL_TEST_TMP = own;
    process.env.TMPDIR = process.env.TMP = process.env.TEMP = own;
    process.on("exit", () => rmSync(own, { recursive: true, force: true, maxRetries: 3 }));
  }

  // Node's compile cache for the run, beside the scratch (tmpfs) and gone with it: each file's process strips and compiles
  // only what no process before it did (the store, the hub, setup-env: most of a short file's start), where each began
  // from the source before. A module changed during the run is compiled again (Node keys it by its text).
  if (!process.env.NODE_COMPILE_CACHE) {
    const cache = makeTestTmp();
    process.env.NODE_COMPILE_CACHE = cache;
    process.on("exit", () => rmSync(cache, { recursive: true, force: true, maxRetries: 3 }));
  }

  const listed = new Map();
  let coreWeighted = new Set();
  try {
    const table = readFileSync("../scripts/station-slice.sh", "utf8");
    for (const m of table.matchAll(/(test\/[\w.-]+):(\d+)/g)) listed.set(m[1], Number(m[2]));
    coreWeighted = new Set((table.match(/^core_weighted="([^"]*)"/m)?.[1] ?? "").split(/\s+/).filter(Boolean));
  } catch {}

  // Conservative static safety filter for pooling pure small test files into shared worker processes.
  // Any file that imports node:test lifecycle hooks, mutates process/env/global/console state, spawns
  // processes/workers/Jobs, mocks modules/timers/clocks, uses memoryMesh/proxy globals, or delegates
  // test registration to a shared helper stays in its own isolated OS process.
  const UNSAFE_FOR_POOL = [
    /import\s+(?:[\w$]+\s*,\s*)?\{[^}]*\b(before|after|beforeEach|afterEach)\b[^}]*\}\s*from\s*["']node:test["']|import\s+\*\s+as\s+[\w$]+\s+from\s*["']node:test["']/,
    /process\.env\b[^;\n]*=|delete\s+process\.env|Object\.assign\(\s*process\.env/,
    /process\.(chdir|exit|on|once|umask|stdout|stderr|stdin|kill|argv|cwd|setMaxListeners)\b/,
    /node:child_process|spawnSync|execFileSync|execSync|\bspawn\(|\bexecFile\(/,
    /node:worker_threads|LOCK_FORK_WORKERS/,
    /left-running|STILLFAIL_TEST_FILE|store-template|setup-env|invalidatePionBinaryCache/,
    /\b(setStationLang|learn\s*\(|learnCatalog\s*\(|hearLines|setLog|globalThis\b)|console\.\w+\s*=|mock\.method\(\s*console\b|ops\/config\.ts/, // ConfigFile calls setStationLang() globally
    /mock\.module|mock\.timers|mock\.method\(\s*(?:wall|Date)\b|Module\.registerHooks|Date\.now\s*=|wall\.\w+\s*=/,
    /memoryMesh|globalAgent|setDefaultResultOrder|HTTP_PROXY|HTTPS_PROXY|NO_PROXY/,
    /from\s+["']\.\/(_[\w-]+|move-world|accounts-fakes|lock-fork-pool|rules-fork-runner|dirsync-pair)\.ts["']/,
    /\bnew\s+Jobs\b/,
  ];
  // Global state mutations inside local test/ helper files (e.g. fixture files calling catalog learn())
  // still leak across files sharing a --batch worker, even when the .test.ts entry file itself looks pure.
  // Subset of global-state mutators only (not full UNSAFE_FOR_POOL, which would reject read-only process.env checks in helpers).
  const UNSAFE_HELPER_STATE = [
    /\b(setStationLang|learn\s*\(|learnCatalog\s*\(|hearLines|setLog|globalThis\b)|console\.\w+\s*=|mock\.method\(|ops\/config\.ts/,
    /mock\.module|mock\.timers|Module\.registerHooks|Date\.now\s*=|wall\.\w+\s*=/,
  ];
  const LOCAL_IMPORT = /(?:\bfrom|\bimport)\s*\(?\s*["'](\.[^"']+)["']/g;
  const REGISTERS_OWN_TESTS = /\b(test|it|describe)\s*\(/;
  const USES_FORK_POOL = /from\s+["']\.\/(?:lock-fork-pool|rules-fork-runner)\.ts["']/;
  const helperCache = new Map();

  function inspectHelper(absPath) {
    const cached = helperCache.get(absPath);
    if (cached) return cached;
    let src;
    try { src = readFileSync(absPath, "utf8"); } catch {
      const empty = { unsafe: false, deps: [] };
      helperCache.set(absPath, empty);
      return empty;
    }
    const unsafe = UNSAFE_HELPER_STATE.some((re) => re.test(src));
    const deps = [];
    for (const m of src.matchAll(LOCAL_IMPORT)) {
      const dep = resolve(dirname(absPath), m[1]);
      const depRel = relative(process.cwd(), dep).replaceAll("\\", "/");
      if (depRel.startsWith("test/")) deps.push(dep);
    }
    const info = { unsafe, deps };
    helperCache.set(absPath, info);
    return info;
  }

  function importsUnsafeHelper(entryFile, entrySrc) {
    const seen = new Set([resolve(entryFile)]);
    const queue = [];
    for (const m of entrySrc.matchAll(LOCAL_IMPORT)) {
      const dep = resolve(dirname(entryFile), m[1]);
      const depRel = relative(process.cwd(), dep).replaceAll("\\", "/");
      if (depRel.startsWith("test/") && !seen.has(dep)) {
        seen.add(dep);
        queue.push(dep);
      }
    }
    while (queue.length > 0) {
      const cur = queue.shift();
      const info = inspectHelper(cur);
      if (info.unsafe) return true;
      for (const dep of info.deps) {
        if (!seen.has(dep)) {
          seen.add(dep);
          queue.push(dep);
        }
      }
    }
    return false;
  }

  function usesForkPool(file) {
    const rel = file.replaceAll("\\", "/");
    if (coreWeighted.has(rel)) return true;
    try { return USES_FORK_POOL.test(readFileSync(file, "utf8")); } catch { return false; }
  }

  function isPoolSafe(file) {
    const rel = file.replaceAll("\\", "/");
    if (coreWeighted.has(rel) || (listed.get(rel) ?? 0) >= 12) return false;
    let src;
    try { src = readFileSync(file, "utf8"); } catch { return false; }
    if (!REGISTERS_OWN_TESTS.test(src)) return false;
    for (const re of UNSAFE_FOR_POOL) if (re.test(src)) return false;
    if (importsUnsafeHelper(file, src)) return false;
    return true;
  }

  function printTiming(fileMs) {
    if (process.env.GITHUB_ACTIONS !== "true" && process.env.STILLFAIL_TEST_TIMING !== "1") return;
    const rows = [...fileMs].map(([f, ms]) => [f, ms / 1000]).sort((a, b) => b[1] - a[1]);
    const slice = process.env.STATION_SLICE || process.env.STILLFAIL_STATION_SHARD || "all";
    const sum = Math.round(rows.reduce((a, [, s]) => a + s, 0));
    const long = rows.filter(([, s]) => s >= 5);
    process.stdout.write(`[timing] station ${slice}: ${rows.length} files, sum=${sum}s, >=5s (${long.length}):\n`);
    for (let i = 0; i < long.length; i += 8) {
      process.stdout.write(`[timing]   ${long.slice(i, i + 8).map(([f, s]) => `${f}:${Math.round(s)}`).join(" ")}\n`);
    }
    // Off both ways: a listed file that took more than twice or less than half its weight, whatever it took; an unlisted
    // one (dealt at 1) that took 5 s or more. The model files dealt at core-seconds are left out (their wall is not that).
    const stale = rows.filter(([f, s]) => {
      if (coreWeighted.has(f)) return false;
      const w = listed.get(f);
      return w === undefined ? s >= 5 : s > 2 * w || s < w / 2;
    });
    if (stale.length) {
      process.stdout.write(`[timing] station-slice.sh off by more than 2x (took / dealt at): ${stale.map(([f, s]) => `${f}:${Math.round(s)}/${listed.get(f) ?? 1}`).join(" ")}\n`);
    }
  }

  const concurrency = process.env.STILLFAIL_NODE_TEST_JOBS
    ? Number(process.env.STILLFAIL_NODE_TEST_JOBS)
    : true;
  const files = process.argv.slice(2);
  const isolated = [];
  const poolable = [];
  if (process.env.STILLFAIL_TEST_ISOLATE === "1" || files.length <= 4) {
    isolated.push(...files);
  } else {
    for (const f of files) {
      if (isPoolSafe(f)) poolable.push(f);
      else isolated.push(f);
    }
  }

  if (poolable.length < 4) {
    const stream = run({ files, concurrency, timeout: 600000, execArgv: ["--import", "./test/setup-env.mjs"] });
    const fileMs = new Map();
    const record = (event) => {
      // A helper can register tests for several files. Node reports the call site in file and the file we ran in entryFile.
      const entry = event.entryFile ?? event.file;
      if (event.nesting !== 0 || typeof entry !== "string") return;
      const ms = event.details?.duration_ms;
      if (typeof ms !== "number" || !Number.isFinite(ms)) return;
      const rel = relative(process.cwd(), entry).replaceAll("\\", "/");
      fileMs.set(rel, (fileMs.get(rel) ?? 0) + ms);
    };
    stream.on("test:pass", record);
    stream.on("test:fail", (event) => { record(event); process.exitCode = 1; });
    stream.on("error", (error) => { console.error(error); process.exitCode = 1; });
    const out = stream.compose(spec);
    out.on("end", () => printTiming(fileMs));
    out.pipe(process.stdout);
  } else {
    const jobs = Math.max(1, concurrency === true ? Math.max(1, availableParallelism() - 1) : concurrency);
    const batchSize = Math.min(24, Math.max(4, Math.ceil(poolable.length / jobs)));
    const numBatches = Math.ceil(poolable.length / batchSize);
    const batches = Array.from({ length: numBatches }, () => []);
    for (let i = 0; i < poolable.length; i++) batches[i % numBatches].push(poolable[i]);
    const rawCallerWorkers = Number(process.env.LOCK_FORK_WORKERS);
    const hasCallerWorkers = process.env.LOCK_FORK_WORKERS !== undefined && process.env.LOCK_FORK_WORKERS !== "" && Number.isFinite(rawCallerWorkers) && rawCallerWorkers >= 1;
    const poolWorkers = hasCallerWorkers ? Math.floor(rawCallerWorkers) : Math.max(1, Math.min(jobs, 2));
    const poolCost = Math.min(jobs, poolWorkers);
    const heavyIso = isolated.filter((f) => coreWeighted.has(f.replaceAll("\\", "/")) || (listed.get(f.replaceAll("\\", "/")) ?? 0) >= 5);
    const lightIso = isolated.filter((f) => !coreWeighted.has(f.replaceAll("\\", "/")) && (listed.get(f.replaceAll("\\", "/")) ?? 0) < 5);
    const toItem = (f) => {
      const multi = usesForkPool(f);
      return { files: [f], cost: multi ? poolCost : 1, poolWorkers: multi && !hasCallerWorkers ? poolWorkers : null };
    };
    // Schedule multi-worker lock-fork-pool files first with slot weight matching LOCK_FORK_WORKERS
    // so e.g. 4-core runners pack 2 + 1 + 1 = 4 active threads instead of oversubscribing 7-10 threads.
    const heavyMulti = heavyIso.filter(usesForkPool);
    const heavySingle = heavyIso.filter((f) => !usesForkPool(f));
    const queue = [
      ...heavyMulti.map(toItem),
      ...heavySingle.map(toItem),
      ...batches.map((files) => ({ files, cost: 1, poolWorkers: null })),
      ...lightIso.map(toItem),
    ];

    const fileMs = new Map();
    const active = new Set();
    let running = 0;
    let seq = 0;
    let stopping = false;

    for (const sig of ["SIGINT", "SIGTERM", "SIGUSR2"]) {
      process.on(sig, () => {
        if (sig !== "SIGUSR2") {
          stopping = true;
          process.exitCode = 1;
        }
        for (const child of active) {
          try { child.kill(sig); } catch {}
        }
      });
    }

    const launch = () => {
      while (!stopping && queue.length > 0) {
        const idx = queue.findIndex((item) => running + item.cost <= jobs);
        if (idx === -1) break;
        const [item] = queue.splice(idx, 1);
        const timingFile = join(process.env.STILLFAIL_TEST_TMP, `timing-${++seq}.json`);
        running += item.cost;
        const childEnv = item.poolWorkers === null
          ? { ...process.env, STILLFAIL_TEST_BATCH: "1" }
          : { ...process.env, STILLFAIL_TEST_BATCH: "1", LOCK_FORK_WORKERS: String(item.poolWorkers) };
        const child = spawn(
          process.execPath,
          ["--import", "./test/setup-env.mjs", "./test/run-files.mjs", "--batch", timingFile, ...item.files],
          { stdio: ["ignore", "inherit", "inherit"], env: childEnv },
        );
        active.add(child);
        let settled = false;
        const finish = (failed) => {
          if (settled) return;
          settled = true;
          active.delete(child);
          running -= item.cost;
          if (failed) process.exitCode = 1;
          try {
            const entries = JSON.parse(readFileSync(timingFile, "utf8"));
            for (const [f, ms] of entries) fileMs.set(f, (fileMs.get(f) ?? 0) + ms);
          } catch {}
          try { rmSync(timingFile, { force: true }); } catch {}
          if (!stopping && queue.length > 0) launch();
          else if (running === 0) printTiming(fileMs);
        };
        child.on("error", (err) => {
          console.error(err);
          finish(true);
        });
        child.on("close", (code, signal) => finish(code !== 0 || signal !== null));
      }
    };
    launch();
  }
}
