import test from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkWinPrograms, peOf } from "./native.ts";

const ROOT = resolve(import.meta.dirname, "..");

/** Build a minimal valid PE32+ image (machine 0x8664 = win32-x64) with optional Authenticode certificate table. */
function makeMinimalPe({ machine = 0x8664, numDirs = 16, secOff = 0, secSize = 0, appendCertBytes = 0 } = {}) {
  const peOff = 0x40;
  const optOff = peOff + 24;
  const dirsOff = optOff + 112; // PE32+ optional header fixed part = 112 bytes
  const optSize = 112 + numDirs * 8;
  const baseLen = optOff + optSize;
  const buf = Buffer.alloc(baseLen + appendCertBytes);
  buf.writeUInt16LE(0x5a4d, 0); // "MZ"
  buf.writeUInt32LE(peOff, 0x3c);
  buf.writeUInt32LE(0x4550, peOff); // "PE\0\0"
  buf.writeUInt16LE(machine, peOff + 4);
  buf.writeUInt16LE(0, peOff + 6); // 0 sections
  buf.writeUInt16LE(optSize, peOff + 20);
  buf.writeUInt16LE(0x20b, optOff); // PE32+
  buf.writeUInt32LE(numDirs, optOff + 108); // NumberOfRvaAndSizes
  if (numDirs > 4) {
    buf.writeUInt32LE(secOff, dirsOff + 32); // IMAGE_DIRECTORY_ENTRY_SECURITY offset (raw file offset)
    buf.writeUInt32LE(secSize, dirsOff + 36); // IMAGE_DIRECTORY_ENTRY_SECURITY size
  }
  return { buf, baseLen };
}

test("peOf detects Authenticode certificate table bounds", () => {
  const unsigned = makeMinimalPe();
  assert.deepEqual(peOf(unsigned.buf), { machine: 0x8664, imports: [], signed: false });

  const certSize = 64;
  const signed = makeMinimalPe({ secOff: 0x40 + 24 + 112 + 16 * 8, secSize: certSize, appendCertBytes: certSize });
  assert.deepEqual(peOf(signed.buf), { machine: 0x8664, imports: [], signed: true });

  // Out-of-bounds security directory must not be accepted as signed.
  const truncated = makeMinimalPe({ secOff: 0x40 + 24 + 112 + 16 * 8, secSize: certSize, appendCertBytes: certSize - 4 });
  assert.equal(peOf(truncated.buf)?.signed, false);

  // Too-small security directory (< 8-byte WIN_CERTIFICATE header) is not signed.
  const tiny = makeMinimalPe({ secOff: 0x40 + 24 + 112 + 16 * 8, secSize: 4, appendCertBytes: 4 });
  assert.equal(peOf(tiny.buf)?.signed, false);

  // PE with fewer than 5 data directories cannot have a security table.
  const shortDirs = makeMinimalPe({ numDirs: 2 });
  assert.equal(peOf(shortDirs.buf)?.signed, false);
});

test("checkWinPrograms enforces --signed only when requested", () => {
  const dir = mkdtempSync(join(tmpdir(), "win-sign-pe-"));
  try {
    const unsigned = makeMinimalPe();
    const certSize = 64;
    const signed = makeMinimalPe({ secOff: unsigned.baseLen, secSize: certSize, appendCertBytes: certSize });

    writeFileSync(join(dir, "stillfail-cli.exe"), unsigned.buf);
    writeFileSync(join(dir, "stillfail-job.exe"), signed.buf);

    // Without requireSigned, both pass and report signed/unsigned status.
    const lines = checkWinPrograms(dir, "win32-x64", [], false);
    assert.ok(lines.some((l) => l.includes("stillfail-cli.exe") && l.includes("unsigned")));
    assert.ok(lines.some((l) => l.includes("stillfail-job.exe") && l.includes("signed")));

    // With requireSigned, unsigned PE fails closed.
    assert.throws(
      () => checkWinPrograms(dir, "win32-x64", [], true),
      /stillfail-cli\.exe: missing Authenticode signature/,
    );

    // Once all PEs carry Authenticode tables, requireSigned passes.
    writeFileSync(join(dir, "stillfail-cli.exe"), signed.buf);
    const signedLines = checkWinPrograms(dir, "win32-x64", [], true);
    assert.equal(signedLines.length, 2);
    assert.ok(signedLines.every((l) => l.includes(", signed")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sign-station-win.sh records targets in dry-run and fails closed without Azure env", () => {
  const sh = process.platform === "win32" ? "C:\\Program Files\\Git\\bin\\sh.exe" : "sh";
  const script = join(ROOT, ".github", "sign-station-win.sh");
  const dir = mkdtempSync(join(tmpdir(), "win-sign-sh-"));
  try {
    const rec = join(dir, "recorded.nul");
    const r1 = spawnSync(sh, [script, "a/stillfail-cli.exe", "b/stillfail-job.exe"], {
      env: { PATH: process.env.PATH ?? "", STILLFAIL_SIGN_WIN_RECORD: rec },
      encoding: "utf8",
    });
    assert.equal(r1.status, 0, r1.stderr);
    const recorded = readFileSync(rec, "utf8").split("\0").filter(Boolean);
    assert.deepEqual(recorded, ["a/stillfail-cli.exe", "b/stillfail-job.exe"]);

    const r2 = spawnSync(sh, [script, "a/stillfail-cli.exe"], {
      env: { PATH: process.env.PATH ?? "" },
      encoding: "utf8",
    });
    assert.notEqual(r2.status, 0);
    assert.match(r2.stderr, /missing required environment variable\(s\):/);
    assert.match(r2.stderr, /AZURE_TRUSTED_SIGNING_ENDPOINT/);
    assert.match(r2.stderr, /AZURE_CLIENT_SECRET/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("release.sh enforces Windows signing on --station-other and full station, never on --station-mac or --station-merge", () => {
  const sh = process.platform === "win32" ? "C:\\Program Files\\Git\\bin\\sh.exe" : "sh";
  const dir = mkdtempSync(join(tmpdir(), "win-sign-rel-"));
  try {
    for (const d of [".github", "scripts", "station", "bin"]) mkdirSync(join(dir, d), { recursive: true });
    copyFileSync(join(ROOT, ".github", "release.sh"), join(dir, ".github", "release.sh"));
    writeFileSync(join(dir, "bin", "pnpm"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(
      join(dir, "scripts", "release.sh"),
      "#!/bin/sh\nprintf 'ARGS=%s|MAC=%s|WIN=%s\\n' \"$*\" \"${STILLFAIL_SIGN_STATION:-}\" \"${STILLFAIL_SIGN_WIN_STATION:-}\" > \"$OUT\"\n",
      { mode: 0o755 },
    );
    const binPosix =
      process.platform === "win32"
        ? join(dir, "bin")
            .replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`)
            .replace(/\\/g, "/")
        : join(dir, "bin");
    const envBase = {
      PATH: `${binPosix}:${process.platform === "win32" ? "/usr/bin:/bin" : process.env.PATH ?? "/usr/bin:/bin"}`,
      RELEASE_DIR: join(dir, "out"),
      OUT: join(dir, "res.txt"),
    };
    const run = (args, extra = {}) =>
      spawnSync(sh, [".github/release.sh", ...args], { cwd: dir, env: { ...envBase, ...extra }, encoding: "utf8" });

    // Opt-in no-op when unset on --station-other (no macOS keychain required).
    let r = run(["station", "--station-other"]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(envBase.OUT, "utf8").trim(), "ARGS=--beta --station-other|MAC=|WIN=");

    // Fail-closed on partial config or STILLFAIL_REQUIRE_WIN_SIGN=1 during --station-other.
    r = run(["station", "--station-other"], { AZURE_TRUSTED_SIGNING_ENDPOINT: "eus.codesigning.azure.net" });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /incomplete Windows signing config: AZURE_TRUSTED_SIGNING_ACCOUNT is unset/);

    r = run(["station", "--station-other"], { STILLFAIL_REQUIRE_WIN_SIGN: "1" });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /incomplete Windows signing config:/);

    const fullWin = {
      AZURE_TRUSTED_SIGNING_ENDPOINT: "eus.codesigning.azure.net",
      AZURE_TRUSTED_SIGNING_ACCOUNT: "acct",
      AZURE_TRUSTED_SIGNING_CERT_PROFILE: "prof",
      AZURE_TENANT_ID: "tid",
      AZURE_CLIENT_ID: "cid",
      AZURE_CLIENT_SECRET: "sec",
    };
    r = run(["station", "--station-other"], fullWin);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(envBase.OUT, "utf8").trim(), "ARGS=--beta --station-other|MAC=|WIN=1");

    // --station-merge only merges handoffs and signs the feed; ignores STILLFAIL_REQUIRE_WIN_SIGN and macOS keychain.
    r = run(["station", "--station-merge"], { STILLFAIL_REQUIRE_WIN_SIGN: "1" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(envBase.OUT, "utf8").trim(), "ARGS=--beta --station-merge|MAC=|WIN=");

    // --station-mac, --station-mac-sign, and --station-mac-pack only handle darwin-arm64 and ignore STILLFAIL_REQUIRE_WIN_SIGN.
    r = run(["station", "--station-mac"], {
      STILLFAIL_REQUIRE_WIN_SIGN: "1",
      MACOS_DEVELOPER_ID_KEYCHAIN_B64_1: "k",
      KEYCHAIN_PASSWORD_AFK: "p",
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(envBase.OUT, "utf8").trim(), "ARGS=--beta --station-mac|MAC=1|WIN=");

    r = run(["station", "--station-mac-sign"], {
      STILLFAIL_REQUIRE_WIN_SIGN: "1",
      MACOS_DEVELOPER_ID_KEYCHAIN_B64_1: "k",
      KEYCHAIN_PASSWORD_AFK: "p",
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(envBase.OUT, "utf8").trim(), "ARGS=--beta --station-mac-sign|MAC=1|WIN=");

    r = run(["station", "--station-mac-pack"], {
      STILLFAIL_REQUIRE_WIN_SIGN: "1",
      STILLFAIL_MAC_SIGNED_DIR: join(dir, "signed"),
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(envBase.OUT, "utf8").trim(), "ARGS=--beta --station-mac-pack|MAC=|WIN=");

    // Stable full station packs all five platforms and exports both flags.
    r = run(["--stable", "station"], {
      ...fullWin,
      MACOS_DEVELOPER_ID_KEYCHAIN_B64_1: "k",
      KEYCHAIN_PASSWORD_AFK: "p",
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(envBase.OUT, "utf8").trim(), "ARGS=|MAC=1|WIN=1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
