import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { withBytes } from "../src/mesh/bus.ts";
import { openVerifiedFile } from "../src/replica/verified-file.ts";
import { FolderPlace } from "../src/replica/places.ts";
import { Copies } from "../src/replica/copies.ts";
import { rebuildGits, planRetireCarry } from "../src/replica/retire.ts";
import { Handover } from "../src/replica/handover.ts";
import { Store } from "../src/store/store.ts";

async function* oneBytes(buf: Buffer): AsyncIterable<Buffer> { yield buf; }

const cleanups: string[] = [];
after(() => {
  for (const d of cleanups.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(d);
  return d;
}
const sha256 = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const HOME = "ws-home";
const ORIGIN = "a".repeat(64);
const NOW = 1_760_000_000_000;

describe("Node replica hardening (Astra P1-1..P1-7 + P2-3)", () => {
  test("Astra P1-2: openVerifiedFile yields 0 bytes to peer on SHA-256 mismatch", async () => {
    const dir = tempDir("vf-p12-");
    const file = join(dir, "blob.bin");
    writeFileSync(file, "SENSITIVE-TAMPERED-PAYLOAD");
    const wrongHash = sha256("EXPECTED-DIFFERENT");
    await assert.rejects(() => openVerifiedFile(file, wrongHash), /mismatch/i);

    // Valid hash streams full bytes from offset 0
    const good = Buffer.from("VERIFIED-OK-DATA");
    writeFileSync(file, good);
    const vf = await openVerifiedFile(file, sha256(good));
    const chunks: Buffer[] = [];
    try {
      for await (const c of vf.stream()) chunks.push(Buffer.from(c));
    } finally {
      await vf.close();
    }
    assert.equal(Buffer.concat(chunks).toString("utf8"), good.toString("utf8"));
  });

  test("Astra P1-3: FolderPlace.putFileFrom rejects tampered CAS upload without publishing", async () => {
    const dir = tempDir("fp-p13-");
    const place = new FolderPlace(dir);
    const expectedHash = sha256("REAL-CONTENT");
    await assert.rejects(
      () => place.putFileFrom(HOME, ORIGIN, expectedHash, oneBytes(Buffer.from("TAMPERED-CONTENT"))),
      /mismatch/i,
    );
    assert.equal(existsSync(join(dir, HOME, ORIGIN, "files", expectedHash)), false);
    await place.putFileFrom(HOME, ORIGIN, expectedHash, oneBytes(Buffer.from("REAL-CONTENT")));
    assert.equal(readFileSync(join(dir, HOME, ORIGIN, "files", expectedHash), "utf8"), "REAL-CONTENT");
  });

  test("Astra P1-4: Copies.restore skips 404/ENOENT single chat attachment and restores remaining chat", async () => {
    const d = tempDir("cp-p14-");
    const gen = "100-aaaaaaaa";
    const good = Buffer.from("GOOD-ATT");
    const goodH = sha256(good);
    const missingH = sha256("MISSING-ATT");
    const bBytes = zstdCompressSync(Buffer.from(`${JSON.stringify({ v: 1, gen, from: 1, to: 1, made: NOW })}\n`));
    const bName = `0000000001-0000000001-${sha256(bBytes).slice(0, 8)}.ndjson.zst`;
    const validHead = { v: 1, origin: ORIGIN, workspace: HOME, name: "o", gen, to: 1, dataDir: "/old", batches: [bName], files: { [goodH]: good.length, [missingH]: 11 }, runs: [] };
    const copies = new Copies({
      data: d, here: () => "b".repeat(64),
      ask: async (_p: string, req: any) => {
        if (req.method === "replica.held") return withBytes({}, oneBytes(Buffer.from(JSON.stringify({ gens: [{ gen, batches: [bName], head: validHead }], files: [goodH, missingH] }))));
        if (req.method === "replica.get") {
          if (req.gen !== undefined && req.gen !== null) return withBytes({}, oneBytes(bBytes));
          if (req.name === goodH) return withBytes({}, oneBytes(good));
          throw Object.assign(new Error("not kept here"), { code: "ENOENT" });
        }
        return { ok: true };
      },
      peers: () => [], roster: () => [], home: () => HOME, restart: async () => null,
      backup: () => ({ mode: "auto", stations: [], acceptOthers: true, s3: [] }), changed: () => {},
      fibers: { now: () => NOW, sleep: async () => {}, after: () => () => {}, fork: () => ({ interrupt: async () => {} }) } as any,
    } as any);
    await copies.restore(HOME, ORIGIN, gen, { station: "p1" }, { merge: true as const, connects: {}, ws: HOME });
    assert.equal(readFileSync(join(d, "restore", "copy", "files", goodH), "utf8"), "GOOD-ATT");
    assert.equal(existsSync(join(d, "restore", "copy", "files", missingH)), false);
  });

  test("Astra P1-6: rebuildGits uses mkdtemp inside room and never deletes adjacent <dir>.git-carrying", async () => {
    const base = tempDir("git-p16-");
    const dataDir = join(base, "data");
    const fromDir = join(base, "from");
    const room = join(dataDir, "sessions", "chat", "s1");
    const ws = join(room, "workspace");
    mkdirSync(ws, { recursive: true });
    mkdirSync(fromDir, { recursive: true });
    const repoDir = join(ws, "myrepo");
    const bystander = `${repoDir}.git-carrying`;
    mkdirSync(bystander, { recursive: true });
    writeFileSync(join(bystander, "keep.txt"), "DO-NOT-DELETE");
    const bHash = sha256("bundle-data");
    writeFileSync(join(fromDir, bHash), "bundle-data");
    const res = await rebuildGits(
      dataDir, join(dataDir, "repos"),
      { dataDir, gits: [{ dir: repoDir, remote: "https://example.com/r.git", head: "a".repeat(40), branch: null, bundle: bHash }] },
      fromDir, async () => { throw new Error("git fail"); }, { allowedRooms: [room] },
    );
    assert.equal(res.failed, 1);
    assert.equal(readFileSync(join(bystander, "keep.txt"), "utf8"), "DO-NOT-DELETE");
  });

  test("Astra P1-1: Retire excludes existing local sessions & case-insensitive runtime_session_id before carry.place", async () => {
    const base = tempDir("ret-p11-");
    const dataDir = join(base, "data");
    const copyDir = join(base, "copy");
    const carryFrom = join(copyDir, "carry");
    mkdirSync(carryFrom, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    // Local DB already owns session chat:existing with runtime_session_id "LocalSid"
    const store = Store.open(join(dataDir, "stillfail.db"), join(dataDir, "archive"));
    const existingWs = join(dataDir, "sessions", "chat", "existing", "workspace");
    mkdirSync(existingWs, { recursive: true });
    writeFileSync(join(existingWs, "local.txt"), "LOCAL-KEEP");
    store.insertSession({ key: "chat:existing", connect: "chat", runtime: "agy", profile: "p1", workspace: existingWs, token: "tok1", createdAt: NOW, lastActiveAt: NOW, ws: HOME });
    store.setRuntimeSessionId("chat:existing", "LocalSid");
    const existingTr = join(dataDir, "transcripts", "agy", "localsid.jsonl");
    mkdirSync(dirname(existingTr), { recursive: true });
    writeFileSync(existingTr, "LOCAL-TR-KEEP");
    store.close();

    // Incoming replica has both chat:existing (collision) and chat:fresh (new, claiming LOCALSID + freshsid)
    const genDir = join(copyDir, "g1");
    mkdirSync(genDir, { recursive: true });
    const oldData = "/old/data";
    const batch = [
      JSON.stringify({ t: "sessions", r: { key: "chat:existing", connect: "chat", runtime: "agy", profile: "p1", workspace: join(oldData, "sessions", "chat", "existing", "workspace"), runtime_session_id: "LocalSid" } }),
      JSON.stringify({ t: "sessions", r: { key: "chat:fresh", connect: "chat", runtime: "agy", profile: "p1", workspace: join(oldData, "sessions", "chat", "fresh", "workspace"), runtime_session_id: "freshsid" } }),
      JSON.stringify({ t: "runtime_sessions", r: { session_key: "chat:fresh", runtime: "agy", id: "LOCALSID" } }),
    ].join("\n") + "\n";
    const bName = `0-${sha256(batch).slice(0, 12)}.jsonl.zst`;
    writeFileSync(join(genDir, bName), zstdCompressSync(Buffer.from(batch)));
    writeFileSync(join(genDir, "head.json"), JSON.stringify({ v: 1, origin: ORIGIN, workspace: HOME, gen: "g1", at: NOW, dataDir: oldData, batches: [bName], files: [] }));

    // Carry index contains both sessions; fresh tries to write both freshsid and localsid transcripts
    const fPayload = "OVERWRITE";
    const fH = sha256(fPayload);
    writeFileSync(join(carryFrom, fH), fPayload);
    const lEx = `${JSON.stringify({ path: join(oldData, "sessions", "chat", "existing", "workspace", "local.txt"), hash: fH, size: fPayload.length, mode: 0o644, mtimeMs: NOW })}\n`;
    const lFr = [
      { path: join(oldData, "sessions", "chat", "fresh", "workspace", "new.txt"), hash: fH, size: fPayload.length, mode: 0o644, mtimeMs: NOW },
      { path: join(oldData, "transcripts", "agy", "localsid.jsonl"), hash: fH, size: fPayload.length, mode: 0o644, mtimeMs: NOW },
      { path: join(oldData, "transcripts", "agy", "freshsid.jsonl"), hash: fH, size: fPayload.length, mode: 0o644, mtimeMs: NOW },
    ].map((x) => JSON.stringify(x)).join("\n") + "\n";
    const lExH = sha256(lEx), lFrH = sha256(lFr);
    writeFileSync(join(carryFrom, lExH), lEx);
    writeFileSync(join(carryFrom, lFrH), lFr);
    const idx = {
      v: 2, dataDir: oldData,
      sessions: [
        { key: "chat:existing", workspace: join(oldData, "sessions", "chat", "existing", "workspace"), room: join(oldData, "sessions", "chat", "existing"), list: lExH, files: 1, bytes: fPayload.length, at: lExH },
        { key: "chat:fresh", workspace: join(oldData, "sessions", "chat", "fresh", "workspace"), room: join(oldData, "sessions", "chat", "fresh"), list: lFrH, files: 3, bytes: fPayload.length * 3, at: lFrH },
      ],
      gits: [], skipped: [], jobs: [], bundles: {}, files: 4, bytes: fPayload.length * 4,
    };
    const idxPath = join(carryFrom, "index.json");
    writeFileSync(idxPath, JSON.stringify(idx));

    const plan = await planRetireCarry(dataDir, idx as any, carryFrom);
    assert.deepEqual(plan.newSessions.map((s) => s.key), ["chat:fresh"]);
    assert.equal("chat:existing" in plan.allowedRoomsMap, false);
    assert.ok(plan.allowedRoomsMap["chat:fresh"]);
    assert.deepEqual(plan.allowedTranscripts, [join(dataDir, "transcripts", "agy", "freshsid.jsonl")]);
    assert.equal(readFileSync(join(existingWs, "local.txt"), "utf8"), "LOCAL-KEEP");
    assert.equal(readFileSync(existingTr, "utf8"), "LOCAL-TR-KEEP");
  });

  test("Astra P1-7 + P2-3: Handover #dropIn refuses deleting non-empty aside/ and supports legacy plain-text rollback", async () => {
    const base = tempDir("ho-p17-");
    const dataDir = join(base, "data");
    mkdirSync(dataDir, { recursive: true });
    const store = Store.open(join(dataDir, "stillfail.db"), join(dataDir, "archive"));
    try {
      const handover = new Handover({
        data: dataDir, store, home: () => HOME, here: () => "b".repeat(64),
        ask: async () => ({ ok: true }), carry: {} as any, configs: {} as any,
        roster: () => [], peers: () => [], changed: () => {},
        fibers: { now: () => NOW, sleep: async () => {}, after: () => () => {}, fork: () => ({ interrupt: async () => {} }) } as any,
      } as any);
      const answer = handover.answers(() => true);

      // P2-3: unambiguous legacy plain-text made.txt and aside/list.txt roll back cleanly
      const id1 = "ho-legacy-1";
      await answer(ORIGIN, {
        method: "handover.begin", workspace: HOME, origin: ORIGIN, id: id1, keys: ["chat:leg1"], ws: HOME, dataDir: "/old/data",
        accounts: {}, nowhere: [], machines: {}, connects: {}, described: [], stoppedFor: null, bindings: {}, runtimeSessions: [],
      }, HOME);
      const ho1 = join(dataDir, "replica", "handover", "in", id1);
      const aside1 = join(ho1, "aside");
      mkdirSync(aside1, { recursive: true });
      const room1 = join(dataDir, "sessions", "chat", "leg1", "workspace");
      mkdirSync(room1, { recursive: true });
      const madeFile = join(room1, "fresh.txt");
      const origFile = join(room1, "orig.txt");
      writeFileSync(madeFile, "NEW");
      writeFileSync(origFile, "REPLACED");
      writeFileSync(join(aside1, "bak-1"), "LEGACY-ORIG");
      writeFileSync(join(ho1, "made.txt"), `${madeFile}\n`);
      writeFileSync(join(aside1, "list.txt"), `${origFile}\tbak-1\n`);
      await answer(ORIGIN, { method: "handover.drop", workspace: HOME, origin: ORIGIN, id: id1 }, HOME);
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(existsSync(madeFile), false);
      assert.equal(readFileSync(origFile, "utf8"), "LEGACY-ORIG");

      // P1-7: non-empty aside/ with untracked file refuses deletion and preserves the untracked file
      const id2 = "ho-untracked-1";
      await answer(ORIGIN, {
        method: "handover.begin", workspace: HOME, origin: ORIGIN, id: id2, keys: ["chat:untr1"], ws: HOME, dataDir: "/old/data",
        accounts: {}, nowhere: [], machines: {}, connects: {}, described: [], stoppedFor: null, bindings: {}, runtimeSessions: [],
      }, HOME);
      const ho2 = join(dataDir, "replica", "handover", "in", id2);
      const aside2 = join(ho2, "aside");
      mkdirSync(aside2, { recursive: true });
      const untracked = join(aside2, "orphan-staged");
      writeFileSync(untracked, "PRESERVE-ME");
      writeFileSync(join(aside2, "list.txt"), "");
      await answer(ORIGIN, { method: "handover.drop", workspace: HOME, origin: ORIGIN, id: id2 }, HOME);
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(readFileSync(untracked, "utf8"), "PRESERVE-ME", "untracked file in aside/ must not be deleted");
    } finally {
      store.close();
    }
  });
});
