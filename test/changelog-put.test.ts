import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("build once, publish only the two validated changelogs without history", (t) => {
  const root = mkdtempSync(join(tmpdir(), "changelog-put-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts"));
  copyFileSync(new URL("../scripts/changelog-put.sh", import.meta.url), join(root, "scripts/changelog-put.sh"));
  const generator = join(root, "scripts/changelog.ts");
  writeFileSync(generator, 'console.log(process.argv.includes("--stable") ? "[2,3]" : "[1]")');
  writeFileSync(join(root, "scripts/release-put.sh"), 'ls -A "$1" > files && cat "$1/changelog.json" "$1/changelog-stable.json" >> files');
  const run = (...args: string[]) => spawnSync("sh", ["scripts/changelog-put.sh", ...args], {
    cwd: root, encoding: "utf8", env: { PATH: process.env.PATH, CLOUDFLARE_API_TOKEN: args[0] === "--build" ? "" : "fixture" },
  });
  const files = join(root, "files");
  const expected = "changelog-stable.json\nchangelog.json\n[1]\n[2,3]\n";
  const local = run();
  assert.equal(local.status, 0, local.stderr);
  assert.equal(readFileSync(files, "utf8"), expected);
  rmSync(files);
  const dir = join(root, "build output");
  const built = run("--build", dir);
  assert.equal(built.status, 0, built.stderr);
  assert.equal(built.stdout, "changelog: 1 entries\nchangelog-stable: 2 entries\n");
  assert.ok(!existsSync(files));
  rmSync(generator);
  writeFileSync(join(dir, "extra"), "private");
  const published = run("--from", dir);
  assert.equal(published.status, 0, published.stderr);
  assert.equal(published.stdout, built.stdout);
  assert.equal(readFileSync(files, "utf8"), expected);
  rmSync(files);
  for (const args of [["--from"], ["--build"], ["--other", dir], ["--from", dir, dir], ["--build", ""]]) {
    assert.equal(run(...args).status, 2);
  }
  const stable = join(dir, "changelog-stable.json");
  for (const bad of ["", "{", "{}", null]) {
    if (bad === null) rmSync(stable);
    else writeFileSync(stable, bad);
    assert.notEqual(run("--from", dir).status, 0);
    assert.ok(!existsSync(files));
  }
});
