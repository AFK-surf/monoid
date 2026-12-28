import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { serializeConfig } from "miniflare";

test("large workerd configs match the unpatched Miniflare 5.20260907.0-alpha wire bytes", () => {
  const v8Flags = Array.from({ length: 2049 }, (_, index) => `--flag-${index}=${"x".repeat(index % 257)}`);
  const bytes = serializeConfig({ v8Flags });
  assert.equal(bytes.length, 310560);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), "c56bb82f3a10036dde717544e71dc7fd4418dc47a2b4c35f7ca506dbbad3e670");
});
