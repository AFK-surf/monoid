// The gates of main's release tail as GitHub evaluates them, read from the workflows themselves: pipeline.yml's `done`
// (the tag deployed/beta under its own condition, then the check that every planned part went out) and
// pipeline-after.yml (timing, and release-prune behind a released read outside the production environment). Each case
// is a run's job results and the event, and what must follow: whether the tag moves, whether main goes red for a
// planned part not released, whether production is entered. No credentials, no network.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";

const pipeline = readFileSync(new URL("../.github/workflows/pipeline.yml", import.meta.url), "utf8");
const after = readFileSync(new URL("../.github/workflows/pipeline-after.yml", import.meta.url), "utf8");

// --- a GitHub Actions expression evaluator, for what these `if:`s use -----------------------------------------------
type Ctx = { lookup: (path: string) => unknown; cancelled: boolean; failed: boolean };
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
      case "failure": status = true; return ctx.failed;
      case "success": status = true; return !ctx.failed && !ctx.cancelled;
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

/** Whether a job or step with this `if:` runs: without a status function GitHub adds `success() &&`. */
function runs(cond: string | undefined, ctx: Ctx) {
  if (!cond) return !ctx.failed && !ctx.cancelled;
  const { value, status } = evaluate(cond, ctx);
  return status ? truthy(value) : truthy(value) && !ctx.failed && !ctx.cancelled;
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
const doneBlock = jobBlock(pipeline, "done");
const stepIfs = [...doneBlock.matchAll(/^      - if: (.+)$/gm)].map((m) => m[1]!);
const tagIf = stepIfs.find((s) => s.startsWith("${{ !cancelled()"));
const plannedIf = stepIfs.find((s) => s.startsWith("always() && "));
const plannedRun = doneBlock.match(/run: >-\n {10}sh scripts\/planned-out\.sh\n((?: {10}.+\n?)+)/)?.[1];
assert.ok(tagIf && plannedIf && plannedRun, "done's tag step, planned step and its arguments are found");
const tagUpdates = doneBlock.indexOf("update_tag_api deployed/beta");
assert.ok(tagUpdates > 0 && tagUpdates < doneBlock.indexOf("scripts/planned-out.sh"), "the tag moves first, then the check");

// --- done ----------------------------------------------------------------------------------------------------------
const DONE_NEEDS = doneBlock.match(/^    needs: \[([^\]]*)\]/m)![1]!.split(",").map((s) => s.trim());
type Run = { ref?: string; cancelled?: boolean; plan?: string; results?: Record<string, string>; outputs?: Record<string, string> };

function done(run: Run) {
  const results: Record<string, string> = Object.fromEntries(DONE_NEEDS.map((n) => [n, "success"]));
  Object.assign(results, { plan: run.plan ?? "success" }, run.results);
  const outputs: Record<string, string> = { api: "false", static: "false", station: "false", android_beta: "false", mac_beta: "false", win_beta: "false", check_mac: "false", station_tests: "false", core_tests: "false", tui: "false", relay: "false", ...run.outputs };
  const lookup = (path: string) => {
    if (path === "github.ref") return run.ref ?? "refs/heads/main";
    const m = path.match(/^needs\.([\w-]+)\.(result|outputs\.([\w-]+))$/);
    if (m) {
      assert.ok(DONE_NEEDS.includes(m[1]!) || m[1] === "plan", `done reads needs.${m[1]}, which it must list`);
      return m[3] ? (m[1] === "plan" ? outputs[m[3]] : "") : results[m[1]!];
    }
    if (path.startsWith("vars.")) return "";
    throw new Error(`unmodelled ${path}`);
  };
  const ctx: Ctx = { lookup, cancelled: !!run.cancelled, failed: false };
  if (!runs(jobIf(doneBlock), ctx)) return { job: false, tag: false, red: false };
  const tag = runs(tagIf, ctx);
  // A step after the tag's: the tag step succeeding keeps `failed` false.
  let red = false;
  if (runs(plannedIf, ctx)) {
    const args = [...plannedRun!.matchAll(/^ *(\S+) '\$\{\{ (.+?) \}\}' '\$\{\{ (.+?) \}\}'$/gm)]
      .flatMap((m) => [m[1]!, String(evaluate(m[2]!, ctx).value), String(evaluate(m[3]!, ctx).value)]);
    assert.equal(args.length, 21, "seven parts, three arguments each");
    try { execFileSync("sh", ["scripts/planned-out.sh", ...args], { stdio: "pipe" }); } catch { red = true; }
  }
  return { job: true, tag, red };
}

test("done: a clean main run moves the tag, nothing red", () => {
  assert.deepEqual(done({}), { job: true, tag: true, red: false });
});

test("done: a planned part skipped while the tag's own gate also fails is still red (the review's counterexample)", () => {
  // Planned API skipped, planned check-mac skipped, everything else success or rightly skipped: the old pipeline left the
  // tag and failed timing; done must do the same, not be skipped whole.
  const r = done({ outputs: { api: "true", check_mac: "true" }, results: { api: "skipped", "check-mac": "skipped" } });
  assert.deepEqual(r, { job: true, tag: false, red: true });
});

test("done: a planned part skipped with every check passing: the tag moves (as before), main red", () => {
  assert.deepEqual(done({ outputs: { static: "true" }, results: { static: "skipped" } }), { job: true, tag: true, red: true });
});

test("done: a failed check holds the tag, planned parts all out: not this check's red", () => {
  assert.deepEqual(done({ results: { "check-linux": "failure" } }), { job: true, tag: false, red: false });
});

test("done: an upstream build failed: the planned check stands aside (the run is red already), the tag holds", () => {
  assert.deepEqual(done({ outputs: { api: "true" }, results: { api: "skipped", "mbui-web": "failure" } }), { job: true, tag: true, red: false });
  assert.deepEqual(done({ outputs: { api: "true" }, results: { api: "skipped", natives: "failure" } }), { job: true, tag: false, red: false });
});

test("done: a cancelled run never moves the tag; a branch or a failed plan never runs it", () => {
  assert.equal(done({ cancelled: true }).tag, false);
  assert.deepEqual(done({ ref: "refs/heads/feature" }), { job: false, tag: false, red: false });
  assert.deepEqual(done({ plan: "failure" }), { job: false, tag: false, red: false });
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
  const base = { cancelled: false, failed: false };
  const lookup = (outs: Record<string, string>) => (path: string) => {
    if (path in payload) return payload[path];
    const m = path.match(/^needs\.released\.outputs\.released$/);
    if (m) return outs.released ?? "";
    throw new Error(`unmodelled ${path}`);
  };
  const timing = runs(jobIf(jobBlock(after, "timing")), { ...base, lookup: lookup({}) });
  const released = runs(jobIf(jobBlock(after, "released")), { ...base, lookup: lookup({}) });
  // release-prune needs released: skipped unless it ran and succeeded (a failed read is red, and skips the prune).
  const prune = jobBlock(after, "release-prune");
  assert.match(prune, /^    needs: released\n/m);
  assert.match(prune, /^    environment: production\n/m);
  assert.doesNotMatch(jobBlock(after, "released"), /environment:/, "the released read is outside production");
  const production = released && e.released !== "error" &&
    runs(jobIf(prune), { ...base, lookup: lookup({ released: e.released ?? "true" }) });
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

test("the evaluator reads GitHub's rules: case-blind ==, implied success(), contains over fromJSON", () => {
  const ctx: Ctx = { lookup: (p) => ({ "a.b": "Main", "n.r": "skipped" } as Record<string, string>)[p], cancelled: false, failed: false };
  assert.equal(evaluate("a.b == 'main'", ctx).value, true);
  assert.equal(evaluate(`contains(fromJSON('["success","skipped"]'), n.r)`, ctx).value, true);
  assert.equal(runs("true", { ...ctx, failed: true }), false);
  assert.equal(runs("always() && true", { ...ctx, failed: true }), true);
  assert.equal(runs("${{ !cancelled() && true }}", { ...ctx, cancelled: true }), false);
});
