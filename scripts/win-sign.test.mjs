import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
