import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { FILE, blobId, patchOf } from "../src/jobs/dirsync.ts";

function item(path: string, before: string, after: string | null) {
  return {
    path,
    old: blobId(Buffer.from(before)),
    mode: FILE,
    after: after === null ? null : Buffer.from(after),
    afterMode: null,
  };
}

describe("dirsync patchOf", () => {
  test("includes modified and deleted files matching .gitignore in items", async () => {
    const root = mkdtempSync(join(tmpdir(), "dirsync-patch-ignore-"));
    const dir = join(root, "dir");
    const scratch = join(root, "scratch");
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, ".gitignore"), "*.log\n");
      writeFileSync(join(dir, "app.log"), "old\n");
      writeFileSync(join(dir, "gone.log"), "drop\n");

      const made = await patchOf(dir, "", scratch, [
        item(".gitignore", "*.log\n", "*.log\n*.bak\n"),
        item("app.log", "old\n", "new\n"),
        item("gone.log", "drop\n", null),
      ]);

      assert.ok(made !== null, "expected patch result");
      assert.deepEqual(made.missing, []);
      assert.ok(!existsSync(scratch), "scratch tree must be removed");
      assert.ok(made.patch.includes("diff --git a/.gitignore b/.gitignore") && made.patch.includes("+*.bak\n"), made.patch);
      assert.ok(made.patch.includes("diff --git a/app.log b/app.log") && made.patch.includes("-old\n+new\n"), made.patch);
      assert.ok(made.patch.includes("diff --git a/gone.log b/gone.log") && made.patch.includes("deleted file mode") && made.patch.includes("-drop\n"), made.patch);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("includes files matched by global core.excludesFile", async () => {
    const root = mkdtempSync(join(tmpdir(), "dirsync-patch-global-ignore-"));
    const dir = join(root, "dir");
    const scratch = join(root, "scratch");
    const ignoreFile = join(root, "global.ignore");
    const cfgFile = join(root, "gitconfig");
    const prev = process.env.GIT_CONFIG_GLOBAL;
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(ignoreFile, "*.tmp\n");
      writeFileSync(cfgFile, `[core]\n\texcludesFile = ${ignoreFile.replaceAll("\\", "/")}\n`);
      writeFileSync(join(dir, "out.tmp"), "before\n");

      process.env.GIT_CONFIG_GLOBAL = cfgFile;
      const made = await patchOf(dir, "", scratch, [item("out.tmp", "before\n", "after\n")]);

      assert.ok(made !== null, "expected patch result");
      assert.deepEqual(made.missing, []);
      assert.ok(!existsSync(scratch), "scratch tree must be removed");
      assert.ok(made.patch.includes("diff --git a/out.tmp b/out.tmp") && made.patch.includes("-before\n+after\n"), made.patch);
    } finally {
      if (prev === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = prev;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rejects and removes scratch when git add fails", async () => {
    const root = mkdtempSync(join(tmpdir(), "dirsync-patch-add-fail-"));
    const dir = join(root, "dir");
    const scratch = join(root, "scratch");
    try {
      mkdirSync(dir, { recursive: true });
      mkdirSync(join(scratch, ".git"), { recursive: true });
      writeFileSync(join(dir, "f.txt"), "before\n");
      writeFileSync(join(scratch, ".git", "index.lock"), "locked\n");

      await assert.rejects(() => patchOf(dir, "", scratch, [item("f.txt", "before\n", "after\n")]));
      assert.ok(!existsSync(scratch), "scratch tree must be removed when git add fails");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
