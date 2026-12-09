// A person's edit of the agents' memory from a page (PUT /memory, src/share/memory.ts `edit`): written as it was
// asked, refused where the file changed since it was read or is not one a person edits, and brought to the other
// stations of the workspace as an agent's edit is.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Admin } from "../src/api/admin.ts";
import { Refused, type Request } from "../src/api/request.ts";
import { Cloud } from "../src/cloud/state.ts";
import { editablePath, FILE_MOST, MemorySync } from "../src/share/memory.ts";

const A = "a".repeat(64);
const B = "b".repeat(64);
const NAMES: Record<string, string> = { [A]: "ccvm", [B]: "Studio" };
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");

function world() {
  const peers = [A, B].map((id) => ({ id, name: NAMES[id]! }));
  const where = { home: "w" };
  const stations = new Map<string, { data: string; home: string; sync: MemorySync }>();
  for (const id of [A, B]) {
    const cloud = Object.defineProperties(Object.create(Cloud.prototype), Object.getOwnPropertyDescriptors({
      peersCurrent: true,
      lock: null,
      get state() {
        return { station: id, name: NAMES[id], workspace: where.home, workspace_name: where.home, peers, revocations: [], joined: [] } as any;
      },
      listen() {
        return () => {};
      },
    })) as Cloud;
    const data = mkdtempSync(join(tmpdir(), "memory-edit-"));
    const home = join(data, "agent");
    mkdirSync(join(home, "skills"), { recursive: true });
    const sync = new MemorySync({
      data, cloud, agentHome: () => home, still: true, watch: () => ({ close() {}, on() {} }),
      ask: async (to, ws, request) => JSON.parse(JSON.stringify(await stations.get(to)!.sync.handle(id, request, ws))),
    });
    stations.set(id, { data, home, sync });
  }
  const done = async () => {
    for (const s of stations.values()) await s.sync.stop();
    for (const s of stations.values()) rmSync(s.data, { recursive: true, force: true });
  };
  return { a: stations.get(A)!, b: stations.get(B)!, where, done };
}

const refused = async (p: Promise<unknown>, status: number) => {
  await assert.rejects(p, (e: unknown) => e instanceof Refused && e.status === status);
};

test("a person's edit of MEMORY.md is written 0644 and reaches the other station", async () => {
  const w = world();
  try {
    writeFileSync(join(w.a.home, "MEMORY.md"), "- old line\n");
    await w.a.sync.levelNow();
    await w.b.sync.levelNow();
    assert.equal(readFileSync(join(w.b.home, "MEMORY.md"), "utf8"), "- old line\n");
    const done = await w.a.sync.edit(null, "MEMORY.md", "- old line\n- 新的一行\n", sha("- old line\n"));
    assert.deepEqual(done, { hash: sha("- old line\n- 新的一行\n"), size: Buffer.byteLength("- old line\n- 新的一行\n") });
    assert.equal(readFileSync(join(w.a.home, "MEMORY.md"), "utf8"), "- old line\n- 新的一行\n");
    assert.equal(statSync(join(w.a.home, "MEMORY.md")).mode & 0o777, 0o644);
    // (looked at by the edit itself: the next bringing level gives it, no watch needed)
    await w.a.sync.levelNow();
    assert.equal(readFileSync(join(w.b.home, "MEMORY.md"), "utf8"), "- old line\n- 新的一行\n");
  } finally {
    await w.done();
  }
});

test("a stale baseHash is refused with 409 and nothing is written; none writes over it", async () => {
  const w = world();
  try {
    writeFileSync(join(w.a.home, "MEMORY.md"), "- agent's edit\n");
    await refused(w.a.sync.edit(null, "MEMORY.md", "- mine\n", sha("- what I read\n")), 409);
    assert.equal(readFileSync(join(w.a.home, "MEMORY.md"), "utf8"), "- agent's edit\n");
    await w.a.sync.edit(null, "MEMORY.md", "- mine\n", undefined);
    assert.equal(readFileSync(join(w.a.home, "MEMORY.md"), "utf8"), "- mine\n");
    // A file not there yet: its base is the hash of nothing ("" says the same).
    rmSync(join(w.a.home, "MEMORY.md"));
    await w.a.sync.edit(null, "MEMORY.md", "- first\n", "");
    assert.equal(readFileSync(join(w.a.home, "MEMORY.md"), "utf8"), "- first\n");
    await refused(w.a.sync.edit(null, "MEMORY.md", "- again\n", ""), 409);
  } finally {
    await w.done();
  }
});

test("a skill's SKILL.md and a reference beside it are edited; what is not a person's to edit is refused", async () => {
  const w = world();
  try {
    const dir = join(w.a.home, "skills", "release");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), "---\nname: release\ndescription: how\n---\n\nbody\n");
    await w.a.sync.edit(null, "skills/release/SKILL.md", "---\nname: release\ndescription: how we ship\n---\n\nbody\n", sha("---\nname: release\ndescription: how\n---\n\nbody\n"));
    await w.a.sync.edit(null, "skills/release/checklist.md", "- tag\n", "");
    assert.equal(readFileSync(join(dir, "checklist.md"), "utf8"), "- tag\n");
    await w.a.sync.levelNow();
    assert.equal(readFileSync(join(w.b.home, "skills", "release", "checklist.md"), "utf8"), "- tag\n");
    // No such skill: 404 (a skill is not made by editing one of its files).
    await refused(w.a.sync.edit(null, "skills/nothing/SKILL.md", "x", ""), 404);
    // Paths no person edits.
    for (const p of ["PROJECTS.jsonl", "skills/release/run.sh", "skills/release/deep/a.md", "skills/.hidden/SKILL.md", "skills/../MEMORY.md", "skills/release/SKILL.conflict-ccvm.md", "skills/stillfail-chats/SKILL.md", "../MEMORY.md", "/etc/passwd", 7]) {
      assert.equal(editablePath(p), false, String(p));
      await refused(w.a.sync.edit(null, p, "x", undefined), 400);
    }
    // A borrowed skill (a link) and a link inside a skill: edited where they are kept, not here.
    const elsewhere = mkdtempSync(join(tmpdir(), "memory-edit-other-"));
    writeFileSync(join(elsewhere, "SKILL.md"), "theirs\n");
    symlinkSync(elsewhere, join(w.a.home, "skills", "borrowed"));
    await refused(w.a.sync.edit(null, "skills/borrowed/SKILL.md", "mine\n", undefined), 403);
    symlinkSync(join(elsewhere, "SKILL.md"), join(dir, "linked.md"));
    await refused(w.a.sync.edit(null, "skills/release/linked.md", "mine\n", undefined), 403);
    assert.equal(readFileSync(join(elsewhere, "SKILL.md"), "utf8"), "theirs\n");
    rmSync(elsewhere, { recursive: true, force: true });
    // A file only its owner reads stays private.
    writeFileSync(join(dir, "host.md"), "secret\n");
    chmodSync(join(dir, "host.md"), 0o600);
    await refused(w.a.sync.edit(null, "skills/release/host.md", "open\n", undefined), 403);
    assert.equal(statSync(join(dir, "host.md")).mode & 0o777, 0o600);
  } finally {
    await w.done();
  }
});

test("text past FILE_MOST bytes or not a string is refused", async () => {
  const w = world();
  try {
    await refused(w.a.sync.edit(null, "MEMORY.md", "x".repeat(FILE_MOST + 1), undefined), 413);
    // (counted in UTF-8 bytes, not characters)
    await refused(w.a.sync.edit(null, "MEMORY.md", "汉".repeat(Math.floor(FILE_MOST / 3) + 1), undefined), 413);
    await refused(w.a.sync.edit(null, "MEMORY.md", 12, undefined), 400);
    await refused(w.a.sync.edit(null, "MEMORY.md", "x", "not-a-hash"), 400);
    assert.equal(existsSync(join(w.a.home, "MEMORY.md")), false);
    await w.a.sync.edit(null, "MEMORY.md", "x".repeat(FILE_MOST), undefined);
  } finally {
    await w.done();
  }
});

/// `PUT /memory` as a member's device asks it of the admin API (`role` theirs), its status and body.
async function askMemory(memory: MemorySync, method: string, path: string, body: unknown, role = "owner", query: [string, string][] = []): Promise<{ status: number; body: any }> {
  const admin = new Admin({ names: new Map(), read: async () => "{}", data: tmpdir() } as any, { agents: { memory } as any });
  const r: Request = {
    method, path, query, headers: {}, body: body === null ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body)), lang: "en",
    viewer: { sub: "u", email: "lin@example.com", name: "Lin", role, workspace: "w", device: "d", home: true },
  };
  const answer = await admin.handle(r);
  const parts: Buffer[] = [];
  if (Buffer.isBuffer(answer.body)) parts.push(answer.body);
  else for await (const chunk of answer.body as AsyncIterable<Uint8Array>) parts.push(Buffer.from(chunk));
  const bytes = Buffer.concat(parts);
  return { status: answer.status, body: JSON.parse(bytes.toString("utf8")) };
}

async function put(memory: MemorySync, body: unknown, role = "owner"): Promise<{ status: number; body: any }> {
  return askMemory(memory, "PUT", "/memory", body, role);
}

test("PUT /memory through the admin API answers each refusal with its own status, not a 500", async () => {
  const w = world();
  try {
    const m = w.a.sync;
    writeFileSync(join(w.a.home, "MEMORY.md"), "- old\n");
    const ok = await put(m, { path: "MEMORY.md", text: "- new\n", baseHash: sha("- old\n") });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body, { ok: true, hash: sha("- new\n"), size: 6 });
    const stale = await put(m, { path: "MEMORY.md", text: "x", baseHash: sha("- old\n") });
    assert.equal(stale.status, 409);
    assert.deepEqual(stale.body, { error: "the file changed since it was read", errorCode: { key: "station.refused.memory.changed" } });
    assert.equal((await put(m, { path: "PROJECTS.jsonl", text: "x" })).status, 400);
    assert.equal((await put(m, { path: "MEMORY.md", text: "x" }, "viewer")).status, 403);
    assert.equal((await put(m, { path: "skills/none/SKILL.md", text: "x" })).status, 404);
    const large = await put(m, { path: "MEMORY.md", text: "x".repeat(FILE_MOST + 1) });
    assert.equal(large.status, 413);
    assert.deepEqual(large.body, { error: `a file of the memory is at most ${FILE_MOST} bytes`, errorCode: { key: "station.refused.memory.tooLarge", args: { most: FILE_MOST } } });
    const elsewhere = mkdtempSync(join(tmpdir(), "memory-edit-link-"));
    symlinkSync(elsewhere, join(w.a.home, "skills", "linked"));
    const linked = await put(m, { path: "skills/linked/SKILL.md", text: "x" });
    assert.equal(linked.status, 403);
    assert.deepEqual(linked.body.errorCode, { key: "station.refused.memory.linkedSkill" });
    rmSync(elsewhere, { recursive: true, force: true });
    mkdirSync(join(w.a.home, "skills", "own"));
    writeFileSync(join(w.a.home, "skills", "own", "SKILL.md"), "mine\n");
    chmodSync(join(w.a.home, "skills", "own", "SKILL.md"), 0o600);
    const own = await put(m, { path: "skills/own/SKILL.md", text: "x" });
    assert.equal(own.status, 403);
    assert.deepEqual(own.body.errorCode, { key: "station.refused.memory.privateFile" });
    // (the other refusals of the route keep text alone: the app reads `no such skill` as words)
    const none = await put(m, { path: "skills/none/SKILL.md", text: "x" });
    assert.deepEqual(none.body, { error: "no such skill" });
    assert.equal(readFileSync(join(w.a.home, "MEMORY.md"), "utf8"), "- new\n");
  } finally {
    await w.done();
  }
});

test("names are told apart as a file system that ignores case would; a private MEMORY.md stays private", async () => {
  const w = world();
  try {
    for (const p of ["skills/Stillfail-Browser/SKILL.md", "skills/STILLFAIL-CHATS/SKILL.md", "skills/foo/SKILL.CONFLICT-x.md", "skills/foo/skill.conflict-x.md", "memory.md", "Memory.md"]) {
      assert.equal(editablePath(p), false, p);
      await refused(w.a.sync.edit(null, p, "x", undefined), 400);
    }
    writeFileSync(join(w.a.home, "MEMORY.md"), "- secret\n");
    chmodSync(join(w.a.home, "MEMORY.md"), 0o600);
    await refused(w.a.sync.edit(null, "MEMORY.md", "- open\n", undefined), 403);
    assert.equal(statSync(join(w.a.home, "MEMORY.md")).mode & 0o777, 0o600);
  } finally {
    await w.done();
  }
});

test("a file with a UTF-8 byte order mark: the version a page read (without it) is the one there", async () => {
  const w = world();
  try {
    writeFileSync(join(w.a.home, "MEMORY.md"), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("- 旧\n")]));
    await w.a.sync.edit(null, "MEMORY.md", "- 新\n", sha("- 旧\n"));
    assert.equal(readFileSync(join(w.a.home, "MEMORY.md"), "utf8"), "- 新\n");
  } finally {
    await w.done();
  }
});

test("the first edit after the station's home workspace changed is written where its files now are, not moved aside", async () => {
  const w = world();
  try {
    writeFileSync(join(w.a.home, "MEMORY.md"), "- w's\n");
    await w.a.sync.levelNow();
    // (enrolled anew into another workspace: w's files are workspaces/w's now, not yet looked at there)
    w.where.home = "w2";
    await w.a.sync.edit("w", "MEMORY.md", "- w's, by hand\n", undefined);
    assert.equal(readFileSync(join(w.a.home, "workspaces", "w", "MEMORY.md"), "utf8"), "- w's, by hand\n");
    await w.a.sync.levelNow();
    assert.equal(readFileSync(join(w.a.home, "workspaces", "w", "MEMORY.md"), "utf8"), "- w's, by hand\n");
  } finally {
    await w.done();
  }
});

test("a joined workspace's MEMORY.md of nothing yet (the one the station writes) is what a page read as nothing", async () => {
  const w = world();
  try {
    await w.a.sync.edit("w9", "MEMORY.md", "- first\n", "");
    assert.equal(readFileSync(join(w.a.home, "workspaces", "w9", "MEMORY.md"), "utf8"), "- first\n");
  } finally {
    await w.done();
  }
});

test("a link where a joined workspace's files would be is refused before anything there is made or read", async () => {
  const w = world();
  try {
    const elsewhere = mkdtempSync(join(tmpdir(), "memory-edit-outer-"));
    symlinkSync(elsewhere, join(w.a.home, "workspaces"));
    await refused(w.a.sync.edit("w9", "MEMORY.md", "x", undefined), 403);
    assert.equal(existsSync(join(elsewhere, "w9")), false, "nothing made through the link");
    rmSync(elsewhere, { recursive: true, force: true });
  } finally {
    await w.done();
  }
});

test("a move of the workspace's files cut short is brought again at the next look, never skipped", async () => {
  const w = world();
  try {
    writeFileSync(join(w.a.home, "MEMORY.md"), "- w's\n");
    await w.a.sync.levelNow();
    // (enrolled anew into w2: the agents' home is w2's now, w's files there to be moved aside, the move cut short)
    w.where.home = "w2";
    mkdirSync(join(w.a.data, "share", "memory"), { recursive: true });
    writeFileSync(join(w.a.data, "share", "memory", "aside"), "in the way");
    await assert.rejects(w.a.sync.edit("w2", "skills/none/SKILL.md", "x", undefined));
    rmSync(join(w.a.data, "share", "memory", "aside"));
    await w.a.sync.edit("w2", "MEMORY.md", "- w2's\n", undefined);
    // (w's file moved aside at last, not taken for w2's: w2's file its own)
    assert.equal(readFileSync(join(w.a.home, "MEMORY.md"), "utf8"), "- w2's\n");
    const aside = join(w.a.data, "share", "memory", "aside");
    assert.ok(existsSync(aside), "moved aside");
  } finally {
    await w.done();
  }
});

test("POST /memory creates a team skill and enforces validation, 409 exists, 413 tooLarge, and 403 viewer", async () => {
  const w = world();
  try {
    const m = w.a.sync;
    const text = "---\nname: deploy-checklist\ndescription: Release checklist\n---\n\n# Deploy\n";
    const ok = await askMemory(m, "POST", "/memory", { name: "deploy-checklist", text });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body, { ok: true, path: "skills/deploy-checklist/SKILL.md", hash: sha(text), size: Buffer.byteLength(text) });
    assert.equal(readFileSync(join(w.a.home, "skills", "deploy-checklist", "SKILL.md"), "utf8"), text);
    assert.equal(statSync(join(w.a.home, "skills", "deploy-checklist", "SKILL.md")).mode & 0o777, 0o644);
    // Duplicate (exact and case-insensitive) -> 409 exists
    const dup = await askMemory(m, "POST", "/memory", { name: "deploy-checklist", text });
    assert.equal(dup.status, 409);
    assert.deepEqual(dup.body.errorCode, { key: "station.refused.memory.exists" });
    const dupCase = await askMemory(m, "POST", "/memory", { name: "Deploy-Checklist", text });
    assert.equal(dupCase.status, 409);
    assert.deepEqual(dupCase.body.errorCode, { key: "station.refused.memory.exists" });
    // Invalid / builtin / skipped names -> 400
    for (const bad of ["", "../escape", "a/b", ".hidden", "stillfail-chats", "Stillfail-Browser", "node_modules"]) {
      assert.equal((await askMemory(m, "POST", "/memory", { name: bad, text })).status, 400, bad);
    }
    // Too large -> 413
    const big = await askMemory(m, "POST", "/memory", { name: "too-big", text: "x".repeat(FILE_MOST + 1) });
    assert.equal(big.status, 413);
    assert.deepEqual(big.body.errorCode, { key: "station.refused.memory.tooLarge", args: { most: FILE_MOST } });
    // Read-only viewer -> 403
    assert.equal((await askMemory(m, "POST", "/memory", { name: "viewer-skill", text }, "viewer")).status, 403);
  } finally {
    await w.done();
  }
});

test("DELETE /memory safely deletes team skills and conflict files with guards and cross-station tombstone sync", async () => {
  const w = world();
  try {
    const m = w.a.sync;
    const skillText = "---\nname: release-notes\ndescription: Notes\n---\n\n# Release\n";
    await m.createSkill(null, "release-notes", skillText);
    await w.a.sync.levelNow();
    await w.b.sync.levelNow();
    assert.equal(readFileSync(join(w.b.home, "skills", "release-notes", "SKILL.md"), "utf8"), skillText);

    // Conflict file delete with baseHash CAS
    const conflictPath = join(w.a.home, "skills", "release-notes", "SKILL.conflict-laptop-studio.md");
    const conflictText = "---\nname: release-notes\n---\n\n# Conflict copy\n";
    writeFileSync(conflictPath, conflictText);
    const wrongHash = await askMemory(m, "DELETE", "/memory", null, "owner", [["path", "skills/release-notes/SKILL.conflict-laptop-studio.md"], ["baseHash", sha("other")]]);
    assert.equal(wrongHash.status, 409);
    assert.ok(existsSync(conflictPath), "conflict file kept on 409");
    const delConflict = await askMemory(m, "DELETE", "/memory", null, "owner", [["path", "skills/release-notes/SKILL.conflict-laptop-studio.md"], ["baseHash", sha(conflictText)]]);
    assert.equal(delConflict.status, 200);
    assert.equal(existsSync(conflictPath), false, "conflict file deleted");

    // Viewer refused 403
    assert.equal((await askMemory(m, "DELETE", "/memory", null, "viewer", [["path", "skills/release-notes"]])).status, 403);
    // Builtin / MEMORY.md / invalid path refused 400
    for (const bad of ["MEMORY.md", "skills/stillfail-chats", "skills/Stillfail-Browser", "skills/release-notes/SKILL.md", "../skills/release-notes"]) {
      assert.equal((await askMemory(m, "DELETE", "/memory", null, "owner", [["path", bad]])).status, 400, bad);
    }
    // Missing skill -> 404
    assert.equal((await askMemory(m, "DELETE", "/memory", null, "owner", [["path", "skills/no-such-skill"]])).status, 404);

    // Shared skill -> 409 sharedSkill
    writeFileSync(join(w.a.data, "config.json"), JSON.stringify({ sharedSkills: { "release-notes": { id: "sh-abc" } } }));
    const sharedRes = await askMemory(m, "DELETE", "/memory", null, "owner", [["path", "skills/release-notes"]]);
    assert.equal(sharedRes.status, 409);
    assert.deepEqual(sharedRes.body.errorCode, { key: "station.refused.memory.sharedSkill" });
    writeFileSync(join(w.a.data, "config.json"), JSON.stringify({}));

    // Private 0600 file inside skill -> 403 privateFile
    const privFile = join(w.a.home, "skills", "release-notes", "secret.key");
    writeFileSync(privFile, "secret\n");
    chmodSync(privFile, 0o600);
    const privRes = await askMemory(m, "DELETE", "/memory", null, "owner", [["path", "skills/release-notes"]]);
    assert.equal(privRes.status, 403);
    assert.deepEqual(privRes.body.errorCode, { key: "station.refused.memory.privateFile" });
    rmSync(privFile);

    // Symlink skill -> 403 linkedSkill
    const elsewhere = mkdtempSync(join(tmpdir(), "memory-del-link-"));
    symlinkSync(elsewhere, join(w.a.home, "skills", "borrowed-skill"));
    const linkRes = await askMemory(m, "DELETE", "/memory", null, "owner", [["path", "skills/borrowed-skill"]]);
    assert.equal(linkRes.status, 403);
    assert.deepEqual(linkRes.body.errorCode, { key: "station.refused.memory.linkedSkill" });
    rmSync(elsewhere, { recursive: true, force: true });

    // Delete skill and verify cross-station tombstone sync removes it on station B without reviving
    const delSkill = await askMemory(m, "DELETE", "/memory", null, "owner", [["path", "skills/release-notes"]]);
    assert.equal(delSkill.status, 200);
    assert.equal(existsSync(join(w.a.home, "skills", "release-notes")), false);
    await w.a.sync.levelNow();
    await w.b.sync.levelNow();
    assert.equal(existsSync(join(w.b.home, "skills", "release-notes", "SKILL.md")), false, "tombstone removed skill on peer");
    // Sync again in reverse direction: deleted skill must NOT revive
    await w.b.sync.levelNow();
    await w.a.sync.levelNow();
    assert.equal(existsSync(join(w.a.home, "skills", "release-notes", "SKILL.md")), false, "deleted skill did not revive");
  } finally {
    await w.done();
  }
});

test("PUT /memory with resolveConflict atomically updates SKILL.md and deletes conflict copy (409 preserves conflict)", async () => {
  const w = world();
  try {
    const m = w.a.sync;
    const orig = "---\nname: deploy-checklist\n---\n\n- step 1\n";
    const conflict = "---\nname: deploy-checklist\n---\n\n- step 1\n- step 2 from laptop\n";
    await m.createSkill(null, "deploy-checklist", orig);
    const conflictPath = join(w.a.home, "skills", "deploy-checklist", "SKILL.conflict-laptop-studio.md");
    writeFileSync(conflictPath, conflict);

    // Invalid resolveConflict (different skill or non-conflict file) -> 400
    assert.equal((await put(m, { path: "skills/deploy-checklist/SKILL.md", text: conflict, resolveConflict: "skills/other/SKILL.conflict-x.md" })).status, 400);
    assert.equal((await put(m, { path: "skills/deploy-checklist/SKILL.md", text: conflict, resolveConflict: "skills/deploy-checklist/notes.md" })).status, 400);

    // Stale baseHash -> 409, conflict file MUST NOT be deleted
    const stale = await put(m, {
      path: "skills/deploy-checklist/SKILL.md",
      text: conflict,
      baseHash: sha("wrong"),
      resolveConflict: "skills/deploy-checklist/SKILL.conflict-laptop-studio.md",
    });
    assert.equal(stale.status, 409);
    assert.ok(existsSync(conflictPath), "conflict file preserved on 409");

    // Valid baseHash -> 200, SKILL.md updated AND conflict file deleted
    const ok = await put(m, {
      path: "skills/deploy-checklist/SKILL.md",
      text: conflict,
      baseHash: sha(orig),
      resolveConflict: "skills/deploy-checklist/SKILL.conflict-laptop-studio.md",
    });
    assert.equal(ok.status, 200);
    assert.equal(readFileSync(join(w.a.home, "skills", "deploy-checklist", "SKILL.md"), "utf8"), conflict);
    assert.equal(existsSync(conflictPath), false, "conflict file deleted atomically");

    // Idempotent when conflict file is already gone (ENOENT)
    const merged = "---\nname: deploy-checklist\n---\n\n- step 1\n- step 2\n- step 3\n";
    const okAgain = await put(m, {
      path: "skills/deploy-checklist/SKILL.md",
      text: merged,
      baseHash: sha(conflict),
      resolveConflict: "skills/deploy-checklist/SKILL.conflict-laptop-studio.md",
    });
    assert.equal(okAgain.status, 200);
    assert.equal(readFileSync(join(w.a.home, "skills", "deploy-checklist", "SKILL.md"), "utf8"), merged);
  } finally {
    await w.done();
  }
});
