// pion/app/scripts/gen-carried.mjs on a copy of what it reads and writes: current as checked in; a word changed in the
// catalog written again; a key the tables say that one language's catalog lacks fails it, the tables left byte for byte
// as they were (never written without that key).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";

const root = resolve(import.meta.dirname, "..");
const script = join(root, "pion/app/scripts/gen-carried.mjs");
const TABLES: string[] = ["pion/app/packages/sfbase/src/00_init_order.pion", "pion/app/packages/settings/src/00_init_order.pion"];
const READ = ["client/i18n/catalog", "web/src/viz", "design/icons", "pion/app/assets/preview/page.js", ...TABLES];
const KEY = "android-misc.invite.otherLink";

function copy(): string {
  const dir = mkdtempSync(join(tmpdir(), "gen-carried-"));
  for (const rel of READ) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    cpSync(join(root, rel), join(dir, rel), { recursive: true });
  }
  return dir;
}
const run = (dir: string, ...args: string[]) => spawnSync(process.execPath, [script, "--root", dir, ...args], { encoding: "utf8" });
const tables = (dir: string) => TABLES.map((rel) => readFileSync(join(dir, rel)));

test("current as checked in", () => {
  const dir = copy();
  try {
    const r = run(dir, "--check");
    assert.equal(r.status, 0, r.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a word changed in the catalog: --check fails, writing puts it in", () => {
  const dir = copy();
  try {
    const f = join(dir, "client/i18n/catalog/ja/android-misc.json");
    const words = JSON.parse(readFileSync(f, "utf8"));
    assert.ok(typeof words[KEY] === "string", `${KEY} is ja's`);
    words[KEY] = words[KEY] + "（改）";
    writeFileSync(f, JSON.stringify(words, null, 2) + "\n");
    assert.equal(run(dir, "--check").status, 1);
    assert.equal(run(dir).status, 0);
    assert.equal(run(dir, "--check").status, 0);
    assert.ok(readFileSync(join(dir, TABLES[0]!), "utf8").includes("（改）"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a key one language lacks: fails, nothing written", () => {
  const dir = copy();
  try {
    const before = tables(dir);
    const sfbase = before[0]!.toString();
    assert.ok(sfbase.split("\n").some((l) => l.startsWith("let words_keys : String = ") && l.includes(`${KEY}\\u{1e}`)), `sfbase's tables say ${KEY}`);
    const f = join(dir, "client/i18n/catalog/ko/android-misc.json");
    const words = JSON.parse(readFileSync(f, "utf8"));
    delete words[KEY];
    writeFileSync(f, JSON.stringify(words, null, 2) + "\n");
    for (const args of [[], ["--check"]]) {
      const r = run(dir, ...args);
      assert.equal(r.status, 1, `${args.join(" ") || "write"}: ${r.stdout}`);
      assert.match(r.stderr, new RegExp(`catalog/ko has no words for ${KEY.replace(/\./g, "\\.")}`));
      assert.match(r.stderr, /nothing written/);
      tables(dir).forEach((t, i) => assert.ok(t.equals(before[i]!), `${TABLES[i]} changed`));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an expression after a table's string: --check fails, writing makes the line the string alone", () => {
  const dir = copy();
  try {
    const f = join(dir, TABLES[0]!);
    const lines = readFileSync(f, "utf8").split("\n");
    const at = lines.findIndex((l) => l.startsWith("let en_packed : String = "));
    assert.ok(at >= 0, "sfbase says en_packed");
    const line = lines[at]!;
    lines[at] = line + ' + "!"';
    writeFileSync(f, lines.join("\n"));
    assert.equal(run(dir, "--check").status, 1);
    assert.equal(run(dir).status, 0);
    assert.equal(run(dir, "--check").status, 0);
    assert.equal(readFileSync(f, "utf8").split("\n")[at], line);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an expression after the keys' string: fails, nothing written", () => {
  const dir = copy();
  try {
    const f = join(dir, TABLES[0]!);
    const lines = readFileSync(f, "utf8").split("\n");
    const at = lines.findIndex((l) => l.startsWith("let words_keys : String = "));
    assert.ok(at >= 0, "sfbase says words_keys");
    lines[at] = lines[at] + ' + "\\u{1e}x"';
    writeFileSync(f, lines.join("\n"));
    const before = tables(dir);
    for (const args of [[], ["--check"]]) {
      const r = run(dir, ...args);
      assert.equal(r.status, 1, `${args.join(" ") || "write"}: ${r.stdout}`);
      assert.match(r.stderr, /words_keys is more than one string literal/);
      tables(dir).forEach((t, i) => assert.ok(t.equals(before[i]!), `${TABLES[i]} changed`));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an expression on the line after a words string: fails, nothing written", () => {
  for (const [ident, more] of [["en_packed", '  + "!"'], ["words_keys", '  + "\\u{1e}x"']] as const) {
    const dir = copy();
    try {
      const f = join(dir, TABLES[0]!);
      const lines = readFileSync(f, "utf8").split("\n");
      const at = lines.findIndex((l) => l.startsWith(`let ${ident} : String = `));
      assert.ok(at >= 0, `sfbase says ${ident}`);
      lines.splice(at + 1, 0, "", "// (more words)", more);
      writeFileSync(f, lines.join("\n"));
      const before = tables(dir);
      for (const args of [[], ["--check"]]) {
        const r = run(dir, ...args);
        assert.equal(r.status, 1, `${ident} ${args.join(" ") || "write"}: ${r.stdout}`);
        assert.match(r.stderr, new RegExp(`${ident} continues on the next line`));
        tables(dir).forEach((t, i) => assert.ok(t.equals(before[i]!), `${TABLES[i]} changed`));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
