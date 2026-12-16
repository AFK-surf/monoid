// The root's tests (package.json's `test`, as `node --test "test/**/*.test.ts"` takes them), the long files first.
// Node's --test CLI sorts its files, so the longest began last: in check-linux, beside every other step of
// scripts/check.sh on four vCPUs, station-pion-bundle.test.ts began about 155 s in and the step was cut at the job's
// 5 minutes (a .github change's run of every step, 2026-12-16). Run first, the long files share the start with the
// short ones and none is left alone at the end. A file named here and gone is skipped; any file not named runs after
// them, in Node's order. Seconds: each file's own, four cores (Linux x64, 2026-12-16); one grown long is added.
import { globSync } from "node:fs";
import { run } from "node:test";
import { spec } from "node:test/reporters";

const LONG = [
  "test/native-missing-plan.test.ts", // 34
  "test/gen-carried.test.ts", // 34
  "test/g3-gate-plan.test.ts", // 22
  "test/release-deltas.test.ts", // 21
  "test/station-pion-bundle.test.ts", // 10
  "test/pion-station-main-suites.test.ts", // 9
  "test/admin-runtime.test.ts", // 8
  "test/delta.test.ts", // 7
  "test/stillfail-admin-wrapper.test.ts", // 5
  "test/native-publish-store.test.ts", // 5
  "test/native-release-fallback.test.ts", // 5
  "test/gen-pion-i18n.test.ts", // 5
  "test/release-mac-handoff.test.ts", // 5
];

const pattern = process.argv[2] ?? "test/**/*.test.ts";
const all = globSync(pattern).map((f) => f.replaceAll("\\", "/")).sort();
const rank = (f) => (LONG.includes(f) ? LONG.indexOf(f) : LONG.length);
const files = all.sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));
if (files.length === 0) {
  console.error(`run-files: no file matches ${pattern}`);
  process.exit(1);
}
// (concurrency: true is --test's own count, a core fewer than there are; the timeout --test-timeout's)
const stream = run({ files, concurrency: true, timeout: 60_000 });
stream.on("test:fail", () => { process.exitCode = 1; });
stream.on("error", (error) => { console.error(error); process.exitCode = 1; });
stream.compose(spec).pipe(process.stdout);
