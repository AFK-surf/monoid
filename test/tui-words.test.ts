// The TUI's word table generator (pion/tui/scripts/gen-words.mjs): what it writes from client/i18n/catalog/<lang>/tui.json,
// what it refuses, how its sources and the catalog are held to each other, and that two changes adding keys merge in git.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { check, generate, keyErrors, literalsOf, LANGS, OUT, ROOT } from "../pion/tui/scripts/gen-words.mjs";

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

type Entry = string | { one?: string; other: string };

// A repo of made-up words: each key said by `en` as given, the other four languages as `<lang>:<en>`.
function repo(words: Record<string, Entry>, files: Record<string, string> = {}, edit?: (lang: string, dict: Record<string, Entry>) => void): string {
  const root = mkdtempSync(join(tmpdir(), "tui-words-"));
  roots.push(root);
  for (const lang of LANGS) {
    const dict: Record<string, Entry> = {};
    for (const [k, v] of Object.entries(words)) {
      dict[k] = lang === "en" ? v : typeof v === "string" ? `${lang}:${v}` : { ...(v.one === undefined ? {} : { one: `${lang}:${v.one}` }), other: `${lang}:${v.other}` };
    }
    edit?.(lang, dict);
    const path = join(root, "client/i18n/catalog", lang, "tui.json");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(dict, null, 2));
  }
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const SRC = "pion/tui/packages/app_core/src/said.pion";
const said = (...keys: string[]) => `fn said() -> Array[String] {\n  [${keys.map((k) => `"${k}"`).join(", ")}]\n}\n`;

test("the table in the repo is what its catalog generates, and the sources agree with the catalog", () => {
  assert.equal(readFileSync(join(ROOT, OUT), "utf8"), generate());
  assert.deepEqual(check(), []);
  assert.deepEqual(keyErrors(), []);
});

test("one match per language, one line per key in code point order, the English last, and no line that sums the others", () => {
  const root = repo({ "tui.ui.b.two": "Two", "tui.ui.a.one": "One", "tui.ui.B.upper": "Upper", "tui.ui.é": "Accent" });
  const text = generate(root);
  const heads = text.split("\n").filter((l) => /^ {4}\S.* => match key \{$/.test(l));
  assert.deepEqual(heads.map((l) => l.trim().split(" ")[0]), ['"zh"', '"zh-TW"', '"ja"', '"ko"', "_"]);
  const en = text.slice(text.lastIndexOf("    _ => match key {"));
  const keys = [...en.matchAll(/^ {6}"([^"]+)" => /gm)].map((m) => m[1]);
  assert.deepEqual(keys, ["tui.ui.B.upper", "tui.ui.a.one", "tui.ui.b.two", "tui.ui.é"]);
  assert.match(text, /"tui\.ui\.a\.one" => "ja:One"/);
  assert.equal(/count|total|\bn\b/i.test(text.split("\n").filter((l) => !l.startsWith("//")).join("\n")), false);
  assert.equal(generate(root), text, "the same catalog writes the same table");
});

test("a {one, other} entry is two lines: the key is other and key#one is one", () => {
  const root = repo({ "tui.ui.files": { one: "{n} file", other: "{n} files" }, "tui.ui.plain": "Plain" });
  const text = generate(root);
  assert.match(text, /"tui\.ui\.files" => "\{n\} files"\n {6}"tui\.ui\.files#one" => "\{n\} file"/);
  assert.match(text, /"tui\.ui\.files" => "ja:\{n\} files"\n {6}"tui\.ui\.files#one" => "ja:\{n\} file"/);
});

test("a string is written as Pion reads it: quotes, backslashes and controls escaped, CJK untouched", () => {
  const root = repo({ "tui.ui.odd": 'say "hi"\\ \n\ttab\u0001 完' });
  assert.match(generate(root), /"tui\.ui\.odd" => "say \\"hi\\"\\\\ \\n\\ttab\\u\{1\} 完"/);
});

test("the five catalogs must say the same keys, each under tui.ui., with the same {names}", () => {
  const words = { "tui.ui.x": "Hello {name}", "tui.ui.y": "Plain" };
  assert.throws(() => generate(repo(words, {}, (lang, d) => lang === "ko" && delete d["tui.ui.y"])), /ko\/tui\.json differs from zh \(missing: tui\.ui\.y/);
  assert.throws(() => generate(repo(words, {}, (lang, d) => lang === "ja" && (d["tui.ui.z"] = "extra"))), /ja\/tui\.json differs from zh \(.*extra: tui\.ui\.z/);
  assert.throws(() => generate(repo(words, {}, (lang, d) => lang === "zh-TW" && (d["tui.ui.x"] = "Hello {nom}"))), /zh-TW\/tui\.json: tui\.ui\.x fills \{nom\}, zh fills \{name\}/);
  assert.throws(() => generate(repo({ "tui.board": "Board" })), /not under tui\.ui\./);
  assert.throws(() => generate(repo({ "tui.ui.a#one": "x" })), /marks a plural's one/);
  assert.throws(() => generate(repo(words, {}, (lang, d) => lang === "en" && (d["tui.ui.y"] = 3 as never))), /neither words nor \{one, other\}/);
});

test("a plural's one and other are held to the same {names}, apart, and across languages", () => {
  const ok = { "tui.ui.files": { one: "{n} file of {where}", other: "{n} files of {where}" } };
  assert.doesNotThrow(() => generate(repo(ok)));
  const bad = { "tui.ui.files": { one: "{n} file", other: "{n} files" } };
  // one lacks {where} though other has it: the union of both would hide it
  assert.throws(() => generate(repo(bad, {}, (lang, d) => lang === "ja" && (d["tui.ui.files"] = { one: "{n} x", other: "{n} y {where}" }))), /ja\/tui\.json: tui\.ui\.files: one fills \{n\}, other fills \{n,where\}/);
  assert.throws(() => generate(repo(bad, {}, (lang, d) => lang === "ko" && (d["tui.ui.files"] = { one: "{n} x {where}", other: "{n} y {where}" }))), /ko\/tui\.json: tui\.ui\.files fills \{n,where\}, zh fills \{n\}/);
});

test("an empty word fails, naming the key and the language", () => {
  assert.throws(() => generate(repo({ "tui.ui.x": "Hi" }, {}, (lang, d) => lang === "ko" && (d["tui.ui.x"] = ""))), /ko\/tui\.json: tui\.ui\.x is an empty word/);
  assert.throws(() => generate(repo({ "tui.ui.x": "Hi" }, {}, (lang, d) => lang === "zh" && (d["tui.ui.x"] = { other: "" }))), /zh\/tui\.json: tui\.ui\.x is an empty word/);
});

test("a key in production source that the catalog lacks, and a key nothing says, both fail the check", () => {
  const missing = repo({ "tui.ui.a": "A" }, { [SRC]: said("tui.ui.a", "tui.ui.b") });
  assert.deepEqual(keyErrors(missing), [`${SRC}:2: "tui.ui.b" is no key of client/i18n/catalog/<lang>/tui.json`]);
  const dead = repo({ "tui.ui.a": "A", "tui.ui.dead": "Dead" }, { [SRC]: said("tui.ui.a") });
  assert.match(keyErrors(dead).join("\n"), /tui\.ui\.dead is said by no production source \(a dead word\)/);
  const clean = repo({ "tui.ui.a": "A" }, { [SRC]: said("tui.ui.a") });
  assert.deepEqual(keyErrors(clean), []);
  assert.match(check(clean).join("\n"), /words_gen\.pion is missing/, "the table must be there too");
});

test("a test may say only keys production source says; the generated table and command ids are not read", () => {
  const files = {
    [SRC]: said("tui.ui.a"),
    "pion/tui/packages/app_core/src/said_test.pion": said("tui.ui.a", "tui.ui.t"),
    "pion/tui/packages/tui_words/src/words_gen.pion": `"tui.ui.nowhere" => "x"\n`,
    "pion/tui/packages/workbench/src/commands.pion": `let ids = ["tui.board", "tui.focus", "tui.quit"]\n// "tui.ui.in.a.comment"\n`,
  };
  const root = repo({ "tui.ui.a": "A", "tui.ui.t": "T" }, files);
  const errors = keyErrors(root);
  assert.ok(errors.some((e) => e.includes('said_test.pion:2: "tui.ui.t" is said by no production source')), errors.join("\n"));
  assert.ok(errors.some((e) => e.includes("tui.ui.t is said by no production source (a dead word)")));
  assert.equal(errors.some((e) => /nowhere|tui\.board|comment/.test(e)), false, errors.join("\n"));
});

test("keys are read from literals only: not a comment, not a prefix, not a char literal's quote", () => {
  const source = [
    'let a = "tui.ui.one"',
    '// "tui.ui.two"',
    'let b = "tui.ui.three" // trailing "tui.ui.four"',
    'let c = "tui.ui."',
    "let d = '\"'",
    'let e = "say \\"tui.ui.five\\""',
    "#| tui.ui.six",
    'let f = ["tui.ui.seven", "tui.ui.eight"]',
  ].join("\n");
  assert.deepEqual(
    literalsOf(source).map(([k]) => k),
    ["tui.ui.one", "tui.ui.three", "tui.ui.seven", "tui.ui.eight"],
  );
});

// (git's three-way merge of one file: [its text, whether it conflicted])
function merge3(ours: string, base: string, theirs: string): [string, boolean] {
  const dir = mkdtempSync(join(tmpdir(), "tui-words-merge-"));
  roots.push(dir);
  const [o, b, t] = ["ours", "base", "theirs"].map((n) => join(dir, n));
  writeFileSync(o!, ours);
  writeFileSync(b!, base);
  writeFileSync(t!, theirs);
  const r = spawnSync("git", ["merge-file", "-p", o!, b!, t!], { encoding: "utf8" });
  assert.ok(r.status !== null && r.status >= 0 && r.status < 128, r.stderr);
  return [r.stdout, r.status !== 0];
}

const base = () => Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`tui.ui.k${String(i).padStart(2, "0")}`, `Word ${i}`]));
const table = (extra: Record<string, string>) => generate(repo({ ...base(), ...extra }));

test("two changes that each add a key, far apart, merge into what the merged catalog writes", () => {
  const [a, b] = [{ "tui.ui.k00a": "First" }, { "tui.ui.k10a": "Second" }];
  const [merged, conflicted] = merge3(table(a), table({}), table(b));
  assert.equal(conflicted, false);
  assert.equal(merged, table({ ...a, ...b }));
  assert.equal(merged.split("\n").filter((l) => l.includes("k00a") || l.includes("k10a")).length, 12, "one line a key in each of five languages and in the key list");
});

test("two keys that sort into one gap conflict: git stops rather than write what the generator would not", () => {
  const [a, b] = [{ "tui.ui.k05a": "First" }, { "tui.ui.k05b": "Second" }];
  const [, conflicted] = merge3(table(a), table({}), table(b));
  assert.equal(conflicted, true);
});

test("a key's lines in the table are the same however many other keys there are", () => {
  const few = table({}).split("\n");
  const more = table({ "tui.ui.zzz": "Last" }).split("\n");
  const kept = more.filter((l) => !l.includes("tui.ui.zzz"));
  assert.deepEqual(kept, few);
});

test("--check passes on this repo and fails, naming the command, on a stale table", () => {
  const run = (...args: string[]) => spawnSync(process.execPath, [join(ROOT, "pion/tui/scripts/gen-words.mjs"), ...args], { encoding: "utf8", cwd: ROOT });
  const ok = run("--check");
  assert.equal(ok.status, 0, ok.stderr);
  const stale = repo({ "tui.ui.a": "A" }, { [SRC]: said("tui.ui.a"), "pion/tui/packages/tui_words/src/words_gen.pion": "// old\n" });
  assert.match((check(stale)).join("\n"), /is not what the catalog generates: run node pion\/tui\/scripts\/gen-words\.mjs/);
});
