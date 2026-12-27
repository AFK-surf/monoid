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

const readFitKey = (dir: string): string => readFileSync(join(dir, FIT_KEY), "utf8");

function withSchemaTransform(dir: string, body: string): void {
  const schema = join(dir, "shared/shapes/schema.ts");
  renameSync(schema, join(dir, "shared/shapes/schema-checked-in.ts"));
  writeFileSync(schema, [
    'import * as kept from "./schema-checked-in.ts";',
    "const SHAPES: Record<string, any> = structuredClone(kept.SHAPES);",
    "const TOPIC_SHAPES: Record<string, any> = structuredClone(kept.TOPIC_SHAPES);",
    body,
    "export { SHAPES, TOPIC_SHAPES };",
    "",
  ].join("\n"));
}

test("OVERVIEW_FIT_KEY ignores doc, said, widest, client, tagged names, and shape insertion order", (t) => {
  const baseDir = copy(t);
  assert.equal(run(baseDir).status, 0);
  const baseKey = readFitKey(baseDir);

  const metaDir = copy(t);
  withSchemaTransform(metaDir, `
    SHAPES.Overview.doc = "Updated overview doc comment";
    SHAPES.Overview.client = !SHAPES.Overview.client;
    SHAPES.Overview.fields[0].doc = "Updated field doc";
    SHAPES.Overview.fields[0].said = !SHAPES.Overview.fields[0].said;
    SHAPES.Overview.fields[0].widest = 999;
    SHAPES.RuntimeKind.doc = "Updated runtime doc";
    SHAPES.RuntimeKind.client = !SHAPES.RuntimeKind.client;
    const reversed = Object.fromEntries(Object.entries(SHAPES).reverse());
    for (const k of Object.keys(SHAPES)) delete SHAPES[k];
    Object.assign(SHAPES, reversed);
  `);
  const rMeta = run(metaDir);
  assert.equal(rMeta.status, 0, rMeta.stderr);
  assert.equal(readFitKey(metaDir), baseKey, "non-semantic metadata and key order must not rotate OVERVIEW_FIT_KEY");

  // Also verify tagged.names is stripped when a tagged shape is reachable from Overview.
  const tagBaseDir = copy(t);
  const tagField = { name: "syntheticTaggedTest", ty: { opt: "SyntheticTaggedFit" }, default: false, skipNone: true };
  const tagShape = (names: Record<string, string>) => ({
    kind: "tagged",
    tag: "kind",
    content: "value",
    names,
    variants: { a: "String", b: "i64" },
  });
  withSchemaTransform(tagBaseDir, `
    SHAPES.SyntheticTaggedFit = ${JSON.stringify(tagShape({ a: "Alpha", b: "Beta" }))};
    SHAPES.Overview.fields.push(${JSON.stringify(tagField)});
  `);
  assert.equal(run(tagBaseDir).status, 0);
  const tagBaseKey = readFitKey(tagBaseDir);
  assert.notEqual(tagBaseKey, baseKey, "adding a reachable tagged field rotates OVERVIEW_FIT_KEY");

  const tagMetaDir = copy(t);
  withSchemaTransform(tagMetaDir, `
    SHAPES.SyntheticTaggedFit = ${JSON.stringify(tagShape({ a: "AlphaRenamed", b: "BetaRenamed" }))};
    SHAPES.SyntheticTaggedFit.doc = "Tagged doc changed";
    SHAPES.Overview.fields.push(${JSON.stringify(tagField)});
  `);
  assert.equal(run(tagMetaDir).status, 0);
  assert.equal(readFitKey(tagMetaDir), tagBaseKey, "tagged.names and doc must not rotate OVERVIEW_FIT_KEY");
});

test("OVERVIEW_FIT_KEY rotates on semantic Overview changes and ignores non-Overview topic shapes", (t) => {
  const baseDir = copy(t);
  assert.equal(run(baseDir).status, 0);
  const baseKey = readFitKey(baseDir);

  const semanticCases: Array<[string, string]> = [
    ["add struct field", 'SHAPES.Overview.fields.push({ name: "extraFitField", ty: "String", default: false, skipNone: false });'],
    ["change field type", 'SHAPES.Overview.fields[0].ty = "String";'],
    ["change field default", 'SHAPES.Overview.fields[0].default = !SHAPES.Overview.fields[0].default;'],
    ["change field skipNone", 'SHAPES.Overview.fields[0].skipNone = !SHAPES.Overview.fields[0].skipNone;'],
    ["add enum value", 'SHAPES.RuntimeKind.values.push("futureRuntime");'],
    ["remove enum value", 'SHAPES.RuntimeKind.values.pop();'],
  ];
  for (const [label, body] of semanticCases) {
    const dir = copy(t);
    withSchemaTransform(dir, body);
    const r = run(dir);
    assert.equal(r.status, 0, `${label}: ${r.stderr}`);
    assert.notEqual(readFitKey(dir), baseKey, `${label} must rotate OVERVIEW_FIT_KEY`);
  }

  // Non-Overview topic shape addition must leave OVERVIEW_FIT_KEY untouched.
  const topicDir = copy(t, ["UnrelatedTopicOnly"]);
  assert.equal(run(topicDir).status, 0);
  assert.equal(readFitKey(topicDir), baseKey, "non-Overview topic shape must not rotate OVERVIEW_FIT_KEY");
});
