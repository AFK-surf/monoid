// The root's tests (package.json's `test`, as `node --test "test/**/*.test.ts"` takes them), the long files first.
// Node's --test CLI sorts its files, so the longest began last: in check-linux, beside every other step of
// scripts/check.sh on four vCPUs, station-pion-bundle.test.ts began about 155 s in and the step was cut at the job's
// 5 minutes (a .github change's run of every step, 2026-12-16). Run first, the long files share the start with the
// short ones and none is left alone at the end. A file named here and gone is skipped; any file not named runs after
// them, in Node's order. Seconds: each file's own, four at a time, with the compile cache (Linux x64, 2026-12-22); one
// grown long is added.
import { spawnSync } from "node:child_process";
import { globSync, mkdtempSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "node:test";
import { spec } from "node:test/reporters";

const LONG = [
  "test/native-missing-plan.test.ts", // 32
  "test/station-pion-bundle.test.ts", // PRs and merge groups compare keys with the merge base. This took over 126 s on CI.
  "test/gen-carried.test.ts", // 20
  "test/release-deltas.test.ts", // 20
  "test/g3-gate-plan.test.ts", // 19
  "test/delta-fast.test.ts", // 10 (parallel variant builds, down from 13)
  "test/pion-station-main-suites.test.ts", // 9
  "test/deploy-enterprise-sh.test.ts", // 9
  "test/plan-paths.test.ts", // 8
  "test/delta.test.ts", // 7
  "test/delta-apk.test.ts", // 6
  "test/native-handoff-direct.test.ts", // 6
  "test/android-release-opt.test.ts", // 6
  "test/gen-pion-i18n.test.ts", // 5
  "test/pipeline-gates.test.ts", // 5
  "test/admin-bundle.test.ts", // 4
  "test/release-mac-handoff.test.ts", // 4
  "test/app-station.test.ts", // 4
  "test/release-station.test.ts", // 4
  "test/ui-stand-page.test.ts", // 3
  "test/check-parts.test.ts", // 3
  "test/deploy-beta.test.ts", // 3
  "test/native-release-fallback.test.ts", // 3
  "test/native-publish-store.test.ts", // 3
  "test/native-pion-closure.test.ts", // 2
  "test/front-generation.test.ts", // 2
];

const pattern = process.argv[2] ?? "test/**/*.test.ts";
const all = globSync(pattern).map((f) => f.replaceAll("\\", "/")).sort();
const rank = (f) => (LONG.includes(f) ? LONG.indexOf(f) : LONG.length);
const files = all.sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));
if (files.length === 0) {
  console.error(`run-files: no file matches ${pattern}`);
  process.exit(1);
}
// The files' scratch (os.tmpdir(): TMPDIR) on Linux's tmpfs where it has room and runs programs, as station's
// run-files does: their copies, git repositories and scripts written there spent the step's system time on ext4.
function testTmp() {
  if (process.platform === "linux") {
    try {
      const st = statfsSync("/dev/shm");
      if (Number(st.bavail) * Number(st.bsize) >= 1.5 * 1024 ** 3) {
        const dir = mkdtempSync("/dev/shm/sft-root-");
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
  return mkdtempSync(join(tmpdir(), "sft-root-"));
}
// Node's compile cache for the run, beside the scratch and gone with it: the files and the scripts they start
// (scripts/native.ts, a few hundred times) strip their TypeScript and compile it once, not in every process (native.ts
// started in 0.35 s of CPU, 0.12 s from the cache). A file changed between two starts is compiled again.
if (!process.env.NODE_COMPILE_CACHE) {
  const cache = testTmp();
  process.env.NODE_COMPILE_CACHE = cache;
  process.on("exit", () => rmSync(cache, { recursive: true, force: true, maxRetries: 3 }));
}
if (!process.env.STILLFAIL_TEST_TMP) {
  const own = testTmp();
  process.env.STILLFAIL_TEST_TMP = own;
  process.env.TMPDIR = process.env.TMP = process.env.TEMP = own;
  process.on("exit", () => rmSync(own, { recursive: true, force: true, maxRetries: 3 }));
}
// (STILLFAIL_NODE_TEST_JOBS: that many files at a time, as check-linux gives its four vCPUs; else --test's own count,
// a core fewer than there are. The timeout is --test-timeout's.)
const concurrency = process.env.STILLFAIL_NODE_TEST_JOBS ? Number(process.env.STILLFAIL_NODE_TEST_JOBS) : true;
const stream = run({ files, concurrency, timeout: 60_000 });
stream.on("test:fail", () => { process.exitCode = 1; });
stream.on("error", (error) => { console.error(error); process.exitCode = 1; });
stream.compose(spec).pipe(process.stdout);
