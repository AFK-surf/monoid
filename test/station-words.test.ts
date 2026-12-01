import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { decodeUnicodeEscapes, literalsOf, resolveBase } from "../scripts/station-words.ts";

test("literalsOf ignores comments and finds string, template, and regex literals", () => {
  const src = `
    // 中文注释
    /* 多行
       中文注释 */
    const a = "hello";
    const b = "中文";
    const c = '日本語';
    const d = \`line one
    line with 한국어
    line three\`;
    const e = /测试/;
  `;
  assert.deepEqual(literalsOf(src), ["中文", "日本語", "    line with 한국어", "/测试/"]);
});

test("literalsOf tracks keywords and statement parens before regex literals", () => {
  const src = `
    function f(x: string, cond: boolean, obj: { return: number }) {
      const n = (1 + 2) / 3;
      const m = obj.return / 2;
      if (cond) /foo'bar/.test(x); // 中文注释 must stay a comment
      if (cond) /条件/.test(x);
      switch (x) {
        case /分支/: break;
      }
      if (cond) return /返回/.test(x);
      else /否则/.test(x);
      return typeof /类型/ === "object";
    }
  `;
  assert.deepEqual(literalsOf(src), ["/条件/", "/分支/", "/返回/", "/否则/", "/类型/"]);
});

test("literalsOf catches Unicode escapes, non-BMP CJK, compat, Jamo, Bopomofo, halfwidth Katakana, and CJK punctuation", () => {
  const src = [
    `const a = "\\u4e2d\\u6587";`,
    `const b = "\\u{20000}";`,
    `const c = /\\u4e2d/;`,
    `const d = "\\\\u4e2d";`, // escaped backslash: literal \u4e2d, not CJK
    `const e = "𠮷";`,
    `const f = "\uF900";`,
    `const g = "\u1100";`,
    `const h = "\u3105";`,
    `const i = "ｱ";`,
    `const j = "「」";`,
    `const k = "hello … → · — “”";`,
  ].join("\n");
  assert.deepEqual(literalsOf(src), [
    "\\u4e2d\\u6587",
    "\\u{20000}",
    "/\\u4e2d/",
    "𠮷",
    "\uF900",
    "\u1100",
    "\u3105",
    "ｱ",
    "「」",
  ]);
  assert.equal(decodeUnicodeEscapes("\\\\u4e2d"), "\\\\u4e2d");
  assert.equal(decodeUnicodeEscapes("\\u4e2d"), "中");
  assert.equal(decodeUnicodeEscapes("\\u{20BB7}"), "𠮷");
});

test("literalsOf handles CRLF line continuations and nested template expressions", () => {
  const src = 'const a = "hello\\\r\n中文";\r\nconst b = `ok ${`内嵌`} done`;\r\n';
  assert.deepEqual(literalsOf(src), ["中文", "内嵌"]);
});

test("resolveBase handles --base and computes merge-base for diverged ranges", () => {
  assert.equal(resolveBase(["--base", "HEAD"]), "HEAD");
  assert.equal(resolveBase([]), null);

  const dir = mkdtempSync(join(tmpdir(), "station-words-test-"));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, env, encoding: "utf8" }).trim();
  try {
    git("init", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    writeFileSync(join(dir, "a.txt"), "base\n");
    git("add", "a.txt");
    git("commit", "-m", "base");
    const baseCommit = git("rev-parse", "HEAD");

    git("checkout", "-b", "feature");
    writeFileSync(join(dir, "b.txt"), "feature\n");
    git("add", "b.txt");
    git("commit", "-m", "feature");

    git("checkout", "main");
    writeFileSync(join(dir, "a.txt"), "main-moved\n");
    git("add", "a.txt");
    git("commit", "-m", "main moved");

    git("checkout", "feature");
    assert.equal(resolveBase(["main..HEAD"], dir), baseCommit);
    assert.equal(resolveBase(["main...HEAD"], dir), baseCommit);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
