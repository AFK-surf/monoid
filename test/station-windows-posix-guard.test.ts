import assert from "node:assert/strict";
import test from "node:test";
import { findLongNatives, findViolations, productionNativeFile, scanRepository } from "../scripts/station-windows-posix-guard.ts";

const path = "pion/station-host/host_example/src/example.pion";
const scan = (source: string) => findViolations([[path, source]], []);

test("rejects narrow reads and Unix-only path operations", () => {
  for (const [rule, source] of [
    ["env", 'env_get(w,"SystemRoot")'],
    ["env", 'env_get(w, /* site */\n"STILLFAIL_SITE_SKILLS")'],
    ["absolute", 'if self.home.starts_with("/") { self.home } else { base + self.home }'],
    ["path", 'path.split(":")'],
    ["path", 'path_val.split(":")'],
    ["path", 'path_env.split(":")'],
    ["tmp", '"/tmp"'],
    ["tmp", '"/tmp/foo"'],
  ] as const) {
    const errors = scan(source);
    assert.equal(errors.length, 1, source);
    assert.ok(errors[0]!.startsWith(path + ":" + rule + " "), source);
  }
});

test("accepts platform helpers, other literals and unrelated expressions", () => {
  assert.deepEqual(scan([
    'session_env_get(w, "HOME")', 'env_get(w, "LANG")', 'station_sys::env_get("TEMP")',
    'if s.starts_with("/") { x } else { y }', 'path.split(";")', 'label.split(":")',
    '"/tmpfile"', '"/var/tmp"', '"path.split(\\":\\")"',
  ].join("\n")), []);
});

test("ignores comments, raw strings, test files and nested test bodies", () => {
  const source = [
    '// "/tmp/foo"', '/* /* nested */ env_get(w,"HOME") */', '#|path.split(":")',
    'test "name" { if ok { let brace = "}" } let d = "/tmp" }',
    'test "world" (w : World) { env_get(w, "HOME") }',
  ].join("\n");
  assert.deepEqual(scan(source), []);
  assert.equal(scan(source + '\n"/tmp"').length, 1);
  assert.deepEqual(findViolations([[path.replace(".pion", "_test.pion"), '"/tmp"'], [path.replace("/src/", "/tests/src/"), '"/tmp"']], []), []);
});

test("exceptions apply to one file and rule and expire when the match disappears", () => {
  const allowed = [[path, "tmp"]] as const;
  assert.deepEqual(findViolations([[path, '"/tmp"']], allowed), []);
  assert.match(findViolations([[path, '"/tmp" path.split(":")']], allowed)[0]!, /:path /);
  assert.match(findViolations([[path, '// "/tmp"']], allowed)[0]!, /stale ALLOWLIST/);
});

test("station host has no unreviewed Windows path violations", () => {
  const { count, violations } = scanRepository();
  assert.ok(count > 0);
  assert.deepEqual(violations, []);
});

test("multiline URL branches need their own absolute-path exceptions", () => {
  for (const name of ["rest", "ep_path"]) {
    const source = 'if ' + name + '.starts_with("/") {\n  ' + name + '\n} else { base }';
    assert.match(scan(source)[0]!, /:absolute /);
    assert.deepEqual(findViolations([[path, source]], [[path, "absolute"]]), []);
  }
});

test("a C function Pion calls takes and returns no long", () => {
  const native = (source: string) => findLongNatives([["native/example.c", source]]);
  assert.deepEqual(native("int a(void) { return 0; }\nlong read_some(int fd) {\n  return -1;\n}"), [
    "native/example.c:2: read_some — use int64_t, long has 32 bits on Windows",
  ]);
  assert.equal(native("int write_some(int fd,\n  unsigned long length) {").length, 1);
  assert.equal(native("extern long elsewhere(int fd);").length, 1);
  assert.deepEqual(native([
    "int64_t read_some(int fd, int64_t cap) { long n = 0; return n; }", "static long own(long n) {", "long long wide(unsigned long long n) {",
    "/* long gone(int fd) { */", "// long gone(int fd) {", "unsigned longer(int longest) {",
  ].join("\n")), []);
});

test("only the C files a station is built from are read", () => {
  const host = "pion/station-host/host_example/";
  const kept = [host + "native/example.c", host + "native/example.h", host + "native/test_window.c"];
  const left = [
    host + "native/example_win_test.c", host + "native/example_test.h", host + "tests/native/example.c", host + "integration/example.h",
    host + "src/example.pion", "pion/station-main/native/example.c",
  ];
  assert.deepEqual([...kept, ...left].filter(productionNativeFile), kept);
});
