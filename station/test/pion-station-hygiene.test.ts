// scripts/pion-station-hygiene.mjs: each of its four rules refuses a tree that breaks it, the repository passes, and
// --update-ratchet lowers the ratchet but never raises it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const script = join(repo, "scripts", "pion-station-hygiene.mjs");
const RATCHET = "pion/station-main/size-ratchet.json";
const SRC = "pion/station-main/packages/p/src";
// Each tree starts with 1,200 lines in lib.pion; a change that should pass empties it (ROOM) to stay within the total.
const ROOM = { [`${SRC}/lib.pion`]: "" };

function run(root: string | undefined, ...args: string[]) {
  const r = spawnSync(process.execPath, [script, ...(root ? ["--root", root] : []), ...args], { encoding: "utf8" });
  return { code: r.status, out: r.stdout + r.stderr };
}

// A tree with `files` (path -> lines, or text) and a ratchet taken of it before `after` changes it.
function tree(t: { after: (fn: () => void) => void }, files: Record<string, number | string>, after: Record<string, number | string | null> = {}) {
  const root = mkdtempSync(join(tmpdir(), "pion-hygiene-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (set: Record<string, number | string | null>) => {
    for (const [path, body] of Object.entries(set)) {
      const abs = join(root, path);
      if (body === null) {
        rmSync(abs);
        continue;
      }
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, typeof body === "number" ? "let x = 1\n".repeat(body) : body);
    }
  };
  put({ [`${SRC}/lib.pion`]: 1200, ...files });
  assert.equal(run(root, "--init").code, 0);
  put(after);
  return root;
}
const ratchetOf = (root: string) => JSON.parse(readFileSync(join(root, RATCHET), "utf8"));

test("the repository is within its ratchet", () => {
  const r = run(undefined);
  assert.equal(r.code, 0, r.out);
});

test("rule 1: a new file over 1,200 lines fails, and a listed one may shrink but not grow by a line", (t) => {
  assert.match(run(tree(t, {}, { [`${SRC}/big.pion`]: 1201 })).out, /size: .*big\.pion has 1201 lines, over 1200/);
  assert.equal(run(tree(t, {}, { ...ROOM, [`${SRC}/ok.pion`]: 1200 })).code, 0);
  assert.equal(run(tree(t, {}, { ...ROOM, [`${SRC}/big_test.pion`]: 5000 })).code, 0, "tests are not production");
  assert.match(run(tree(t, { "pion/station/packages/q/native/q.c": 1500 }, { "pion/station/packages/q/native/q.c": 1501 })).out, /grew to 1501 lines from its ratchet 1500 \(\+1\)/);
  const shrunk = run(tree(t, { [`${SRC}/old.pion`]: 1500 }, { [`${SRC}/old.pion`]: 1300 }));
  assert.equal(shrunk.code, 0);
  assert.match(shrunk.out, /old\.pion: 1500 -> 1300/);
});

test("rule 2: production lines in all of pion/station-main may not exceed the total", (t) => {
  const r = run(tree(t, { [`${SRC}/a.pion`]: 1000 }, { [`${SRC}/b.pion`]: 5 }));
  assert.equal(r.code, 1);
  assert.match(r.out, /totals: pion\/station-main production \.pion is 2205 lines, over its ratchet 2200 \(\+5\)/);
  assert.match(run(tree(t, {}, { "pion/station-main/packages/p/native/n.c": 1 })).out, /production \.c is 1 lines, over its ratchet 0/);
  assert.equal(run(tree(t, {}, { [`${SRC}/b_test.pion`]: 5, "pion/station/packages/x/src/x.pion": 5 })).code, 0, "tests and pion/station are not counted");
});

test("rule 3: no new production file named for a wave or a patch, `dispatch` is not one", (t) => {
  for (const name of ["whole_w17e4d.pion", "wave_a2.pion", "fix_patch.pion", "drivers_extra.pion", "Wave-b.c"]) {
    assert.match(run(tree(t, {}, { [`${SRC}/${name}`]: 1 })).out, /is named for a wave or a patch/, name);
  }
  assert.equal(run(tree(t, {}, { ...ROOM, [`${SRC}/dispatch.pion`]: 1, [`${SRC}/wave_a1_test.pion`]: 1 })).code, 0);
  const kept = tree(t, { [`${SRC}/old_extra.pion`]: 1 }, { ...ROOM, [`${SRC}/old_extra.pion`]: 2 });
  assert.deepEqual(ratchetOf(kept).wave_files, [`${SRC}/old_extra.pion`]);
  assert.equal(run(kept).code, 0, "a listed one stays");
});

test("rule 4: no production selftest, smoke_, ::in_memory or mem_*port fn beyond the file's count", (t) => {
  for (const fn of ["fn run_selftest()", "fn smoke_pool()", "fn Store::in_memory()", "fn mem_port()"]) {
    assert.match(run(tree(t, {}, { [`${SRC}/lib.pion`]: `${fn} -> Unit {}\n` })).out, /hooks: .*lib\.pion has 1 production/, fn);
  }
  const grown = tree(t, { [`${SRC}/lib.pion`]: "fn a_selftest() {}\n" }, { [`${SRC}/lib.pion`]: "fn a_selftest() {}\nfn b_selftest() {}\n" });
  assert.match(run(grown).out, /lib\.pion has 2 production .* ratchet 1/);
  assert.equal(run(tree(t, {}, { ...ROOM, [`${SRC}/lib_test.pion`]: "fn run_selftest() {}\n", [`${SRC}/c.pion`]: "// fn old_selftest()\n" })).code, 0);
});

test("--update-ratchet lowers every number and refuses to raise one", (t) => {
  const root = tree(t, { [`${SRC}/old.pion`]: 1500, [`${SRC}/x_extra.pion`]: 1 }, { [`${SRC}/old.pion`]: 1400, [`${SRC}/x_extra.pion`]: null });
  assert.equal(run(root, "--update-ratchet").code, 0);
  const lowered = ratchetOf(root);
  assert.equal(lowered.oversized[`${SRC}/old.pion`], 1400);
  assert.deepEqual(lowered.wave_files, []);
  assert.equal(lowered.totals["pion/station-main"].pion, 2600);
  writeFileSync(join(root, SRC, "old.pion"), "let x = 1\n".repeat(1401));
  const raised = run(root, "--update-ratchet");
  assert.equal(raised.code, 1);
  assert.match(raised.out, /the ratchet is not raised/);
  assert.deepEqual(ratchetOf(root), lowered);
  assert.equal(run(root, "--init").code, 1, "--init does not overwrite a ratchet");
});
