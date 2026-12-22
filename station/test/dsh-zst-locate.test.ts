import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { transcriptPath } from "./reference/transcript-paths.ts";

const put = (path: string, body = "") => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, body);
};

test("dsh transcript lookup discovers packed .jsonl.zst by logical .jsonl path", () => {
  const home = mkdtempSync(join(tmpdir(), "dsh-zst-locate-"));
  try {
    const dir = join(home, "dsh-sessions", "-w", "sid-1");
    put(join(dir, "session.lock"));
    put(join(dir, "session.v4.jsonl.archive-lock"));
    put(join(dir, "session.v4.jsonl.zst"));
    assert.equal(transcriptPath("dsh", home, "sid-1"), join(dir, "session.v4.jsonl"));

    // Higher packed version wins over lower plain version.
    const dir2 = join(home, "dsh-sessions", "-w", "sid-2");
    put(join(dir2, "session.v3.jsonl"));
    put(join(dir2, "session.v4.jsonl.zst"));
    assert.equal(transcriptPath("dsh", home, "sid-2"), join(dir2, "session.v4.jsonl"));

    // Multi-digit numeric ordering across plain and packed entries.
    const dir3 = join(home, "dsh-sessions", "-w", "sid-3");
    put(join(dir3, "session.v9.jsonl"));
    put(join(dir3, "session.v10.jsonl.zst"));
    assert.equal(transcriptPath("dsh", home, "sid-3"), join(dir3, "session.v10.jsonl"));

    // Plain entry wins ties against packed entry of the same numeric version.
    const dir4 = join(home, "dsh-sessions", "-w", "sid-4");
    put(join(dir4, "session.v10.jsonl.zst"));
    put(join(dir4, "session.v010.jsonl"));
    assert.equal(transcriptPath("dsh", home, "sid-4"), join(dir4, "session.v010.jsonl"));

    // Non-transcript files are ignored.
    const dir5 = join(home, "dsh-sessions", "-w", "sid-5");
    put(join(dir5, "session.lock"));
    put(join(dir5, "session.vx.jsonl.zst"));
    put(join(dir5, "session.v.jsonl.zst"));
    put(join(dir5, "session.v4.jsonl.zst.tmp"));
    put(join(dir5, "session.v4.jsonl.archive-lock"));
    put(join(dir5, "session.v4.jsonl.restoring"));
    put(join(dir5, "session.v4.evil.jsonl"));
    assert.equal(transcriptPath("dsh", home, "sid-5"), null);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
