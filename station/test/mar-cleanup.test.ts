import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeMarSession } from "../src/read/mar-files.ts";

test("MAR deletes only exclusive sessions including locks and interrupted compression", async () => {
  const data = await realpath(await mkdtemp(join(tmpdir(), "mar-cleanup-")));
  const id = "01M9MM82A0MM7RNDKB8F4FM54C";
  const root = join(data, "transcripts", "mar", id);
  const path = join(root, "segments", "0000000000000148.jsonl");
  try {
    await mkdir(join(root, "segments"), { recursive: true });
    await mkdir(join(root, "artifacts"));
    await writeFile(path, "");
    await writeFile(path + ".zst.tmp", "");
    await writeFile(join(root, ".session.lock"), "");
    await removeMarSession(data, id, () => true);
    assert.ok((await stat(path)).isFile());
    await removeMarSession(data, id, () => false);
    await assert.rejects(stat(root), { code: "ENOENT" });
    await mkdir(join(data, "other"));
    await writeFile(join(data, "other", ".session.lock"), "");
    await symlink(join(data, "other"), root);
    await removeMarSession(data, id, () => false);
    assert.ok((await stat(join(data, "other", ".session.lock"))).isFile());
  } finally { await rm(data, { recursive: true, force: true }); }
});
