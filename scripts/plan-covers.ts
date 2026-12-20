// Every file a deployed part is built from deploys it: for cloud's Workers (the api, the web's, the admin's, the
// preview host's with the annotate bundle it carries), the station and the scripts the betas are signed and given their
// deltas by, the files their bundles take in (esbuild's metafile, npm's packages aside: package.json and the lockfiles
// say those), each asked of scripts/plan.sh on its own; for the native parts and the TUI, what scripts/native.ts and
// their manifests say they are made of. A file the plan does not name for a part that is built from it is a change that part
// never gets (rules/js deployed nothing until 2026-11-05: #3935's and #3983's rules reached no station, cloud or app).
//   node scripts/plan-covers.ts
import { execFile, execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { availableParallelism } from "node:os";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inputsIn, inputsOf, tree } from "./native.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// (station's esbuild, as its build takes it; only what is used of it, typed: the scripts' typecheck has no esbuild)
const esbuild = createRequire(resolve(root, "station/package.json"))("esbuild") as {
  build(options: Record<string, unknown>): Promise<{ metafile?: { inputs: Record<string, unknown> } }>;
};

type Part = { name: string; entries: string[]; keys: string[]; alias?: Record<string, string>; conditions?: string[] };

// The station's bundles, as its build makes them (station/package.json `build`): none since the release is the MoonBit
// station (scripts/station-bundle.sh), whose build is the reader's (scripts/native.ts), not esbuild's.
const stationEntries = (JSON.parse(readFileSync(resolve(root, "station/package.json"), "utf8")).scripts.build as string)
  .split(" ").filter((w) => /^src\/.*\.ts$/.test(w)).map((w) => `station/${w}`);

const parts: Part[] = [
  // cloud's worker (cloud/wrangler.jsonc `main`)
  { name: "cloud's api", entries: ["cloud/src/index.ts"], keys: ["api"] },
  { name: "the station", entries: stationEntries, keys: ["station"] },
  // cloud's static Workers (cloud/wrangler.web-beta.jsonc, wrangler.admin.jsonc, wrangler.preview.jsonc `main`), each
  // checked by deploy.py --dry-run (pipeline.yml's bundle)
  { name: "the web's Worker", entries: ["cloud/src/web.ts"], keys: ["web-beta", "bundle"] },
  { name: "the admin's Worker", entries: ["cloud/src/admin-web.ts"], keys: ["admin", "bundle"] },
  { name: "the organization Worker", entries: ["cloud/src/org-web.ts"], keys: ["org", "bundle"] },
  { name: "the preview host", entries: ["cloud/src/preview.ts"], keys: ["preview", "bundle"] },
  // (bundled by cloud/build-static.ts into the preview host's annotate.js)
  { name: "the preview's annotate bundle", entries: ["web/src/annotate/frame.ts"], keys: ["preview", "bundle"] },
  // What signs the Mac's and Windows' packages (scripts/release.sh, pion/app/scripts/beta.sh) and the station's, and
  // what makes their deltas (Android's too)
  { name: "the release signer", entries: ["scripts/release-sign.ts"], keys: ["mac_beta", "win_beta", "station"] },
  { name: "the release deltas", entries: ["scripts/release-deltas.ts"], keys: ["android_beta", "mac_beta", "win_beta", "station"] },
  // (the beta apps carry the Pion core, pion/client-core, which plan.sh names whole: no TypeScript bundle of theirs)
];

async function inputs(p: Part): Promise<string[]> {
  // (a part bundled from nothing takes in no file: esbuild is not asked)
  if (p.entries.length === 0) return [];
  const r = await esbuild.build({
    entryPoints: p.entries.map((e) => resolve(root, e)),
    bundle: true,
    write: false,
    metafile: true,
    outdir: "/nowhere",
    platform: "node",
    format: "esm",
    packages: "external",
    alias: p.alias,
    conditions: p.conditions,
    resolveExtensions: [".ts", ".js", ".mjs", ".json"],
    loader: { ".md": "text", ".txt": "text", ".sql": "text", ".html": "text", ".css": "text", ".svg": "text", ".wasm": "binary", ".node": "file" },
    logLevel: "silent",
  });
  return Object.keys(r.metafile!.inputs)
    .map((f) => relative(root, resolve(root, f.replace(/^[a-z-]+:/, ""))))
    .filter((f) => !f.startsWith("..") && !f.includes("node_modules/"));
}

const files = new Map<string, Part[]>();
const partInputs = await Promise.all(parts.map((p) => inputs(p)));
parts.forEach((p, i) => {
  for (const f of partInputs[i]!) files.set(f, [...(files.get(f) ?? []), p]);
});
// Every production input to the station host, runner and launcher must trigger station=true.
const stationParts: Part[] = ["station-pion", "runner", "launcher"].map((name) => ({ name, entries: [], keys: ["station"] }));
const listed = tree(root);
for (const part of stationParts) {
  const inputs = inputsIn(listed, inputsOf(part.name));
  if (!inputs) throw new Error(`plan-covers: could not list ${part.name} inputs from native.ts`);
  for (const [f] of inputs) files.set(f, [...(files.get(f) ?? []), part]);
}
// The browser's iroh (`iroh-wasm`, put in web/src/core/iroh-pkg by native.ts's `iroh-pkg` as the web is built), by what
// native.ts keys it on, native.ts itself among it (its recipe and toolchain are in the key).
const irohWasmPart: Part = { name: "the web's iroh", entries: [], keys: ["web-beta", "bundle"] };
const irohWasmFiles = inputsIn(listed, [...inputsOf("iroh-wasm"), "scripts/native.ts"]);
if (!irohWasmFiles) throw new Error("plan-covers: could not list iroh-wasm inputs from native.ts");
for (const [f] of irohWasmFiles) {
  if (/\/(tests?|docs)\/|\.md$|[._-]test\.[^/]+$/.test(f)) continue;
  files.set(f, [...(files.get(f) ?? []), irohWasmPart]);
}

// Start at monoid_app (whose `path` dependencies reach tui_host) and follow the local production package dependencies
// from their manifests: by `path`, and by `{ workspace = true }` through the enclosing workspace's
// `[workspace.dependencies]` (as test/native-missing-plan.test.ts walks pion-tui.yml's), whose manifest a change to then
// moves what the TUI is built from too.
const tuiPart: Part = { name: "Monoid TUI", entries: [], keys: ["tui"] };
const tuiPackages = new Set<string>();
const tuiWorkspaceManifests = new Set<string>();
// Each line without its comment: a `#` outside a string to the line's end.
const uncommented = (text: string) =>
  text.split("\n").map((line) => line.replace(/^((?:[^#"']|"[^"]*"|'[^']*')*)#.*$/, "$1")).join("\n");
const tomlSection = (text: string, name: string) =>
  text.split(new RegExp(`^\\[${name.replace(".", "\\.")}\\]\\s*$`, "m"))[1]?.split(/^\s*\[/m)[0] ?? "";
const manifestOf = (dir: string) => uncommented(readFileSync(resolve(root, dir, "pion.toml"), "utf8"));
const pathOf = (line: string) => /\bpath\s*=\s*(?:"([^"]+)"|'([^']+)')/.exec(line)?.slice(1).find(Boolean);
function workspaceOf(dir: string): string | undefined {
  for (let up = dirname(dir); up !== "." && up.startsWith("pion"); up = dirname(up)) {
    let text: string;
    try {
      text = manifestOf(up);
    } catch {
      continue;
    }
    if (/^\[workspace\]\s*$/m.test(text)) return up;
  }
  return undefined;
}
function visitTuiPackage(dir: string) {
  if (tuiPackages.has(dir)) return;
  tuiPackages.add(dir);
  for (const line of tomlSection(manifestOf(dir), "dependencies").split("\n")) {
    const path = pathOf(line);
    if (path) {
      visitTuiPackage(relative(root, resolve(root, dir, path)));
      continue;
    }
    const inherited = /^\s*([\w-]+)\s*=.*\bworkspace\s*=\s*true/.exec(line)?.[1];
    if (!inherited) continue;
    const ws = workspaceOf(dir);
    if (!ws) throw new Error(`plan-covers: ${dir}: ${inherited} inherits from a workspace, but none encloses it`);
    tuiWorkspaceManifests.add(`${ws}/pion.toml`);
    const entry = tomlSection(manifestOf(ws), "workspace.dependencies").split("\n")
      .find((l) => new RegExp(`^\\s*${inherited}\\s*=`).test(l));
    if (!entry) throw new Error(`plan-covers: ${ws}: no [workspace.dependencies] entry for ${inherited} (${dir})`);
    const wsPath = pathOf(entry);
    if (wsPath) visitTuiPackage(relative(root, resolve(root, ws, wsPath)));
  }
}
visitTuiPackage("pion/tui/packages/monoid_app");
if (!tuiPackages.has("pion/tui/packages/tui_host")) throw new Error("plan-covers: monoid_app no longer reaches tui_host: start the walk there too");
const tuiInputs = [
  ...tuiPackages, ...tuiWorkspaceManifests,
  "pion/tui/scripts/build-monoid-tui.sh", "pion/app/TOOLCHAIN", "pion/app/TOOLCHAIN_SEED",
  "pion/station/scripts/ensure-pionc.sh", "pion/client-core/packages/core_abi/native/core_api.h", "pion/client-core/packages/core_runtime/native/apple_collate.h", "pion/app/native/electron_sealed.h",
  ...inputsOf("shell-station"), ...inputsOf("shell-apple-station"),
  "scripts/native.ts", "scripts/tui-release.ts", "scripts/release-sign.ts", "scripts/release-put.sh",
  "shared/release-signed.ts", "shared/release-keys.ts",
];
const tuiFiles = inputsIn(listed, tuiInputs);
if (!tuiFiles) throw new Error("plan-covers: could not list Monoid TUI inputs");
for (const [f] of tuiFiles) {
  if (/\/(tests?|docs)\/|\.md$|[._-]test\.[^/]+$/.test(f)) continue;
  files.set(f, [...(files.get(f) ?? []), tuiPart]);
}

function runBash(body: string, input: string, env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const child = execFile("bash", ["-c", body], { cwd: root, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        if (stderr) process.stderr.write(stderr);
        reject(err);
      } else {
        resolvePromise(stdout);
      }
    });
    child.stdin!.end(input);
  });
}

// Each file on its own: what plan.sh decides when it is the only one changed.
const script = `PLAN_SOURCE=1; . scripts/plan.sh; range=
# Bash compiles each =~ on every call. Index each ERE once per chunk with
# the same grep -E that plan.sh uses for multi-path changes.
if (( BASH_VERSINFO[0] >= 4 )); then
  batch=$(cat)
  exec <<< "$batch"
  declare -A indexed=() hits=()
  separator=$'\\n'
  has() {
    if [[ -z $changed ]]; then [[ $changed =~ $1 ]]; return; fi
    if [[ ! \${indexed[$1]-} ]]; then
      indexed[$1]=1
      matches=$(grep -E -- "$1" <<< "$batch") || [[ $? == 1 ]] || exit 1
      while IFS= read -r path; do
        if [[ -n $path ]]; then hits["$1$separator$path"]=1; fi
      done <<< "$matches"
    fi
    [[ \${hits["$1$separator$changed"]-} ]]
  }
  has_but() { has "$1" && ! has "$2"; }
fi
while IFS= read -r changed; do decide; parts="\${static[*]-}"; echo "$changed api=$api station=$station tui=$tui android_beta=$android_beta mac_beta=$mac_beta win_beta=$win_beta bundle=$bundle static=\${parts// /,}"; done`;
// (as main's push plans it, whatever runs this: a pull request's plan holds back what only main deploys, the bundle)
const deploying = { ...process.env, GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main" };
const keys = [...files.keys()];
const workers = Math.min(4, Math.max(1, availableParallelism()));
const chunkSize = Math.ceil(keys.length / workers);
const chunks: string[][] = [];
for (let i = 0; i < keys.length; i += chunkSize) chunks.push(keys.slice(i, i + chunkSize));
// The agents' rules are built into none of them, and deploy nothing wherever they lie (plan.sh `decide`).
const rules = execFileSync("git", ["ls-files", "AGENTS.md", "CLAUDE.md", "*/AGENTS.md", "*/CLAUDE.md"], { cwd: root, encoding: "utf8" }).trim().split("\n");
const all = `PLAN_SOURCE=1; GITHUB_EVENT_NAME=workflow_dispatch; . scripts/plan.sh; range=
while IFS= read -r changed; do decide; echo "$changed parts=\${static[*]-} api=$api relay=$relay station=$station tui=$tui android_beta=$android_beta mac_beta=$mac_beta win_beta=$win_beta windows_natives=$windows_natives check_mac=$check_mac"; done`;
const [chunkOuts, rulesOut] = await Promise.all([
  Promise.all(chunks.map((chunk) => runBash(script, chunk.join("\n") + "\n", deploying))),
  runBash(all, rules.join("\n") + "\n", process.env),
]);
const out = chunkOuts.join("");

const missed: string[] = [];
for (const line of out.trim().split("\n")) {
  if (!line) continue;
  const [file, ...said] = line.split(" ");
  const deploys = new Set(said.filter((s) => s.endsWith("=true")).map((s) => s.slice(0, -5)));
  for (const s of said.find((w) => w.startsWith("static="))?.slice(7).split(",").filter(Boolean) ?? []) deploys.add(s);
  for (const p of files.get(file!) ?? []) {
    const lacking = p.keys.filter((k) => !deploys.has(k));
    if (lacking.length) missed.push(`${file}: ${p.name} is built from it, but a change to it alone deploys no ${lacking.join(", ")}`);
  }
}
for (const line of rulesOut.trim().split("\n")) {
  if (!line) continue;
  const [file, ...said] = line.split(" ");
  const does = said.filter((s) => s.endsWith("=true") || (s.startsWith("parts=") && s !== "parts="));
  if (files.has(file!)) missed.push(`${file}: a part is built from it, so it is no rule file alone: name it otherwise`);
  else if (does.length) missed.push(`${file}: the agents' rules deploy nothing, but a change to it alone does ${does.join(", ")}`);
}
console.log(`plan-covers: ${files.size} files ${[...parts.filter((p) => p.entries.length > 0), ...stationParts, irohWasmPart, tuiPart].map((p) => p.name).join(", ")} are built from`);
if (missed.length) {
  console.error(missed.join("\n") + "\n(say so in scripts/plan.sh)");
  process.exit(1);
}
