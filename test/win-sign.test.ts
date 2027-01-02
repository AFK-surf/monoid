import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { checkWinPrograms, listWinPrograms, peOf } from "../scripts/native.ts";

const ROOT = resolve(import.meta.dirname, "..");
const SH = process.platform === "win32" ? "C:\\Program Files\\Git\\bin\\sh.exe" : "sh";

/** Build a minimal valid WIN_CERTIFICATE entry (default: valid PKCS#7 SignedData with DER SEQUENCE 0x30). */
function makeWinCert({
  payload = Buffer.from([0x30, 0x82, 0x00, 0x04, 0x06, 0x02, 0x01, 0x00]),
  dwLength,
  wRevision = 0x0200,
  wCertType = 0x0002,
}: {
  payload?: Buffer;
  dwLength?: number;
  wRevision?: number;
  wCertType?: number;
} = {}): Buffer {
  const len = dwLength ?? 8 + payload.length;
  const padded = (Math.max(8, 8 + payload.length) + 7) & ~7;
  const out = Buffer.alloc(padded);
  out.writeUInt32LE(len, 0);
  out.writeUInt16LE(wRevision, 4);
  out.writeUInt16LE(wCertType, 6);
  payload.copy(out, 8);
  return out;
}

/** Build a minimal valid PE32+ image (machine 0x8664 = win32-x64) with one section and optional certificate table. */
function makeMinimalPe({
  machine = 0x8664,
  numDirs = 16,
  secOff,
  secSize,
  certTable,
  truncateBy = 0,
}: {
  machine?: number;
  numDirs?: number;
  secOff?: number;
  secSize?: number;
  certTable?: Buffer;
  truncateBy?: number;
} = {}) {
  const peOff = 0x40;
  const optOff = peOff + 24;
  const dirsOff = optOff + 112; // PE32+ optional header fixed part = 112 bytes
  const optSize = 112 + numDirs * 8;
  const sectionAt = optOff + optSize;
  const rawPtr = 0x200;
  const rawSize = 0x100;
  const baseLen = rawPtr + rawSize; // 0x300 (8-byte aligned, after headers and section raw data)
  const effectiveSecOff = secOff ?? (certTable ? baseLen : 0);
  const effectiveSecSize = secSize ?? (certTable ? certTable.length : 0);
  const totalLen = Math.max(baseLen, certTable ? effectiveSecOff + certTable.length : baseLen) - truncateBy;
  const buf = Buffer.alloc(totalLen);
  buf.writeUInt16LE(0x5a4d, 0); // "MZ"
  buf.writeUInt32LE(peOff, 0x3c);
  buf.writeUInt32LE(0x4550, peOff); // "PE\0\0"
  buf.writeUInt16LE(machine, peOff + 4);
  buf.writeUInt16LE(1, peOff + 6); // 1 section
  buf.writeUInt16LE(optSize, peOff + 20);
  buf.writeUInt16LE(0x20b, optOff); // PE32+
  buf.writeUInt32LE(rawPtr, optOff + 60); // SizeOfHeaders
  buf.writeUInt32LE(numDirs, optOff + 108); // NumberOfRvaAndSizes
  if (numDirs > 4) {
    buf.writeUInt32LE(effectiveSecOff, dirsOff + 32); // IMAGE_DIRECTORY_ENTRY_SECURITY offset (raw file offset)
    buf.writeUInt32LE(effectiveSecSize, dirsOff + 36); // IMAGE_DIRECTORY_ENTRY_SECURITY size
  }
  buf.write(".text", sectionAt, "latin1");
  buf.writeUInt32LE(rawSize, sectionAt + 8);
  buf.writeUInt32LE(0x1000, sectionAt + 12);
  buf.writeUInt32LE(rawSize, sectionAt + 16);
  buf.writeUInt32LE(rawPtr, sectionAt + 20);
  if (certTable && effectiveSecOff >= 0 && effectiveSecOff < totalLen) {
    certTable.copy(buf, effectiveSecOff, 0, Math.min(certTable.length, totalLen - effectiveSecOff));
  }
  return { buf, baseLen };
}

test("peOf validates Authenticode WIN_CERTIFICATE structure, alignment, and non-overlap", () => {
  const unsigned = makeMinimalPe();
  assert.deepEqual(peOf(unsigned.buf), { machine: 0x8664, imports: [], signed: false });

  // Valid PKCS#7 SignedData certificate table after section raw data, 8-byte aligned.
  const validCert = makeWinCert();
  const signed = makeMinimalPe({ certTable: validCert });
  assert.deepEqual(peOf(signed.buf), { machine: 0x8664, imports: [], signed: true });

  // Multiple WIN_CERTIFICATE entries (8-byte padded): non-PKCS#7 followed by PKCS#7.
  const multi = Buffer.concat([
    makeWinCert({ wCertType: 0x0001, payload: Buffer.from([1, 2, 3]) }), // dwLength=11 -> padded to 16
    makeWinCert({ wRevision: 0x0100, wCertType: 0x0002 }),
  ]);
  assert.equal(peOf(makeMinimalPe({ certTable: multi }).buf)?.signed, true);

  // All-zero certificate buffer must be rejected.
  const allZero = makeMinimalPe({ certTable: Buffer.alloc(64) });
  assert.equal(peOf(allZero.buf)?.signed, false);

  // Certificate overlapping section raw data must be rejected.
  const overlapping = makeMinimalPe({ secOff: 0x280, certTable: validCert });
  assert.equal(peOf(overlapping.buf)?.signed, false);

  // Non-8-byte aligned certificate offset must be rejected.
  const unaligned = makeMinimalPe({ secOff: 0x304, certTable: validCert });
  assert.equal(peOf(unaligned.buf)?.signed, false);

  // Out-of-bounds / truncated certificate table must be rejected.
  const truncated = makeMinimalPe({ certTable: validCert, truncateBy: 4 });
  assert.equal(peOf(truncated.buf)?.signed, false);

  // Invalid wRevision must be rejected.
  const badRev = makeMinimalPe({ certTable: makeWinCert({ wRevision: 0x0300 }) });
  assert.equal(peOf(badRev.buf)?.signed, false);

  // Non-PKCS#7 wCertificateType alone must be rejected.
  const nonPkcs7 = makeMinimalPe({ certTable: makeWinCert({ wCertType: 0x0001 }) });
  assert.equal(peOf(nonPkcs7.buf)?.signed, false);

  // PKCS#7 payload lacking DER SEQUENCE tag (0x30) must be rejected.
  const badDer = makeMinimalPe({ certTable: makeWinCert({ payload: Buffer.from([0x00, 0x01, 0x02, 0x03]) }) });
  assert.equal(peOf(badDer.buf)?.signed, false);

  // dwLength exceeding secSize must be rejected.
  const overlong = makeMinimalPe({ certTable: makeWinCert({ dwLength: 64 }) });
  assert.equal(peOf(overlong.buf)?.signed, false);

  // Trailing unparsed bytes or non-8-byte padded secSize must be rejected.
  const trailingBytes = makeMinimalPe({ certTable: Buffer.concat([validCert, Buffer.alloc(4)]) });
  assert.equal(peOf(trailingBytes.buf)?.signed, false);
  const unpaddedEntry = makeMinimalPe({ certTable: makeWinCert({ payload: Buffer.from([0x30, 0x02, 0x05, 0x00]) }).subarray(0, 12) });
  assert.equal(peOf(unpaddedEntry.buf)?.signed, false);

  // Fewer than 5 data directories cannot hold a security table.
  const shortDirs = makeMinimalPe({ numDirs: 2 });
  assert.equal(peOf(shortDirs.buf)?.signed, false);
});

test("checkWinPrograms enforces --signed on directories and single files, and sign-win passes paths safely", () => {
  const dir = mkdtempSync(join(tmpdir(), "win-sign-pe-"));
  try {
    const unsigned = makeMinimalPe();
    const signed = makeMinimalPe({ certTable: makeWinCert() });
    const sub = join(dir, "sub dir");
    mkdirSync(sub, { recursive: true });
    const cliPath = join(dir, "stillfail-cli.exe");
    const jobPath = join(sub, "stillfail job [1].exe");

    writeFileSync(cliPath, unsigned.buf);
    writeFileSync(jobPath, signed.buf);

    // Without requireSigned, both pass and report signed/unsigned status.
    const lines = checkWinPrograms(dir, "win32-x64", [], false);
    assert.ok(lines.some((l) => l.includes("stillfail-cli.exe") && l.includes("unsigned")));
    assert.ok(lines.some((l) => l.includes("stillfail job [1].exe") && l.includes("signed")));

    // Single-file checkWinPrograms works (used for standalone rescue binaries).
    assert.equal(checkWinPrograms(jobPath, "win32-x64", [], true).length, 1);
    assert.throws(() => checkWinPrograms(cliPath, "win32-x64", [], true), /stillfail-cli\.exe: missing Authenticode signature/);

    // With requireSigned on directory, unsigned PE fails closed.
    assert.throws(
      () => checkWinPrograms(dir, "win32-x64", [], true),
      /stillfail-cli\.exe: missing Authenticode signature/,
    );

    // `native.ts sign-win` uses the exact same listWinPrograms() discovery and passes paths with spaces/brackets intact.
    const rec = join(dir, "signed-paths.nul");
    const shDir = process.platform === "win32" ? "C:\\Program Files\\Git\\bin;" : "";
    const r = spawnSync(
      process.execPath,
      [join(ROOT, "scripts", "native.ts"), "sign-win", dir, join(ROOT, ".github", "sign-station-win.sh")],
      { env: { ...process.env, PATH: `${shDir}${process.env.PATH ?? ""}`, STILLFAIL_SIGN_WIN_RECORD: rec }, encoding: "utf8" },
    );
    assert.equal(r.status, 0, r.stderr);
    const recorded = readFileSync(rec, "utf8").split("\0").filter(Boolean);
    assert.deepEqual(recorded, listWinPrograms(dir));

    // Once all PEs carry valid Authenticode PKCS#7 tables, requireSigned passes.
    writeFileSync(cliPath, signed.buf);
    const signedLines = checkWinPrograms(dir, "win32-x64", [], true);
    assert.equal(signedLines.length, 2);
    assert.ok(signedLines.every((l) => l.includes(", signed")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sign-station-win.sh records targets in dry-run, fails closed without Azure env, and verifies JSIGN_JAR sha256", () => {
  const script = join(ROOT, ".github", "sign-station-win.sh");
  const dir = mkdtempSync(join(tmpdir(), "win-sign-sh-"));
  try {
    const rec = join(dir, "recorded.nul");
    const r1 = spawnSync(SH, [script, "a/stillfail-cli.exe", "b/stillfail job.exe"], {
      env: { PATH: process.env.PATH ?? "", STILLFAIL_SIGN_WIN_RECORD: rec },
      encoding: "utf8",
    });
    assert.equal(r1.status, 0, r1.stderr);
    const recorded = readFileSync(rec, "utf8").split("\0").filter(Boolean);
    assert.deepEqual(recorded, ["a/stillfail-cli.exe", "b/stillfail job.exe"]);

    const r2 = spawnSync(SH, [script, "a/stillfail-cli.exe"], {
      env: { PATH: process.env.PATH ?? "" },
      encoding: "utf8",
    });
    assert.notEqual(r2.status, 0);
    assert.match(r2.stderr, /missing required environment variable\(s\):/);
    assert.match(r2.stderr, /AZURE_TRUSTED_SIGNING_ENDPOINT/);
    assert.match(r2.stderr, /AZURE_CLIENT_SECRET/);

    // Unverified JSIGN_JAR must be rejected by jsign.sh's SHA-256 check (never executed directly).
    const fakeBin = join(dir, "bin");
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(join(fakeBin, "java"), "#!/bin/sh\necho SHOULD_NOT_RUN >&2\nexit 99\n", { mode: 0o755 });
    const fakeJar = join(dir, "tampered.jar");
    writeFileSync(fakeJar, "not jsign 7.7");
    const binPosix =
      process.platform === "win32"
        ? fakeBin.replace(/^([A-Za-z]):/, (_, d: string) => `/${d.toLowerCase()}`).replace(/\\/g, "/")
        : fakeBin;
    const r3 = spawnSync(SH, [script, "a/stillfail-cli.exe"], {
      env: {
        PATH: `${binPosix}:${process.platform === "win32" ? "/usr/bin:/bin" : process.env.PATH ?? "/usr/bin:/bin"}`,
        AZURE_TRUSTED_SIGNING_ENDPOINT: "eus.codesigning.azure.net",
        AZURE_TRUSTED_SIGNING_ACCOUNT: "acct",
        AZURE_TRUSTED_SIGNING_CERT_PROFILE: "prof",
        AZURE_TENANT_ID: "tid",
        AZURE_CLIENT_ID: "cid",
        AZURE_CLIENT_SECRET: "sec",
        JSIGN_JAR: fakeJar,
      },
      encoding: "utf8",
    });
    assert.notEqual(r3.status, 0);
    assert.match(r3.stderr, /jsign\.sh: STILLFAIL_JSIGN_JAR is not the pinned jsign-7\.7\.jar/);
    assert.doesNotMatch(r3.stderr, /SHOULD_NOT_RUN/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("release.sh enforces Windows signing, rejects STILLFAIL_SIGN_WIN_RECORD, and strips Azure creds from pnpm install", () => {
  const dir = mkdtempSync(join(tmpdir(), "win-sign-rel-"));
  try {
    for (const d of [".github", "scripts", "station", "bin"]) mkdirSync(join(dir, d), { recursive: true });
    copyFileSync(join(ROOT, ".github", "release.sh"), join(dir, ".github", "release.sh"));
    writeFileSync(
      join(dir, "bin", "pnpm"),
      "#!/bin/sh\nprintf 'PNPM_AZURE=%s,%s,%s\\n' \"${AZURE_TENANT_ID:-}\" \"${AZURE_CLIENT_ID:-}\" \"${AZURE_CLIENT_SECRET:-}\" > \"$PNPM_OUT\"\n",
      { mode: 0o755 },
    );
    writeFileSync(
      join(dir, "scripts", "release.sh"),
      "#!/bin/sh\nprintf 'ARGS=%s|MAC=%s|WIN=%s\\n' \"$*\" \"${STILLFAIL_SIGN_STATION:-}\" \"${STILLFAIL_SIGN_WIN_STATION:-}\" > \"$OUT\"\n",
      { mode: 0o755 },
    );
    const binPosix =
      process.platform === "win32"
        ? join(dir, "bin")
            .replace(/^([A-Za-z]):/, (_, d: string) => `/${d.toLowerCase()}`)
            .replace(/\\/g, "/")
        : join(dir, "bin");
    const envBase = {
      PATH: `${binPosix}:${process.platform === "win32" ? "/usr/bin:/bin" : process.env.PATH ?? "/usr/bin:/bin"}`,
      RELEASE_DIR: join(dir, "out"),
      OUT: join(dir, "res.txt"),
      PNPM_OUT: join(dir, "pnpm.txt"),
    };
    const run = (args: string[], extra: Record<string, string> = {}) =>
      spawnSync(SH, [".github/release.sh", ...args], { cwd: dir, env: { ...envBase, ...extra }, encoding: "utf8" });

    // Opt-in no-op when unset on --station-other (no macOS keychain required).
    let r = run(["station", "--station-other"]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(envBase.OUT, "utf8").trim(), "ARGS=--beta --station-other|MAC=|WIN=");

    // Dry-run recorder must never be allowed in real release.sh runs.
    r = run(["station", "--station-other"], { STILLFAIL_SIGN_WIN_RECORD: join(dir, "rec") });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /STILLFAIL_SIGN_WIN_RECORD is test-only and forbidden/);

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
    // Azure credentials must be stripped from pnpm install.
    assert.equal(readFileSync(envBase.PNPM_OUT, "utf8").trim(), "PNPM_AZURE=,,");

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
