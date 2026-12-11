// pion/app/scripts/gen-carried.mjs on a copy of what it reads and writes: current as checked in; a word changed in the
// catalog written again; a key the tables say that one language's catalog lacks fails it, the tables left byte for byte
// as they were (never written without that key); a catalog's key a source names that the tables lack fails it too; two
// changes that each add a key merge, as git merges them, into what the merged keys write.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";

const root = resolve(import.meta.dirname, "..");
const script = join(root, "pion/app/scripts/gen-carried.mjs");
const TABLES: string[] = ["pion/app/packages/sfbase/src/00_init_order.pion", "pion/app/packages/settings/src/00_init_order.pion"];
const SOURCE = "pion/app/packages/sfpages/src/connect.pion";
const SETTINGS_SOURCE = "pion/app/packages/settings/src/adb_node.pion";
const UI_SOURCE = "pion/ui/packages/sf/src/button_node.pion";
const READ = ["client/i18n/catalog", "web/src/viz", "design/icons", "pion/app/assets/preview/page.js", "pion/app/ios/share", SOURCE, SETTINGS_SOURCE, UI_SOURCE, ...TABLES];
const KEY = "android-misc.invite.otherLink";

function copy(): string {
  const dir = mkdtempSync(join(tmpdir(), "gen-carried-"));
  for (const rel of READ) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    cpSync(join(root, rel), join(dir, rel), { recursive: true });
  }
  return dir;
}
// (a table's lines in `lines`: [its declaration's, its closing `""` line's])
function tableAt(lines: string[], ident: string): [number, number] {
  const at = lines.indexOf(`let ${ident} : String =`);
  assert.ok(at >= 0, `says ${ident}`);
  const end = lines.indexOf('""', at);
  assert.ok(end > at, `${ident} is closed`);
  return [at, end];
}
const keyLine = (k: string) => `"${k}\\u{1e}" +`;
// (the keys `table`'s words_keys says)
function keysOf(dir: string, table = TABLES[0]!): string[] {
  const lines = readFileSync(join(dir, table), "utf8").split("\n");
  const [at, end] = tableAt(lines, "words_keys");
  return lines.slice(at + 1, end).map((l) => l.slice(1, -'\\u{1e}" +'.length));
}
// (`keys` put as `table`'s words_keys, in their order)
function putKeys(dir: string, keys: string[], table = TABLES[0]!): void {
  const f = join(dir, table);
  const lines = readFileSync(f, "utf8").split("\n");
  const [at, end] = tableAt(lines, "words_keys");
  lines.splice(at + 1, end - at - 1, ...keys.map(keyLine));
  writeFileSync(f, lines.join("\n"));
}
const run = (dir: string, ...args: string[]) => spawnSync(process.execPath, [script, "--root", dir, ...args], { encoding: "utf8", timeout: 30_000 });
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
    assert.ok(keysOf(dir).includes(KEY), `sfbase's tables say ${KEY}`);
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

test("a line in a table that is not one entry: --check fails, writing makes the table again", () => {
  const dir = copy();
  try {
    const f = join(dir, TABLES[0]!);
    const before = readFileSync(f, "utf8");
    const lines = before.split("\n");
    const [at] = tableAt(lines, "en_packed");
    lines.splice(at + 2, 0, '"a" + "b\\u{1e}" +');
    writeFileSync(f, lines.join("\n"));
    assert.equal(run(dir, "--check").status, 1);
    assert.equal(run(dir).status, 0);
    assert.equal(run(dir, "--check").status, 0);
    assert.equal(readFileSync(f, "utf8"), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a line in the keys that is not one key: fails, nothing written", () => {
  for (const bad of ['"a" + "b\\u{1e}" +', '"one.key" +', '"one.key\\u{1e}two.keys\\u{1e}" +', "  " + keyLine("android-chat.zz")]) {
    const dir = copy();
    try {
      const f = join(dir, TABLES[0]!);
      const lines = readFileSync(f, "utf8").split("\n");
      const [at] = tableAt(lines, "words_keys");
      lines.splice(at + 2, 0, bad);
      writeFileSync(f, lines.join("\n"));
      const before = tables(dir);
      for (const args of [[], ["--check"]]) {
        const r = run(dir, ...args);
        assert.equal(r.status, 1, `${bad} ${args.join(" ") || "write"}: ${r.stdout}`);
        assert.match(r.stderr, /words_keys is not one entry a line/);
        tables(dir).forEach((t, i) => assert.ok(t.equals(before[i]!), `${TABLES[i]} changed`));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("an expression after a table's closing line: fails, nothing written", () => {
  for (const [ident, more] of [["en_packed", '  + "!"'], ["words_keys", '  + "x\\u{1e}"']] as const) {
    const dir = copy();
    try {
      const f = join(dir, TABLES[0]!);
      const lines = readFileSync(f, "utf8").split("\n");
      const [, end] = tableAt(lines, ident);
      lines.splice(end + 1, 0, "", "// (more words)", more);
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

// (`gone` taken out of a package's words_keys: sfbase's, or `table`'s; all of them where none is said)
function without(dir: string, gone: string[], table = TABLES[0]!): void {
  const keys = keysOf(dir, table);
  for (const k of gone) assert.ok(keys.includes(k), `${table} says ${k}`);
  putKeys(dir, gone.length ? keys.filter((k) => !gone.includes(k)) : [], table);
}
// (both ways of running it fail, each of `said` in what they say, the tables byte for byte as they were)
function refused(dir: string, what: string, ...said: string[]): void {
  const before = tables(dir);
  for (const args of [[], ["--check"]]) {
    const r = run(dir, ...args);
    assert.equal(r.status, 1, `${what} ${args.join(" ") || "write"}: ${r.stdout}`);
    for (const s of said) assert.ok(r.stderr.includes(s), `${what}: ${s} in ${r.stderr}`);
    assert.match(r.stderr, /nothing written/);
    tables(dir).forEach((t, i) => assert.ok(t.equals(before[i]!), `${what}: ${TABLES[i]} changed`));
  }
}

test("keys a source names that the tables lack: fails, nothing written", () => {
  const [A, B] = [KEY, "android-chat.agent.account"];
  const [app, ui] = ["pion/app/packages/sfpages/src/made_up.pion", "pion/ui/packages/sf/src/made_up.pion"];
  const cases: [string, string, string, string[]][] = [
    [app, "two on one line", `fn made_up(on : Bool) -> String { sf::t(if on { "${A}" } else { "${B}" }) }`, [`${A}@1`, `${B}@1`]],
    [app, "on the lines after the call", `fn made_up() -> String {\n  sf::t(\n    "${A}",\n  )\n}`, [`${A}@3`]],
    [app, "a raw string's one line", `let made_up : String =\n#|${A}\n`, [`${A}@2`]],
    [app, "a raw string's one line, its file's lines ended by \\r\\n", `let made_up : String =\r\n#|${A}\r\n`, [`${A}@2`]],
    [app, "after raw lines with U+2028 and \\r in them", `let a : String =\n#|a\u2028b\n#|c\rd\n\nlet b : String =\n#|\u2028\nlet c : String = "${A}"`, [`${A}@7`]],
    [app, "after a string with // and quotes in it", `let made_up : Array[String] = ["https://a \\" // \\\\", "${A}"]`, [`${A}@1`]],
    [ui, "in a string's own expression", `fn made_up() -> String { "a \\{sf::t("${A}")} b" }`, [`${A}@1`]],
  ];
  for (const [source, what, text, said] of cases) {
    const dir = copy();
    try {
      without(dir, [A, B]);
      assert.equal(run(dir).status, 0, "no source names them yet");
      writeFileSync(join(dir, source), text + "\n");
      refused(dir, what, ...said.map((s) => `${source}:${s.split("@")[1]} says ${s.split("@")[0]}, which no words_keys has`));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("a key the tables lack in a comment, some lines of a raw string, a test's source or no catalog: passes", () => {
  const dir = copy();
  try {
    without(dir, [KEY]);
    assert.equal(run(dir).status, 0);
    const src = join(dir, "pion/app/packages/sfpages/src");
    writeFileSync(join(src, "made_up.pion"), `// sf::t("${KEY}")\nlet made_up : String = "no.catalog.says-this"\nlet probe : Int = 1 // "${KEY}"\nlet lines : String =\n#|${KEY}\n#|and more\n`);
    writeFileSync(join(src, "made_up_test.pion"), `test "x" { sf::t("${KEY}") |> ignore }\n`);
    const r = run(dir, "--check");
    assert.equal(r.status, 0, r.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the keys connect.pion names, dropped from the tables as a merge once did: fails", () => {
  const dir = copy();
  try {
    without(dir, ["web-pages.connect.auto", "web-pages.connect.visibility"]);
    refused(dir, "connect", "says web-pages.connect.auto, which no words_keys has", "says web-pages.connect.visibility, which no words_keys has");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("both packages' words_keys empty: fails, nothing written", () => {
  const dir = copy();
  try {
    for (const table of TABLES) without(dir, [], table);
    refused(dir, "empty", "which no words_keys has", "which settings' words_keys lacks");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("settings' own tr looks in settings' table alone, sf::t in both", () => {
  const key = "android-misc.adb.title";
  const dir = copy();
  try {
    without(dir, [key], TABLES[1]);
    // (sfbase's has it: what settings says by tr is still not found)
    const keys = keysOf(dir);
    if (!keys.includes(key)) putKeys(dir, [key, ...keys]);
    refused(dir, "tr", `${SETTINGS_SOURCE}:`, `says ${key}, which settings' words_keys lacks: add it to packages/settings/src/00_init_order.pion's`);
    const source = join(dir, SETTINGS_SOURCE);
    writeFileSync(source, `fn made_up() -> String { sf::t("${key}") }\n`);
    assert.equal(run(dir).status, 0);
    assert.equal(run(dir, "--check").status, 0);
    // (said by a name: held to both tables)
    writeFileSync(source, `fn made_up() -> String { let k = "web-pages.connect.auto"; sf::t(k) }\n`);
    assert.equal(run(dir, "--check").status, 0);
    for (const call of ["tr(KEY)", "fill(KEY, [])", "fill_named(KEY, [], named, words)", "said(KEY, [])", "said_in(lang, KEY, [])", "localized(KEY)", "localized_in(\"en\", KEY, [])"]) {
      writeFileSync(source, `fn made_up() -> Unit { ${call.replace("KEY", `"${key}"`)} |> ignore }\n`);
      refused(dir, call, `${SETTINGS_SOURCE}:1 says ${key}, which settings' words_keys lacks`);
    }
    writeFileSync(source, `fn made_up() -> String { sf::t("${key}") + tr(\n  "${key}") }\n`);
    refused(dir, "both", `${SETTINGS_SOURCE}:2 says ${key}, which settings' words_keys lacks`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("keys out of their bytes' order: --check fails, writing puts them and every table's words back in it", () => {
  const dir = copy();
  try {
    const f = join(dir, TABLES[0]!);
    const before = readFileSync(f, "utf8");
    const keys = keysOf(dir);
    const bytes = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
    for (let i = 1; i < keys.length; i++) assert.ok(bytes(keys[i - 1]!, keys[i]!) < 0, `${keys[i - 1]} before ${keys[i]}`);
    // (the first and last swapped: their words in the five tables left where they were, as a hand would)
    [keys[0], keys[keys.length - 1]] = [keys[keys.length - 1]!, keys[0]!];
    putKeys(dir, keys);
    const r = run(dir, "--check");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /words_keys is not in its keys' byte order/);
    assert.equal(run(dir).status, 0);
    assert.equal(run(dir, "--check").status, 0);
    assert.equal(readFileSync(f, "utf8"), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a key under a catalog's part that no catalog has fails (the app would show the key); a station call's name or a count's .one does not", () => {
  const dir = copy();
  try {
    const f = join(dir, SOURCE);
    const src = readFileSync(f, "utf8");
    writeFileSync(f, src + '\nfn zz_missing() -> String { sf::t("web-pages.chat.noSuchWords") }\n');
    const before = tables(dir);
    for (const args of [[], ["--check"]]) {
      const r = run(dir, ...args);
      assert.equal(r.status, 1, `${args.join(" ") || "write"}: ${r.stdout}`);
      assert.match(r.stderr, /says web-pages\.chat\.noSuchWords, which client\/i18n\/catalog has no words for/);
      tables(dir).forEach((t, i) => assert.ok(t.equals(before[i]!), `${TABLES[i]} changed`));
    }
    writeFileSync(f, src + '\nfn zz_named() -> Array[String] { ["station.restart", "station.file.part", "web-pages.drive.deleteMany.one", "web-pages.vault.addKind."] }\n');
    const r = run(dir, "--check");
    assert.equal(r.status, 0, r.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the iOS share extension's words: the catalog's, --check fails where they differ or are gone, writing puts them back", () => {
  const dir = copy();
  try {
    const strings = join(dir, "pion/app/ios/share/ja.lproj/Share.strings");
    assert.match(readFileSync(strings, "utf8"), /^"extTaken" = ".+";$/m);
    const f = join(dir, "client/i18n/catalog/ja/android-misc.json");
    const words = JSON.parse(readFileSync(f, "utf8"));
    words["android-misc.shareIn.extTaken"] = "受け取りました（改）";
    writeFileSync(f, JSON.stringify(words, null, 2) + "\n");
    let r = run(dir, "--check");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /ios\/share\/ja\.lproj\/Share\.strings is not what client\/i18n\/catalog\/ja says/);
    assert.equal(run(dir).status, 0);
    assert.match(readFileSync(strings, "utf8"), /^"extTaken" = "受け取りました（改）";$/m);
    rmSync(join(dir, "pion/app/ios/share/ko.lproj"), { recursive: true });
    r = run(dir, "--check");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /ko\.lproj\/Share\.strings/);
    assert.equal(run(dir).status, 0);
    assert.equal(run(dir, "--check").status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("two changes that each add keys (at a table's start, its end, and one key apart) merge, as git merges them, into what both keys write", () => {
  const dirs: string[] = [];
  try {
    const probe = copy();
    dirs.push(probe);
    // (keys the copied sources do not name, so a table may go without them)
    const named = [SOURCE, SETTINGS_SOURCE, UI_SOURCE].map((rel) => readFileSync(join(root, rel), "utf8")).join("\n");
    const free = (keys: string[], from: number, step: number) => {
      for (let i = from; i >= 0 && i < keys.length; i += step) if (!named.includes(`"${keys[i]}"`)) return i;
      throw new Error("no key free of the sources");
    };
    const sf = keysOf(probe);
    const st = keysOf(probe, TABLES[1]!);
    const mid = free(sf, sf.length >> 1, 1);
    const twoOn = free(sf, mid + 2, 1);
    const ours = { sfbase: [sf[free(sf, 0, 1)]!, sf[mid]!], settings: [st[free(st, 10, 1)]!] };
    const theirs = { sfbase: [sf[free(sf, sf.length - 1, -1)]!, sf[twoOn]!], settings: [st[free(st, 20, 1)]!] };
    // (one key of the base between the two added in the middle)
    assert.ok(sf.slice(mid + 1, twoOn).some((k) => !theirs.sfbase.includes(k)));
    const made = (gone: { sfbase: string[]; settings: string[] }) => {
      const dir = copy();
      dirs.push(dir);
      without(dir, gone.sfbase);
      without(dir, gone.settings, TABLES[1]!);
      const r = run(dir);
      assert.equal(r.status, 0, r.stderr);
      return tables(dir).map((t) => t.toString());
    };
    const base = made({ sfbase: [...ours.sfbase, ...theirs.sfbase], settings: [...ours.settings, ...theirs.settings] });
    const a = made(theirs);
    const b = made(ours);
    const both = tables(probe).map((t) => t.toString());
    TABLES.forEach((rel, i) => {
      assert.notEqual(a[i], base[i]);
      assert.notEqual(b[i], base[i]);
      const [text, conflicted] = merge3(a[i]!, base[i]!, b[i]!);
      assert.ok(!conflicted, `${rel} conflicts`);
      assert.equal(text, both[i], `${rel} merged is not what both keys write`);
    });
  } finally {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  }
});

test("two changes that add keys next to each other (one gap of the base) conflict, and --check fails on what git leaves", () => {
  // A table is its keys in order, one a line, so two keys in one gap are two lines at one place: git cannot tell their
  // order and conflicts, as it does in words_keys, the source the keys are added to. Neither side's words are lost or
  // put out of line with the keys: the merge stops, and the table git leaves is refused until it is written again.
  const dirs: string[] = [];
  try {
    const probe = copy();
    dirs.push(probe);
    const named = [SOURCE, SETTINGS_SOURCE, UI_SOURCE].map((rel) => readFileSync(join(root, rel), "utf8")).join("\n");
    const sf = keysOf(probe);
    const at = sf.findIndex((k, i) => i > sf.length >> 1 && ![k, sf[i + 1]].some((x) => named.includes(`"${x}"`)));
    const [ours, theirs] = [sf[at]!, sf[at + 1]!];
    const made = (gone: string[]) => {
      const dir = copy();
      dirs.push(dir);
      without(dir, gone);
      const r = run(dir);
      assert.equal(r.status, 0, r.stderr);
      return dir;
    };
    const base = readFileSync(join(made([ours, theirs]), TABLES[0]!), "utf8");
    const a = readFileSync(join(made([theirs]), TABLES[0]!), "utf8");
    const merged = made([ours]);
    const [text, conflicted] = merge3(a, base, readFileSync(join(merged, TABLES[0]!), "utf8"));
    assert.ok(conflicted, `${ours} + ${theirs} merged with no conflict`);
    writeFileSync(join(merged, TABLES[0]!), text);
    const r = run(merged, "--check");
    assert.notEqual(r.status, 0, "--check passes what git left");
    assert.match(r.stderr, /words_keys is not one entry a line/);
  } finally {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  }
});

// (git's three-way merge of one file: [its text, whether it conflicted])
function merge3(ours: string, base: string, theirs: string): [string, boolean] {
  const dir = mkdtempSync(join(tmpdir(), "gen-carried-merge-"));
  try {
    const [o, b, t] = ["ours", "base", "theirs"].map((n) => join(dir, n));
    writeFileSync(o!, ours);
    writeFileSync(b!, base);
    writeFileSync(t!, theirs);
    const r = spawnSync("git", ["merge-file", "-p", o!, b!, t!], { encoding: "utf8", maxBuffer: 1 << 28 });
    assert.ok(r.status !== null && r.status >= 0 && r.status < 128, r.stderr);
    return [r.stdout, r.status !== 0];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
