// station/test/support holds what tests outside station/ (the Pion station's, the core's, the rules') take of the
// TypeScript station: it stands without station/src, which goes with the Node station, so nothing here may import it,
// and none of those tests may reach one of these modules by its old place there.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import { test } from "node:test";

const root = resolve(import.meta.dirname, "../..");
const support = "station/test/support/";
const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 }).split("\0").filter((line) => line !== "");
const files = git("ls-files", "-z", "--", support);

test("station/test/support imports only itself, shared/ and packages", () => {
  assert.ok(files.length > 0);
  const wrong: string[] = [];
  for (const file of files) {
    for (const m of readFileSync(join(root, file), "utf8").matchAll(/(?:\bfrom|\bimport\s*\(|\bimport)\s*["'](\.[^"']+)["']/g)) {
      const to = posix.join(posix.dirname(file), m[1]!);
      if (!to.startsWith(support) && !to.startsWith("shared/")) wrong.push(`${file} imports ${to}`);
    }
  }
  assert.deepEqual(wrong, []);
});

test("tests outside station/ take these modules from station/test/support", () => {
  const old = files.map((file) => file.replace(support, "station/src/"));
  // (git grep ends 1 where nothing matches: --untracked is not asked, the index is what is committed)
  let found: string[] = [];
  try {
    found = git("grep", "-lzF", ...old.flatMap((path) => [`-e`, `/${path}"`]), "--", "*.ts", "*.mjs", "*.js", ":(exclude)station/");
  } catch (error) {
    if ((error as { status?: number }).status !== 1) throw error;
  }
  assert.deepEqual(found, []);
});
