// pion/client-core/scripts/gen-pion-shapes.mjs on a copy of what it reads and writes: current as checked in; two changes
// that each add shapes merge, as git merges them, into what the merged schema writes; a shape taken out of the table
// fails `--check`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";

const root = resolve(import.meta.dirname, "..");
const SCRIPT = "pion/client-core/scripts/gen-pion-shapes.mjs";
const SHAPES = "pion/client-core/packages/present/src/shapes_gen.pion";
const FIT_KEY = "pion/client-core/packages/store/src/overview_fit_key_gen.pion";

// (a copy whose schema also declares `added`, each a topic's shape)
function copy(t: { after(fn: () => void): void }, added: string[] = []): string {
  const dir = mkdtempSync(join(tmpdir(), "gen-pion-shapes-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const rel of [SCRIPT, SHAPES, FIT_KEY, "shared/shapes"]) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    cpSync(join(root, rel), join(dir, rel), { recursive: true });
  }
  writeFileSync(join(dir, "package.json"), '{ "type": "module" }\n');
  if (added.length > 0) {
    const schema = join(dir, "shared/shapes/schema.ts");
    renameSync(schema, join(dir, "shared/shapes/schema-checked-in.ts"));
    const shape = { kind: "struct", default: false, fields: [{ name: "id", ty: "String", default: false, skipNone: false }] };
    writeFileSync(schema, [
      'import * as kept from "./schema-checked-in.ts";',
      `export const SHAPES = { ...kept.SHAPES, ...${JSON.stringify(Object.fromEntries(added.map((n) => [n, shape])))} };`,
      `export const TOPIC_SHAPES = { ...kept.TOPIC_SHAPES, ...${JSON.stringify(Object.fromEntries(added.map((n) => [`topic${n}`, n])))} };`,
      "",
    ].join("\n"));
  }
  return dir;
}
const run = (dir: string, ...args: string[]) =>
  spawnSync(process.execPath, [join(dir, SCRIPT), ...args], { encoding: "utf8", timeout: 30_000 });
function written(dir: string): string {
  const r = run(dir);
  assert.equal(r.status, 0, r.stderr);
  return readFileSync(join(dir, SHAPES), "utf8");
}

test("current as checked in, and not with a shape's line taken out", (t) => {
  const dir = copy(t);
  assert.equal(run(dir, "--check").status, 0);
  const f = join(dir, SHAPES);
  const lines = readFileSync(f, "utf8").split("\n");
  const at = lines.findIndex((l) => l.startsWith('  "HistoryRow '));
  assert.ok(at > 0, "HistoryRow's line");
  writeFileSync(f, lines.toSpliced(at, 1).join("\n"));
  const r = run(dir, "--check");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /shapes_gen\.pion is not current/);
});

test("two changes that each add shapes merge into what the merged schema writes", (t) => {
  const base = join(copy(t), SHAPES);
  // (two on one side: a count of the shapes, were one written again, conflicts, where one on each side writes one number)
  const ours = copy(t, ["AaaMerged", "AabMerged"]);
  const theirs = copy(t, ["ZzzMerged"]);
  const both = written(copy(t, ["AaaMerged", "AabMerged", "ZzzMerged"]));
  assert.ok(both.includes('  "AaaMerged S0 ') && both.includes('  "ZzzMerged S0 '), "the shapes are written");
  written(ours);
  written(theirs);
  const r = spawnSync("git", ["merge-file", "-p", join(ours, SHAPES), base, join(theirs, SHAPES)], { encoding: "utf8", timeout: 30_000 });
  assert.equal(r.status, 0, "git merges them with no conflict");
  assert.equal(r.stdout, both);
});
