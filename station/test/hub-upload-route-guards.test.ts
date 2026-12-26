import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Request } from "../src/api/request.ts";
import type { Tools } from "../src/api/admin.ts";
import { routes, savePart } from "../src/api/routes/hub.ts";

const VIEWER = { sub: "u-1", email: "a@example.test", name: "Alice", role: "member", workspace: "ws-1", device: "d-1" };

async function dispatch(tools: Tools, r: Request) {
  for (const route of routes(tools)) {
    const m = r.method === route.method ? route.pattern.exec(r.path) : null;
    if (m) return route.handle(r, m.slice(1));
  }
  throw new Error(`no route matched ${r.method} ${r.path}`);
}

test("savePart() completes zero-byte uploads cleanly and records SHA-256 for reuse", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sf-hub-empty-"));
  try {
    const first = await savePart(Buffer.alloc(0), dir, { id: "empty_upload_01", name: "empty.txt", size: 0, offset: 0 }, "en");
    assert.equal(first.have, 0);
    assert.ok(first.file, "expected assembled zero-byte file");
    assert.equal(first.file.size, 0);
    assert.equal(first.file.name, "empty.txt");
    assert.deepEqual(await readFile(first.file.path), Buffer.alloc(0));

    // Retry with same id returns the assembled file idempotently.
    const retry = await savePart(Buffer.alloc(0), dir, { id: "empty_upload_01", name: "empty.txt", size: 0, offset: 0 }, "en");
    assert.equal(retry.have, 0);
    assert.deepEqual(retry.file, first.file);

    // A second zero-byte upload with empty SHA-256 reuses cleanly via dedup.
    const emptySha = createHash("sha256").update(Buffer.alloc(0)).digest("hex");
    const reused = await savePart(Buffer.alloc(0), dir, { id: "empty_upload_02", name: "empty2.txt", size: 0, offset: 0, sha256: emptySha }, "en");
    assert.equal(reused.have, 0);
    assert.ok(reused.file);
    assert.notEqual(reused.file.path, first.file.path);
    assert.deepEqual(await readFile(reused.file.path), Buffer.alloc(0));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("savePart() scopes assembled upload ids per directory instead of leaking files across directories", async () => {
  const root = await mkdtemp(join(tmpdir(), "sf-hub-scope-"));
  const dirA = join(root, "a");
  const dirB = join(root, "b");
  try {
    const a = await savePart(Buffer.from("alpha"), dirA, { id: "shared_id_01", name: "a.txt", size: 5, offset: 0 }, "en");
    assert.ok(a.file);
    assert.ok(a.file.path.startsWith(dirA));

    const b = await savePart(Buffer.from("bravo!"), dirB, { id: "shared_id_01", name: "b.txt", size: 6, offset: 0 }, "en");
    assert.ok(b.file);
    assert.ok(b.file.path.startsWith(dirB), `expected path inside dirB, got ${b.file.path}`);
    assert.equal(b.file.size, 6);
    assert.equal((await readFile(b.file.path)).toString("utf8"), "bravo!");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("savePart() falls back to normal upload instead of throwing when cached SHA-256 clone source fails", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "sf-hub-clone-"));
  let cachedPath: string | null = null;
  try {
    const payload = Buffer.from("clone-fallback-payload");
    const sha = createHash("sha256").update(payload).digest("hex");
    const first = await savePart(payload, dir, { id: "clone_seed_01", name: "seed.txt", size: payload.length, offset: 0 }, "en");
    assert.ok(first.file);
    cachedPath = first.file.path;

    // Make the cached source unreadable while preserving its stat metadata (size + mtime)
    // so kept() hits, cloneFile() fails with EACCES, and savePart() must fall back cleanly.
    const before = await stat(cachedPath);
    await chmod(cachedPath, 0o000);
    const after = await stat(cachedPath);
    assert.equal(after.mtimeMs, before.mtimeMs);

    const probe = await savePart(Buffer.alloc(0), dir, { id: "clone_retry_01", name: "next.txt", size: payload.length, offset: 0, sha256: sha }, "en");
    assert.equal(probe.have, 0);
    assert.equal(probe.file, undefined);

    const uploaded = await savePart(payload, dir, { id: "clone_retry_01", name: "next.txt", size: payload.length, offset: 0 }, "en");
    assert.equal(uploaded.have, payload.length);
    assert.ok(uploaded.file);
    assert.deepEqual(await readFile(uploaded.file.path), payload);
  } finally {
    if (cachedPath) await chmod(cachedPath, 0o600).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});

test("savePart() clears stale incremental hash state when have > size resets a partial upload", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sf-hub-reset-"));
  try {
    // Write 4 bytes ("ABCD") of a 10-byte upload, seeding the incremental hasher with "ABCD".
    const p1 = await savePart(Buffer.from("ABCD"), dir, { id: "reset_hash_01", name: "f.bin", size: 10, offset: 0 }, "en");
    assert.equal(p1.have, 4);

    // Send a mismatched smaller size (2 < 4): must reject with 400 and delete .part + stale hasher.
    await assert.rejects(
      () => savePart(Buffer.from("XY"), dir, { id: "reset_hash_01", name: "f.bin", size: 2, offset: 0 }, "en"),
      (err: unknown) => (err as { status?: number })?.status === 400,
    );

    // Pre-seed a clean partial file outside the hasher (simulating post-reset write or leftover),
    // then complete the upload: the stale "ABCD" hasher must NOT be digested under the new file.
    await writeFile(join(dir, ".part-reset_hash_01"), Buffer.from("12"));
    const done = await savePart(Buffer.from("34"), dir, { id: "reset_hash_01", name: "f.bin", size: 4, offset: 2 }, "en");
    assert.equal(done.have, 4);
    assert.ok(done.file);
    assert.equal((await readFile(done.file.path)).toString("utf8"), "1234");

    // If stale hasher ("ABCD" + "34") had survived, its wrong SHA-256 would match a dedup probe!
    const poisonedSha = createHash("sha256").update("ABCD34").digest("hex");
    const probe = await savePart(Buffer.alloc(0), dir, { id: "reset_hash_02", name: "probe.bin", size: 4, offset: 0, sha256: poisonedSha }, "en");
    assert.equal(probe.have, 0);
    assert.equal(probe.file, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("POST /machine-sessions preserves non-200 status and avoids SyntaxError/TypeError on malformed reader replies", async () => {
  const makeTools = (answer: { status: number; body: Buffer }): Tools =>
    ({
      read: async () => ({ headers: { "content-type": "text/plain" }, ...answer }),
      store: {} as Tools["store"],
      agents: { hub: {} } as unknown as Tools["agents"],
      sessionExists: () => true,
    }) as unknown as Tools;

  const makeReq = (): Request => ({
    method: "POST",
    path: "/machine-sessions",
    query: [],
    headers: {},
    body: Buffer.from(JSON.stringify({ runtime: "claude", id: "sess-1" })),
    viewer: VIEWER,
    lang: "en",
  });

  // Non-JSON 503 error must stay 503 instead of turning into 500 SyntaxError.
  const busy = await dispatch(makeTools({ status: 503, body: Buffer.from("reader busy") }), makeReq());
  assert.equal(busy.status, 503);
  assert.deepEqual(JSON.parse((busy.body as Buffer).toString("utf8")), { error: "machine session not read" });

  // JSON `null` on 502 must stay 502 instead of throwing TypeError.
  const nullErr = await dispatch(makeTools({ status: 502, body: Buffer.from("null") }), makeReq());
  assert.equal(nullErr.status, 502);
  assert.deepEqual(JSON.parse((nullErr.body as Buffer).toString("utf8")), { error: "machine session not read" });

  // Malformed JSON or missing session on 200 must return 500 "machine session not read" cleanly.
  for (const raw of ["not-json{", "null", "{}"]) {
    const bad = await dispatch(makeTools({ status: 200, body: Buffer.from(raw) }), makeReq());
    assert.equal(bad.status, 500, `raw=${raw}`);
    assert.deepEqual(JSON.parse((bad.body as Buffer).toString("utf8")), { error: "machine session not read" });
  }
});

test("POST /uploads rejects oversized payloads with 413 before creating the uploads directory", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "sf-hub-big-"));
  const uploadsDir = join(dataDir, "uploads");
  try {
    const tools = {
      read: async () => ({ status: 404, headers: {}, body: Buffer.alloc(0) }),
      store: {} as Tools["store"],
      agents: { hub: { config: () => ({ dataDir }) } } as unknown as Tools["agents"],
      sessionExists: () => true,
    } as unknown as Tools;

    const r: Request = {
      method: "POST",
      path: "/uploads",
      query: [["name", "huge.bin"]],
      headers: {},
      body: Buffer.alloc(50 * 1024 * 1024 + 1),
      viewer: VIEWER,
      lang: "en",
    };
    const answer = await dispatch(tools, r);
    assert.equal(answer.status, 413);
    await assert.rejects(() => stat(uploadsDir), { code: "ENOENT" });
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});
