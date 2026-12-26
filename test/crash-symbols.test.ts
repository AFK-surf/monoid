import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import { lookup, normalizeFetchName, parseArgs, parseSymbols, symbolize } from "../scripts/crash-symbols.ts";

// scripts/crash-symbols.ts names a tombstone's libmbui.so frames from a release's symbols (`<address> <name>`, as
// llvm-nm prints them): the function a pc is in and how far into it; every other line as it was.
const SYMBOLS = `0000000000101000 app_main
0000000000101200 moonbit_drop_object
0000000000102000 $moonbit.view.Tree.frame
000000000010a000 w_weak_one
`;
const TOMBSTONE = `*** *** *** *** *** *** *** *** *** *** *** *** *** *** *** ***
Build fingerprint: 'google/husky/husky:15/AP4A/1:user/release-keys'
signal 11 (SIGSEGV), code 1 (SEGV_MAPERR), fault addr 0x0000000000000008
backtrace:
      #00 pc 0000000000101234  /data/app/~~a==/fail.still.android.beta-b==/lib/arm64/libmbui.so (BuildId: 0123abcd)
      #01 pc 0000000000102000  /data/app/~~a==/fail.still.android.beta-b==/base.apk!libmbui.so (offset 0x4000) (BuildId: 0123abcd)
      #02 pc 0000000000056789  /apex/com.android.runtime/lib64/bionic/libc.so (abort+164)
      #03 pc 0000000000100010  /data/app/~~a==/fail.still.android.beta-b==/lib/arm64/libmbui.so
`;

test("each libmbui.so frame gets its function and offset; other lines as they are", () => {
  const out = symbolize(TOMBSTONE, parseSymbols(SYMBOLS)).split("\n");
  const lines = TOMBSTONE.split("\n");
  assert.equal(out.length, lines.length);
  assert.equal(out[4], `${lines[4]} moonbit_drop_object+0x34`);
  assert.equal(out[5], `${lines[5]} $moonbit.view.Tree.frame+0x0`);
  // another library's frame, and one before the first function: as they were
  assert.equal(out[6], lines[6]);
  assert.equal(out[7], lines[7]);
  for (const i of [0, 1, 2, 3, 8]) assert.equal(out[i], lines[i]);
});

test("the pure-Pion UI's APK: its libinvar_android.so frames are named the same", () => {
  const line = "      #00 pc 0000000000101234  /data/app/~~a==/fail.still.android.beta-b==/lib/arm64/libinvar_android.so (BuildId: 0123abcd)";
  assert.equal(symbolize(line, parseSymbols(SYMBOLS)), `${line} moonbit_drop_object+0x34`);
});

test("the command: a symbols file, plain or xz'd, and the tombstone from a file or stdin", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "crash-symbols-test-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("../scripts/crash-symbols.ts", import.meta.url));
  writeFileSync(join(tmp, "plain.syms"), SYMBOLS);
  writeFileSync(join(tmp, "tombstone.txt"), TOMBSTONE);
  const want = symbolize(TOMBSTONE, parseSymbols(SYMBOLS));
  let result = spawnSync(process.execPath, [script, join(tmp, "plain.syms"), join(tmp, "tombstone.txt")], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, want);
  const xz = spawnSync("xz", ["-k", join(tmp, "plain.syms")]);
  assert.equal(xz.status, 0, "xz makes the release's kind of file");
  result = spawnSync(process.execPath, [script, join(tmp, "plain.syms.xz")], { encoding: "utf8", input: TOMBSTONE });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, want);
});

test("symbolize preserves CRLF endings, supports 0x-prefixed PCs, and checks library name boundaries", () => {
  const syms = parseSymbols(SYMBOLS);
  const crlf = [
    "      #00 pc 0x0000000000101234  /data/app/lib/arm64/libmbui.so (BuildId: 0123abcd)",
    "      #01 pc 0000000000101234  /data/app/lib/arm64/notlibmbui.so (BuildId: 0123abcd)",
    "      #02 pc 0000000000101234  /data/app/lib/arm64/libmbui.so.bak",
    "      #03 pc 0000000000101234  /data/app/lib/arm64/libinvar_android.so",
    "",
  ].join("\r\n");
  const out = symbolize(crlf, syms);
  const want = [
    "      #00 pc 0x0000000000101234  /data/app/lib/arm64/libmbui.so (BuildId: 0123abcd) moonbit_drop_object+0x34",
    "      #01 pc 0000000000101234  /data/app/lib/arm64/notlibmbui.so (BuildId: 0123abcd)",
    "      #02 pc 0000000000101234  /data/app/lib/arm64/libmbui.so.bak",
    "      #03 pc 0000000000101234  /data/app/lib/arm64/libinvar_android.so moonbit_drop_object+0x34",
    "",
  ].join("\r\n");
  assert.equal(out, want);
});

test("parseSymbols handles 3-column llvm-nm function lines, tabs, 0x prefixes, and CRLF while skipping data symbols", () => {
  const raw = [
    "0000000000101000 T app_main",
    "0x00101200\tmoonbit_drop_object",
    "0000000000101300 d rodata_blob",
    "0000000000102000  w  weak_helper",
    "0000000000103000 f",
  ].join("\r\n");
  const syms = parseSymbols(raw);
  assert.deepEqual(lookup(syms, 0x101010n), { name: "app_main", offset: 0x10n });
  assert.deepEqual(lookup(syms, 0x101310n), { name: "moonbit_drop_object", offset: 0x110n });
  assert.deepEqual(lookup(syms, 0x102004n), { name: "weak_helper", offset: 0x4n });
  assert.deepEqual(lookup(syms, 0x103000n), { name: "f", offset: 0n });
});

test("readSymbols passes -- to xz so dash-prefixed .syms.xz filenames decompress safely", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "crash-symbols-dash-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const plain = join(tmp, "-crash.syms");
  writeFileSync(plain, SYMBOLS);
  const xz = spawnSync("xz", ["-k", "--", "-crash.syms"], { cwd: tmp, encoding: "utf8" });
  assert.equal(xz.status, 0, xz.stderr);
  const scriptUrl = pathToFileURL(fileURLToPath(new URL("../scripts/crash-symbols.ts", import.meta.url))).href;
  const res = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", `import { readSymbols } from ${JSON.stringify(scriptUrl)}; process.stdout.write(readSymbols("-crash.syms.xz"));`],
    { cwd: tmp, encoding: "utf8" },
  );
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout, SYMBOLS);
});

test("CLI rejects unknown flags, extra positional args, and invalid --fetch APK names with exit code 2", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "crash-symbols-cli-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("../scripts/crash-symbols.ts", import.meta.url));
  const plain = join(tmp, "plain.syms");
  const tomb = join(tmp, "tombstone.txt");
  writeFileSync(plain, SYMBOLS);
  writeFileSync(tomb, TOMBSTONE);
  for (const args of [
    [],
    ["--unknown", plain],
    ["--fetch"],
    ["--fetch", "--bogus"],
    ["--fetch", ".."],
    ["--fetch", ".apk"],
    [plain, tomb, "extra.txt"],
  ]) {
    const res = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
    assert.equal(res.status, 2, `expected exit 2 for args ${JSON.stringify(args)}, got status=${res.status} stderr=${res.stderr}`);
    assert.match(res.stderr, /usage:|invalid/i, `expected diagnostic stderr for args ${JSON.stringify(args)}, got ${res.stderr}`);
    assert.doesNotMatch(res.stderr, /\n\s+at\s+/, `expected clean CLI error without stack trace for ${JSON.stringify(args)}`);
  }
});

test("parseArgs and normalizeFetchName handle -- separator, .apk/.syms.xz suffixes, and negative PC lookup", () => {
  assert.equal(normalizeFetchName("android/stillfail-beta-8300.apk"), "stillfail-beta-8300");
  assert.equal(normalizeFetchName("symbols\\android\\stillfail-beta-8300.syms.xz"), "stillfail-beta-8300");
  assert.throws(() => normalizeFetchName("foo..bar"), /invalid --fetch/);
  assert.deepEqual(parseArgs(["--fetch", "stillfail-beta-8300.apk", "tomb.txt"]), {
    mode: "fetch",
    name: "stillfail-beta-8300",
    tombstoneFile: "tomb.txt",
  });
  assert.deepEqual(parseArgs(["--", "-crash.syms.xz", "-tomb.txt"]), {
    mode: "file",
    symbolsFile: "-crash.syms.xz",
    tombstoneFile: "-tomb.txt",
  });
  assert.equal(lookup(parseSymbols(SYMBOLS), -1n), null);
});
