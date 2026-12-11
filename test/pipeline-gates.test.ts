// The gates of main's release tail as GitHub evaluates them, read from the workflows themselves: pipeline.yml's
// `planned-out` (every part the plan said changed went out, or main's run fails: the step timing ran before it moved
// out) and pipeline-after.yml (timing, and release-prune behind a `released` read outside the production environment).
// Each case is a run's job results and its event, and what must follow. No credentials, no network.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";

const pipeline = readFileSync(new URL("../.github/workflows/pipeline.yml", import.meta.url), "utf8");
const after = readFileSync(new URL("../.github/workflows/pipeline-after.yml", import.meta.url), "utf8");

// --- a GitHub Actions expression evaluator, for what these `if:`s use -----------------------------------------------
// A job's `if:` sees the workflow's cancellation (cancelled()) and its needs' results (success(): every need succeeded;
// failure(): one failed); without a status function GitHub adds `success() &&`. Steps are not modelled: the jobs here
// have one step and no `if:` on it.
type Ctx = { lookup: (path: string) => unknown; cancelled: boolean; needs: string[] };
type Tok = { t: "id" | "str" | "num" | "op" | "(" | ")" | "," ; v: string };

function tokens(src: string): Tok[] {
  const out: Tok[] = [];
  const re = /\s*(?:(\$\{\{|\}\})|('(?:[^']|'')*')|(&&|\|\||==|!=|!|\(|\)|,)|([A-Za-z_][\w.-]*)|(\d+))/y;
  let m: RegExpExecArray | null;
  src = src.trim();
  let at = 0;
  while (at < src.length && (m = re.exec(src))) {
    at = re.lastIndex;
    if (m[1]) continue;
    if (m[2]) out.push({ t: "str", v: m[2].slice(1, -1).replace(/''/g, "'") });
    else if (m[3]) out.push({ t: m[3] === "(" ? "(" : m[3] === ")" ? ")" : m[3] === "," ? "," : "op", v: m[3] });
    else if (m[4]) out.push({ t: "id", v: m[4] });
    else if (m[5]) out.push({ t: "num", v: m[5] });
  }
  if (src.slice(at).trim()) throw new Error(`cannot read expression at: ${src.slice(at)}`);
  return out;
}

// GitHub compares strings ignoring case; null and missing read as ''.
const norm = (v: unknown) => (typeof v === "string" ? v.toLowerCase() : v ?? "");
const truthy = (v: unknown) => !(v === false || v === null || v === undefined || v === "" || v === 0);

function evaluate(src: string, ctx: Ctx): { value: unknown; status: boolean } {
  const ts = tokens(src);
  let i = 0;
  let status = false; // whether a status function (always, cancelled, failure, success) was named
  const peek = () => ts[i];
  const next = () => ts[i++];
  const expect = (t: Tok["t"]) => {
    const k = next();
    if (!k || k.t !== t) throw new Error(`expected ${t} in ${src}`);
  };
  const call = (name: string, args: unknown[]): unknown => {
    switch (name) {
      case "always": status = true; return true;
      case "cancelled": status = true; return ctx.cancelled;
      case "failure": status = true; return ctx.needs.some((r) => r === "failure");
      case "success": status = true; return !ctx.cancelled && ctx.needs.every((r) => r === "success");
      case "fromJSON": return JSON.parse(String(args[0]));
      case "contains": {
        const [hay, needle] = args;
        if (Array.isArray(hay)) return hay.some((x) => norm(x) === norm(needle));
        return String(norm(hay)).includes(String(norm(needle)));
      }
      default: throw new Error(`function ${name} not modelled`);
    }
  };
  const primary = (): unknown => {
    const k = next();
    if (!k) throw new Error(`unexpected end of ${src}`);
    if (k.t === "op" && k.v === "!") return !truthy(primary());
    if (k.t === "(") { const v = or(); expect(")"); return v; }
    if (k.t === "str") return k.v;
    if (k.t === "num") return Number(k.v);
    if (k.t === "id") {
      if (k.v === "true") return true;
      if (k.v === "false") return false;
      if (peek()?.t === "(") {
        next();
        const args: unknown[] = [];
        while (peek()?.t !== ")") { args.push(or()); if (peek()?.t === ",") next(); }
        expect(")");
        return call(k.v, args);
      }
      return ctx.lookup(k.v);
    }
    throw new Error(`unexpected ${k.v} in ${src}`);
  };
  const cmp = (): unknown => {
    let l = primary();
    while (peek()?.t === "op" && (peek()!.v === "==" || peek()!.v === "!=")) {
      const op = next()!.v; const r = primary();
      l = op === "==" ? norm(l) === norm(r) : norm(l) !== norm(r);
    }
    return l;
  };
  const and = (): unknown => {
    let l = cmp();
    while (peek()?.t === "op" && peek()!.v === "&&") { next(); const r = cmp(); l = truthy(l) ? r : l; }
    return l;
  };
  function or(): unknown {
    let l = and();
    while (peek()?.t === "op" && peek()!.v === "||") { next(); const r = and(); l = truthy(l) ? l : r; }
    return l;
  }
  const value = or();
  if (i !== ts.length) throw new Error(`left over in ${src}`);
  return { value, status };
}

const implied = (ctx: Ctx) => !ctx.cancelled && ctx.needs.every((r) => r === "success");
/** Whether a job with this `if:` runs. */
function runs(cond: string | undefined, ctx: Ctx) {
  if (!cond) return implied(ctx);
  const { value, status } = evaluate(cond, ctx);
  return status ? truthy(value) : truthy(value) && implied(ctx);
}

// --- the `if:`s, read from the files ----------------------------------------------------------------------------------
const jobBlock = (text: string, name: string) => {
  const m = text.match(new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [\\w-]+:\\n|(?![\\s\\S]))`, "m"));
  assert.ok(m, `${name} job present`);
  return m[1]!;
};
// A job's `if:`: one line, or a folded `>-` block.
const jobIf = (block: string) => {
  const one = block.match(/^    if: (?!>-)(.+)$/m);
  if (one) return one[1]!;
  const folded = block.match(/^    if: >-\n((?: {6}.+\n)+)/m);
  assert.ok(folded, "job if present");
  return folded[1]!.split("\n").map((l) => l.trim()).join(" ");
};

// --- planned-out ---------------------------------------------------------------------------------------------------
const plannedBlock = jobBlock(pipeline, "planned-out");
const PLANNED_NEEDS = plannedBlock.match(/^    needs: \[([^\]]*)\]/m)![1]!.split(",").map((s) => s.trim());
const plannedScript = plannedBlock.match(/^      - run: \|\n((?: {10}.*\n?)+)/m)![1]!.replace(/^ {10}/gm, "");
assert.match(plannedBlock, /^    runs-on: \[self-hosted, quick\]$/m, "on Mini1's quick runner, as done");
assert.doesNotMatch(plannedBlock, /uses: /, "nothing to check out or set up");
assert.doesNotMatch(jobBlock(pipeline, "done"), /planned-out|scripts\/planned/, "done is left as it was");

type Run = { ref?: string; cancelled?: boolean; results?: Record<string, string>; outputs?: Record<string, string> };
function planned(run: Run) {
  const results: Record<string, string> = Object.fromEntries(PLANNED_NEEDS.map((n) => [n, "success"]));
  Object.assign(results, run.results);
  const outputs: Record<string, string> = { api: "false", static: "false", web_beta: "false", static_fast: "false", station: "false", android_beta: "false", mac_beta: "false", win_beta: "false", ...run.outputs };
  const lookup = (path: string) => {
    if (path === "github.ref") return run.ref ?? "refs/heads/main";
    const m = path.match(/^needs\.([\w-]+)\.(result|outputs\.([\w-]+))$/);
    assert.ok(m, `unmodelled ${path}`);
    assert.ok(PLANNED_NEEDS.includes(m[1]!), `planned-out reads needs.${m[1]}, which it must list`);
    return m[3] ? (m[1] === "plan" ? outputs[m[3]] ?? "" : "") : results[m[1]!];
  };
  const ctx: Ctx = { lookup, cancelled: !!run.cancelled, needs: PLANNED_NEEDS.map((n) => results[n]!) };
  if (!runs(jobIf(plannedBlock), ctx)) return "skipped";
  const script = plannedScript.replace(/\$\{\{ (.+?) \}\}/g, (_, e) => String(evaluate(e, ctx).value));
  try { execFileSync("sh", ["-c", script], { stdio: "pipe" }); return "success"; } catch { return "failure"; }
}

test("planned-out: a clean main run passes; any check's or the tag's state is not its to read", () => {
  assert.equal(planned({}), "success");
  assert.ok(!PLANNED_NEEDS.some((n) => n.startsWith("check-")), "it waits on no check");
});

test("planned-out: a planned part skipped fails main's run, whatever the checks did (the review's counterexample)", () => {
  assert.equal(planned({ outputs: { api: "true" }, results: { api: "skipped" } }), "failure");
  assert.equal(planned({ outputs: { static_fast: "true" }, results: { "static-fast": "skipped" } }), "failure");
  assert.equal(planned({ outputs: { web_beta: "true" }, results: { static: "skipped" } }), "failure");
  assert.equal(planned({ outputs: { win_beta: "true" }, results: { "desktop-win-arm64": "skipped" } }), "failure");
});

test("planned-out: a part the plan left alone, or one that failed (red already), is not a miss", () => {
  assert.equal(planned({ outputs: { api: "false" }, results: { api: "skipped" } }), "success");
  assert.equal(planned({ outputs: { station: "true" }, results: { station: "failure" } }), "success");
});

test("planned-out: an upstream build failed: it stands aside, as timing's step did", () => {
  assert.equal(planned({ outputs: { api: "true" }, results: { api: "skipped", "mbui-web": "failure" } }), "skipped");
  assert.equal(planned({ outputs: { api: "true" }, results: { api: "skipped", "natives-build": "cancelled" } }), "skipped");
});

test("planned-out: a branch or a failed plan never runs it; a cancelled run still does, as timing's always() did", () => {
  assert.equal(planned({ ref: "refs/heads/feature" }), "skipped");
  assert.equal(planned({ results: { plan: "failure" } }), "skipped");
  assert.equal(planned({ cancelled: true, outputs: { api: "true" }, results: { api: "skipped" } }), "failure");
});

// --- each part's put ----------------------------------------------------------------------------------------------
// Each part's release goes out as its own chain ends (put-station, put-android, put-mac, put-win, put-win-arm64), never
// waiting for another part; deployed/beta (done) moves only once every part the plan said to release is out. Puts wait
// on api/monoid-api and static-fast/monoid-static-fast (so every part partsOf maps to cloud is deployed on both clouds
// before changelog.json goes up), never on static/monoid-static (web-beta): no native client reads the web's Workers to
// update, and the changelog tells a web fix out only once web-beta.json (static/monoid-static) has its version.
const COMMON = ["plan", "api", "monoid-api", "static-fast", "monoid-static-fast"];
const PUTS: Record<string, { parts: string[]; chain: string[]; deltas: string[]; planned: string }> = {
  "put-station": { parts: ["station"], chain: ["station"], deltas: ["deltas-station"], planned: "station" },
  "put-android": { parts: ["android"], chain: ["android"], deltas: ["deltas-android"], planned: "android_beta" },
  "put-mac": { parts: ["desktop"], chain: ["desktop-build", "desktop"], deltas: ["deltas-desktop"], planned: "mac_beta" },
  "put-win": { parts: ["desktop-win"], chain: ["desktop-win"], deltas: ["deltas-desktop-win"], planned: "win_beta" },
  "put-win-arm64": { parts: ["desktop-win-arm64"], chain: ["desktop-win-arm64"], deltas: ["deltas-desktop-win-arm64"], planned: "win_beta" },
};
const PART_JOBS = Object.values(PUTS).flatMap((p) => [...p.chain, ...p.deltas]);
const needsOf = (block: string) => {
  const m = block.match(/^    needs: (.+)$/m);
  return m ? m[1]!.replace(/^\[|\]$/g, "").split(",").map((s) => s.trim()).filter(Boolean) : [];
};

function evalJob(name: string, results: Record<string, string>, opts: { cancelled?: boolean; ref?: string; outputs?: Record<string, string>; vars?: Record<string, string> } = {}) {
  const block = jobBlock(pipeline, name);
  const needs = needsOf(block);
  const all: Record<string, string> = Object.fromEntries(needs.map((n) => [n, "success"]));
  Object.assign(all, results);
  const lookup = (path: string) => {
    if (path === "github.ref") return opts.ref ?? "refs/heads/main";
    if (path.startsWith("vars.")) return opts.vars?.[path.slice(5)] ?? "";
    const m = path.match(/^needs\.([\w-]+)\.(result|outputs\.([\w-]+))$/);
    assert.ok(m, `unmodelled ${path}`);
    assert.ok(needs.includes(m[1]!), `${name} reads needs.${m[1]}, which it must list`);
    return m[3] ? (m[1] === "plan" ? opts.outputs?.[m[3]] ?? "false" : "") : all[m[1]!];
  };
  return runs(jobIf(block), { lookup, cancelled: !!opts.cancelled, needs: needs.map((n) => all[n]!) });
}

test("put-*: each waits for its own part's chain alone, never for another part's", () => {
  assert.doesNotMatch(pipeline, /^  put:\n/m, "no one put for every part");
  assert.deepEqual([...pipeline.matchAll(/^  (put-[\w-]+):\n/gm)].map((m) => m[1]).sort(), Object.keys(PUTS).sort());
  for (const [name, p] of Object.entries(PUTS)) {
    const needs = needsOf(jobBlock(pipeline, name));
    assert.deepEqual(needs.sort(), [...COMMON, ...p.chain, ...p.deltas].sort(), `${name}'s needs`);
    for (const other of PART_JOBS.filter((j) => !p.chain.includes(j) && !p.deltas.includes(j))) {
      assert.ok(!needs.includes(other), `${name} waits for ${other}, another part's`);
    }
  }
});

test("put-*: a part whose own chain succeeded is put though another part is still running, failed or was cut", () => {
  for (const [name, p] of Object.entries(PUTS)) {
    // the others' results are not in its needs at all: what they do (running, failed, cancelled) cannot reach it
    assert.equal(evalJob(name, {}), true, `${name}: its chain succeeded`);
    // its own deltas failing (continue-on-error) or skipped never hold its release back
    for (const d of p.deltas) assert.equal(evalJob(name, { [d]: "failure" }), true, `${name}: ${d} failed`);
    for (const d of p.deltas) assert.equal(evalJob(name, { [d]: "skipped" }), true, `${name}: ${d} skipped`);
    // an API or static-fast not planned is no reason to wait
    assert.equal(evalJob(name, { api: "skipped", "monoid-api": "skipped", "static-fast": "skipped", "monoid-static-fast": "skipped" }), true, `${name}: api and static-fast skipped`);
  }
});

function transitiveNeeds(name: string, seen = new Set<string>()): Set<string> {
  const block = jobBlock(pipeline, name);
  if (!/^    needs:/m.test(block)) return seen;
  for (const n of needsOf(block)) {
    if (seen.has(n)) continue;
    seen.add(n);
    transitiveNeeds(n, seen);
  }
  return seen;
}

test("preview+station: put-station transitively waits on the preview deploy on both clouds, without waiting on mbui-web or web-beta", () => {
  const out = execFileSync("bash", ["scripts/plan.sh"], {
    cwd: new URL("..", import.meta.url),
    input: "cloud/src/preview.ts\nstation/src/index.ts\n",
    encoding: "utf8",
    env: { ...process.env, GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: "push" },
  });
  const plan = Object.fromEntries(out.trim().split("\n").map((l) => { const i = l.indexOf("="); return [l.slice(0, i), l.slice(i + 1)]; }));
  assert.equal(plan.api, "false");
  assert.equal(plan.web_beta, "false");
  assert.equal(plan.static_fast, "true");
  assert.equal(plan.static_fast_parts, "preview");
  assert.equal(plan.station, "true");

  assert.equal(evalJob("static-fast", { api: "skipped", "natives-build-linux": "skipped" }, { outputs: plan }), true, "still.fail preview deploys");
  assert.equal(evalJob("monoid-static-fast", { "monoid-api": "skipped" }, { outputs: plan, vars: { MONOID_CI: "on" } }), true, "monoid preview deploys");
  assert.equal(evalJob("mbui-web", { "natives-build-linux": "skipped" }, { outputs: plan }), false, "mbui-web skipped for preview-only");
  assert.equal(evalJob("static", { "mbui-web": "skipped", api: "skipped", "natives-build-linux": "skipped" }, { outputs: plan }), false, "static skipped for preview-only");

  const putStationNeeds = transitiveNeeds("put-station");
  assert.ok(putStationNeeds.has("static-fast"), "put-station waits on still.fail preview deploy");
  assert.ok(putStationNeeds.has("monoid-static-fast"), "put-station waits on monoid preview deploy");
  assert.ok(!putStationNeeds.has("static") && !putStationNeeds.has("monoid-static"), "put-station does not wait on web-beta");
  assert.ok(!transitiveNeeds("static-fast").has("mbui-web"), "static-fast does not wait on mbui-web");
  assert.ok(!transitiveNeeds("monoid-static-fast").has("mbui-web"), "monoid-static-fast does not wait on mbui-web");
});

test("static and monoid-static: both deploy web-beta, upload the artifact first, then tell the clouds with id-token: write", () => {
  for (const [name, deployCmd, artifactName, toldCmd] of [
    ["static", "run: sh .github/deploy.sh web-beta", "cloud-web-pion-${{ github.sha }}", "run: sh scripts/release-told.sh https://app.still.fail"],
    ["monoid-static", "run: sh .github/deploy.sh web-beta", "monoid-cloud-web-pion-${{ github.sha }}", "run: sh scripts/release-told.sh https://app.monoid.build ${{ vars.CLOUD_MOVED == 'on' && 'https://app.still.fail' || '' }}"],
  ] as const) {
    const block = jobBlock(pipeline, name);
    assert.match(block, /^      id-token: write/m, `${name} has id-token: write`);
    const deploy = block.indexOf(deployCmd);
    const upload = block.indexOf(artifactName);
    const told = block.indexOf(toldCmd);
    assert.ok(deploy > 0 && upload > deploy && told > upload, `${name}: deploy -> upload artifact -> tell`);
  }
  for (const name of Object.keys(PUTS)) {
    const needs = needsOf(jobBlock(pipeline, name));
    assert.ok(!needs.includes("static") && !needs.includes("monoid-static"), `${name} does not wait for web-beta`);
  }
  const toldScript = readFileSync(new URL("../scripts/release-told.sh", import.meta.url), "utf8");
  const curls = [...toldScript.matchAll(/\bcurl\b[^\n]*/g)].map((m) => m[0]);
  assert.equal(curls.length, 2, "release-told.sh has two curl calls");
  for (const c of curls) assert.match(c, /--connect-timeout 5 --max-time 15/, `bounded curl: ${c}`);
});

test("changelog: a round with no put waits on both clouds' api/static-fast/static and tells the clouds after its last upload", () => {
  const block = jobBlock(pipeline, "changelog");
  assert.match(block, /^      id-token: write/m, "changelog may tell the clouds (release-told.sh's OIDC token)");
  const needs = needsOf(block);
  for (const j of ["api", "monoid-api", "static-fast", "monoid-static-fast", "static", "monoid-static"]) {
    assert.ok(needs.includes(j), `changelog waits on ${j}`);
  }
  const put = block.lastIndexOf("run: sh scripts/changelog-put.sh");
  const told = block.indexOf("run: sh scripts/release-told.sh https://app.still.fail");
  assert.ok(put > 0 && told > put, "changelog tells the clouds after its last upload");
});

test("put-*: its part failed, cut or not built, its API or static-fast not out, a branch or a cancelled run: not put", () => {
  for (const [name, p] of Object.entries(PUTS)) {
    for (const part of p.parts) for (const r of ["failure", "cancelled", "skipped"]) assert.equal(evalJob(name, { [part]: r }), false, `${name}: ${part} ${r}`);
    assert.equal(evalJob(name, { api: "failure" }), false, `${name}: api failed`);
    assert.equal(evalJob(name, { "static-fast": "failure" }), false, `${name}: static-fast failed`);
    assert.equal(evalJob(name, { "static-fast": "cancelled" }), false, `${name}: static-fast cut`);
    assert.ok(!needsOf(jobBlock(pipeline, name)).includes("static"), `${name} waits for static, which no native client reads`);
    assert.equal(evalJob(name, { plan: "failure" }), false, `${name}: plan failed`);
    assert.equal(evalJob(name, {}, { ref: "refs/heads/feature" }), false, `${name}: a branch`);
    assert.equal(evalJob(name, {}, { cancelled: true }), false, `${name}: run cancelled`);
  }
});

test("put-*: one definition, told its part; what it downloads is its part's alone, and it drops nothing", () => {
  const steps = [...pipeline.matchAll(/^  (put-[\w-]+):\n[\s\S]*?^    steps: (&put-steps|\*put-steps)$/gm)].map((m) => [m[1], m[2]]);
  assert.deepEqual(steps.map(([n]) => n).sort(), Object.keys(PUTS).sort(), "every put-* takes put-steps");
  assert.equal(steps.filter(([, s]) => s === "&put-steps").length, 1, "defined once");
  // the run artifacts the part jobs upload, and which put-* takes each
  const artifacts: Record<string, string> = {
    "deltas-station-darwin-linux-x64-SHA": "put-station", "deltas-station-linux-win-arm64-SHA": "put-station", "deltas-station-win32-x64-SHA": "put-station",
    "deltas-android-SHA": "put-android", "deltas-desktop-SHA": "put-mac", "deltas-desktop-win-SHA": "put-win", "deltas-desktop-win-arm64-SHA": "put-win-arm64",
    "release-desktop-win-SHA": "put-win", "release-desktop-win-arm64-SHA": "put-win-arm64",
  };
  for (const m of pipeline.matchAll(/upload-artifact@v4\n\s+with: \{ name: "((?:release|deltas)-[^"]+)"/g)) {
    const name = m[1]!.replace("${{ github.sha }}", "SHA");
    assert.ok(/\$\{\{ env\.PART \}\}/.test(name) || name in artifacts, `${name}: an uploaded release artifact this test does not know`);
  }
  const glob = (g: string) => new RegExp(`^${g.replace(/[.+^$()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
  for (const name of Object.keys(PUTS)) {
    const block = jobBlock(pipeline, name);
    const sha = (v: string) => v.replace("${{ github.sha }}", "SHA").replace(/^''$/, "");
    const deltas = sha(block.match(/^      DELTAS: (.+)$/m)![1]!), releases = sha(block.match(/^      RELEASES: (.+)$/m)![1]!);
    for (const [artifact, owner] of Object.entries(artifacts)) {
      const takes = glob(deltas).test(artifact) || (releases !== "" && glob(releases).test(artifact));
      assert.equal(takes, owner === name, `${name} ${takes ? "takes" : "misses"} ${artifact}`);
    }
    const hand = block.match(/^      HANDED: (.+)$/m)![1]!;
    for (const [other, p] of Object.entries(PUTS)) {
      if (other !== name) for (const j of p.chain) assert.ok(!hand.includes(`needs.${j}.`), `${name} unhands ${j}'s`);
    }
    // a `--failed` rerun after monoid-api failed reruns this put with the builds' old hand keys: nothing of theirs dropped
    assert.doesNotMatch(block, /release-put\.sh --drop|DROP:/, `${name} drops a handover`);
  }
  const putSteps = jobBlock(pipeline, "put-station");
  // its release artifact by exact name: one missing fails the put (a pattern matching none passed, its feed left as it was)
  assert.match(putSteps, /uses: actions\/download-artifact@v4\n\s+with: \{ name: "\$\{\{ env\.RELEASES \}\}", path:/);
  assert.match(putSteps, /- name: The station's deltas in its feed\n\s+if: env\.PART == 'station'\n/);
  // (without the list release-put.sh deletes the staged copies it took back, inline)
  assert.match(putSteps, /run: STILLFAIL_STAGED_LIST="\$RUNNER_TEMP\/staged-keys" sh scripts\/release-put\.sh "\$RUNNER_TEMP\/release"\n/);
});

// A rerun of the run's failed jobs, as GitHub does it: each job that failed or was cancelled, and every job that needs
// one of them, runs again; the rest keep their results and outputs (a build's hand key among them).
test("put-*: a `--failed` rerun after monoid-api failed finds every handover its put unhands", () => {
  const bucket = new Set<string>();
  const hands: Record<string, string> = { station: "hand-s", android: "hand-a", desktop: "hand-d", "desktop-build": "hand-b" };
  for (const k of Object.values(hands)) bucket.add(k);
  const attempt = (results: Record<string, string>) => {
    for (const [name, p] of Object.entries(PUTS)) {
      if (!evalJob(name, results)) continue;
      const block = jobBlock(pipeline, name);
      const unhand = [...block.match(/^      HANDED: (.+)$/m)![1]!.matchAll(/needs\.([\w-]+)\.outputs\.hand/g)].map((m) => hands[m[1]!]!);
      for (const k of unhand) assert.ok(bucket.has(k), `${name}: ${k} gone on this attempt (--unhand exits 1)`);
      if (/release-put\.sh --drop/.test(block)) for (const k of unhand) bucket.delete(k);
      void p;
    }
  };
  attempt({ "monoid-api": "failure" }); // the puts do not look at monoid-api's result: they go out
  attempt({}); // monoid-api rerun green; every put needs it, so each runs again with the builds' old keys
});

test("put-*: a feed never goes backward between rounds while no superseded main run is run again: every put-* is inside main's one serialized concurrency group", () => {
  assert.match(pipeline, /^concurrency:\n  group: pipeline-\$\{\{ github\.ref \}\}\n  cancel-in-progress: \$\{\{ github\.ref != 'refs\/heads\/main' \}\}\n/m,
    "main's runs wait for the one going on, never cancel it");
  for (const name of Object.keys(PUTS)) assert.doesNotMatch(jobBlock(pipeline, name), /^    concurrency:/m, `${name} takes no group of its own`);
  assert.doesNotMatch(after, /release-put\.sh|^  put/m, "no put after the run, outside its group");
  assert.match(pipeline, /provided no superseded main run is ever run again/, "the precondition is said where the puts are");
});

test("done: deployed/beta moves only once every part the plan said to release is out", () => {
  const none = { check_mac: "false", station_tests: "false", core_tests: "false", tui: "false", station: "false", android_beta: "false", mac_beta: "false", win_beta: "false" };
  const all = { ...none, station: "true", android_beta: "true", mac_beta: "true", win_beta: "true" };
  assert.equal(evalJob("done", {}, { outputs: all }), true, "everything out");
  for (const [name, p] of Object.entries(PUTS)) {
    for (const r of ["failure", "cancelled", "skipped"]) assert.equal(evalJob("done", { [name]: r }, { outputs: all }), false, `${p.planned} planned, ${name} ${r}`);
    // a part the plan left alone: neither it nor its put ran
    const others = Object.entries(PUTS).filter(([, q]) => q.planned === p.planned);
    const skipped = Object.fromEntries(others.flatMap(([n, q]) => [...q.chain, n]).map((j) => [j, "skipped"]));
    assert.equal(evalJob("done", skipped, { outputs: { ...all, [p.planned]: "false" } }), true, `${p.planned} not planned`);
  }
  // Windows means both: one architecture out, the other failed, holds the tag
  assert.equal(evalJob("done", { "desktop-win-arm64": "failure", "put-win-arm64": "skipped" }, { outputs: all }), false, "only x64 out");
  assert.equal(evalJob("done", { "desktop-win": "failure", "put-win": "skipped" }, { outputs: all }), false, "only ARM64 out");
  // the reviewer's case: Windows planned, its updater failed, both builds and the put skipped, planned-out skipped too
  assert.equal(evalJob("done", { "desktop-win": "skipped", "desktop-win-arm64": "skipped", "put-win": "skipped", "put-win-arm64": "skipped" }, { outputs: { ...none, win_beta: "true" } }), false,
    "a planned Windows release skipped behind its updater holds the tag");
});

test("station-update and changelog follow the puts: the station's own, and no put at all", () => {
  assert.deepEqual(needsOf(jobBlock(pipeline, "station-update")), ["station", "put-station"]);
  assert.equal(evalJob("station-update", { "put-station": "failure" }), false);
  const none = Object.fromEntries(Object.keys(PUTS).map((n) => [n, "skipped"]));
  assert.equal(evalJob("changelog", none), true, "nothing released: the changelog alone");
  for (const name of Object.keys(PUTS)) assert.equal(evalJob("changelog", { ...none, [name]: "success" }), false, `${name} put it`);
});

test("nothing on main's way to a release waits for the natives join job: its four builds are needed directly", () => {
  for (const name of ["station", "natives-store", "done", "planned-out"]) {
    const needs = needsOf(jobBlock(pipeline, name));
    assert.ok(!needs.includes("natives"), `${name} waits for natives`);
    for (const b of ["natives-build-linux", "natives-readers-linux", "natives-build", "natives-linux-readers"]) assert.ok(needs.includes(b), `${name} needs ${b}`);
  }
  for (const b of ["natives-build-linux", "natives-readers-linux", "natives-build", "natives-linux-readers"]) {
    assert.equal(evalJob("station", { [b]: "cancelled" }, { outputs: { station: "true" } }), false, `station without ${b}, cut`);
    assert.equal(evalJob("station", { [b]: "skipped" }, { outputs: { station: "true" } }), true, `station, ${b} not needed`);
  }
});

// --- pipeline-after ----------------------------------------------------------------------------------------------------
type Event = { branch?: string; repo?: string; event?: string; conclusion?: string; released?: "true" | "false" | "error" };

assert.match(after, /^on:\n  workflow_run:\n    workflows: \[pipeline\]\n    types: \[completed\]\n    branches: \[main\]\n/m,
  "the trigger itself is limited to main (branch filters match exactly; expressions ignore case)");

function pipelineAfter(e: Event) {
  const branch = e.branch ?? "main";
  // `branches: [main]` on the trigger: a run of any other branch, `Main` too, starts nothing.
  if (branch !== "main") return { started: false, timing: false, released: false, production: false };
  const payload: Record<string, string> = {
    "github.event.workflow_run.head_branch": branch,
    "github.event.workflow_run.head_repository.full_name": e.repo ?? "AFK-surf/monoid",
    "github.repository": "AFK-surf/monoid",
    "github.event.workflow_run.event": e.event ?? "push",
    "github.event.workflow_run.conclusion": e.conclusion ?? "success",
  };
  const lookup = (outs: Record<string, string>) => (path: string) => {
    if (path in payload) return payload[path];
    if (path === "needs.released.outputs.released") return outs.released ?? "";
    throw new Error(`unmodelled ${path}`);
  };
  // This workflow's own run is never cancelled by a later one (cancel-in-progress: false).
  const timing = runs(jobIf(jobBlock(after, "timing")), { cancelled: false, needs: [], lookup: lookup({}) });
  const released = runs(jobIf(jobBlock(after, "released")), { cancelled: false, needs: [], lookup: lookup({}) });
  const prune = jobBlock(after, "release-prune");
  assert.match(prune, /^    needs: released\n/m);
  assert.match(prune, /^    environment: production\n/m);
  assert.doesNotMatch(jobBlock(after, "released"), /environment:/, "the released read is outside production");
  // released's result as release-prune's needs see it: skipped when it did not run, failure when the read failed.
  const result = !released ? "skipped" : e.released === "error" ? "failure" : "success";
  const outs = result === "success" ? { released: e.released ?? "true" } : {};
  const production = runs(jobIf(prune), { cancelled: false, needs: [result], lookup: lookup(outs) });
  return { started: true, timing, released, production };
}

test("pipeline-after: main's run with a release prunes it and reports its timing", () => {
  assert.deepEqual(pipelineAfter({}), { started: true, timing: true, released: true, production: true });
  assert.deepEqual(pipelineAfter({ event: "workflow_dispatch" }), { started: true, timing: true, released: true, production: true });
});

test("pipeline-after: another job failed but put succeeded: still pruned", () => {
  assert.equal(pipelineAfter({ conclusion: "failure" }).production, true);
});

test("pipeline-after: nothing released: production is never entered", () => {
  assert.deepEqual(pipelineAfter({ released: "false" }), { started: true, timing: true, released: true, production: false });
});

test("pipeline-after: reading the jobs failed: red, never a green skip into or past production", () => {
  assert.equal(pipelineAfter({ released: "error" }).production, false);
  assert.match(jobBlock(after, "released"), /released=\$\(node scripts\/ci-time\.ts "\$RUN_ID" "\$RUN_ATTEMPT" --released\)\n\s+case "\$released" in true\|false\) ;; \*\) .*exit 1 ;; esac/,
    "the read's failure or a stray answer fails the job before any output is written");
});

test("pipeline-after: a cancelled run prunes nothing but is still timed", () => {
  assert.deepEqual(pipelineAfter({ conclusion: "cancelled" }), { started: true, timing: true, released: false, production: false });
});

test("pipeline-after: a branch, a main look-alike, a fork, a pull request: nothing in production", () => {
  for (const e of [{ branch: "feature" }, { branch: "Main" }, { branch: "MAIN" }] as Event[]) {
    assert.deepEqual(pipelineAfter(e), { started: false, timing: false, released: false, production: false }, JSON.stringify(e));
  }
  assert.deepEqual(pipelineAfter({ repo: "someone/monoid" }), { started: true, timing: false, released: false, production: false });
  assert.deepEqual(pipelineAfter({ event: "pull_request" }), { started: true, timing: false, released: false, production: false });
});

test("the evaluator reads GitHub's rules: case-blind ==, implied success() over needs, contains over fromJSON", () => {
  const ctx: Ctx = { lookup: (p) => ({ "a.b": "Main", "n.r": "skipped" } as Record<string, string>)[p], cancelled: false, needs: ["success"] };
  assert.equal(evaluate("a.b == 'main'", ctx).value, true);
  assert.equal(evaluate(`contains(fromJSON('["success","skipped"]'), n.r)`, ctx).value, true);
  assert.equal(runs("true", { ...ctx, needs: ["failure"] }), false);
  assert.equal(runs("true", { ...ctx, needs: ["skipped"] }), false);
  assert.equal(runs("always() && true", { ...ctx, needs: ["failure"] }), true);
  assert.equal(runs("true", { ...ctx, cancelled: true }), false);
  assert.equal(runs("always() && true", { ...ctx, cancelled: true }), true);
});
