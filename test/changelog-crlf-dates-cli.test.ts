import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { lastBase, readMessage, readRelease, refused } from "../scripts/changelog.ts";

const script = fileURLToPath(new URL("../scripts/changelog.ts", import.meta.url));

test("readMessage extracts trailers and folded lines from CRLF commit messages", () => {
  const crlf = [
    "fix(web): preserve CRLF trailers (#9999)",
    "",
    "Body paragraph explaining why.",
    "",
    "Changelog: 修复：支持 Windows 换行符",
    "  并合并折行说明",
    "Fixes: FB-42",
    "Changelog-parts: web, desktop",
    "Changelog-channel: beta",
    "",
    "Co-Authored-By: Test <test@example.com>",
    "",
  ].join("\r\n");

  assert.deepEqual(readMessage(crlf), {
    text: ["修复：支持 Windows 换行符 并合并折行说明"],
    fixes: [42],
    parts: ["web", "desktop"],
    channel: ["beta"],
  });
});

test("readRelease and lastBase handle CRLF release notes and reject invalid calendar dates", () => {
  const crlfNote = [
    "---",
    "version: 1450",
    "base: 1420",
    "date: 2026-02-28",
    "parts: web, station",
    "---",
    "",
    "## 修复",
    "- 修复 CRLF 发布说明解析",
    "",
  ].join("\r\n");

  const entry = readRelease(crlfNote, "0.1.1450.md");
  assert.equal(entry.version, 1450);
  assert.deepEqual(entry.parts, ["station", "web"]);
  assert.deepEqual(entry.text, ["修复 CRLF 发布说明解析"]);
  assert.equal(entry.at, Math.round(Date.parse("2026-02-28T12:00:00+08:00") / 1000));

  const root = mkdtempSync(join(tmpdir(), "changelog-crlf-base-"));
  try {
    mkdirSync(join(root, "docs/releases"), { recursive: true });
    writeFileSync(join(root, "docs/releases/0.1.1450.md"), crlfNote);
    assert.equal(lastBase(root), 1420);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  for (const badDate of ["2026-13-45", "2026-02-30", "2026-02-29", "2026-04-31"]) {
    const badNote = `---\nversion: 1451\ndate: ${badDate}\nparts: web\n---\n- 一条改动\n`;
    assert.throws(() => readRelease(badNote, "bad.md"), /date/i, `expected ${badDate} to be rejected`);
  }
});

test("refused rejects combining none with concrete release parts in Changelog-parts", () => {
  const mixed = "fix(web): demo\n\nChangelog: 修复：演示\nChangelog-parts: none, web\n";
  const errs = refused(mixed);
  assert.equal(errs.length, 1, `expected refusal for mixed none+web, got ${JSON.stringify(errs)}`);
  assert.match(errs[0]!, /none/);
});

test("CLI rejects missing --refuse target, unknown flags, and extra arguments with exit 2", () => {
  for (const args of [["--refuse"], ["--unknown"], ["--stable", "HEAD", "extra"], ["HEAD", "extra"]]) {
    const res = spawnSync(process.execPath, [script, ...args], {
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.equal(res.status, 2, `expected exit 2 for args ${JSON.stringify(args)}, got ${res.status} (stderr: ${res.stderr})`);
    assert.match(res.stderr, /usage:/i);
  }
});
