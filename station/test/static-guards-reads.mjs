// Preloaded by scripts/check.sh's "station: static guards" (a PR's check-base), which runs only where the change touches
// what those tests read: every repository file a test read is held to that selection, so one that starts to read
// elsewhere fails in the change that makes it (STILLFAIL_GUARD_READS: the paths; STILLFAIL_GUARD_READS_BUT: those left out).
import fs from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { basename, relative, resolve } from "node:path";
import { afterEach } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const [paths, but] = [process.env.STILLFAIL_GUARD_READS, process.env.STILLFAIL_GUARD_READS_BUT].map((re) => new RegExp(re));
const inside = new Set();
const outside = new Set();
// (a package's own _test.pion is not in CI's checkouts, nor in station_paths: a change to one alone runs no station test)
const saw = (file) => {
  const rel = relative(root, resolve(file)).replaceAll("\\", "/");
  if (!rel.startsWith("../")) inside.add(rel);
  if (!rel.startsWith("../") && !rel.endsWith("_test.pion") && (!paths.test(rel) || but.test(rel))) outside.add(rel);
};
const read = fs.readFileSync;
fs.readFileSync = (file, ...rest) => { if (typeof file === "string") saw(file); return read(file, ...rest); };
syncBuiltinESMExports();
registerHooks({ load: (url, context, next) => { if (url.startsWith("file:")) saw(fileURLToPath(url)); return next(url, context); } });
let passed = 0;
if (process.argv[1]?.endsWith(".test.ts")) afterEach((t) => { if (t.passed) passed++; });
process.on("exit", () => {
  // (check.sh says a passed step's [timing] lines alone)
  if (process.argv[1]?.endsWith(".test.ts")) console.log(`[timing] ${basename(process.argv[1])}: ${passed} passed, ${inside.size} files read`);
  if (outside.size === 0) return;
  console.error(`read, but not in static_guards in scripts/check.sh: ${[...outside].join(", ")}`);
  process.exitCode = 1;
});
