// Run the 3-scale view-work & ranked-search scaling suite independently so it runs in parallel with
// `parity-real-size.test.mjs` and `parity-b6d2-budgets.test.mjs` under `node --test`.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { brotliDecompressSync } from "node:zlib";
import { Pion, buildPion } from "./parity-b6d2-budgets-support.mjs";
import { setupRig, runViewWork3Scale } from "./view-work-3scale.mjs";

let dir;
let bin;

before(() => {
  bin = process.env.PION_PARITY_BIN;
  if (!bin) {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-view-work-3scale-"));
    const p = buildPion(dir);
    p.close();
    bin = path.join(dir, "parity_cli");
  }
});

after(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

test("view-work [1] 3-scale 48/48 causes stay O(1)-in-held on ranked search and emit verified frames", { timeout: 180_000 }, async () => {
  await runViewWork3Scale(bin);
});

test("chat page reads follow one committed chat across a burst", async () => {
  const read = (name) => brotliDecompressSync(fs.readFileSync(new URL("./fixtures/view-work/" + name, import.meta.url)));
  const [scale] = JSON.parse(read("corpus.json.br")).scales;
  const station = scale.chatStation;
  const thread = scale.chatThread;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "page-reads-"));
  const dbPath = path.join(tmp, "held.db");
  const pion = new Pion(bin);
  try {
    fs.writeFileSync(dbPath, read(scale.dbFile));
    const db = new DatabaseSync(dbPath);
    const row = (th) => JSON.parse(db.prepare("SELECT json FROM chat WHERE station=? AND thread=? AND archived=0").get(station, th).json);
    const a = row(thread);
    const b = row(2009);
    db.close();
    assert.equal(b.agents[0].process, "running");
    b.agents[0].process = "cold";
    const assertStopped = () => {
      const held = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const saved = held.prepare("SELECT running, state, json FROM chat WHERE station=? AND thread=? AND archived=0").get(station, b.thread);
        assert.equal(saved.running, 0);
        assert.notEqual(saved.state, "run");
        assert.equal(JSON.parse(saved.json).agents[0].process, "cold");
      } finally {
        held.close();
      }
    };
    assert.notEqual(a.id, b.id);
    const run = structuredClone(scale.runs.find((r) => r.long));
    const file = { name: "shot.png", path: "/w/k1/shot.png", size: 10 };
    const entries = run.initialEntries.entries;
    const person = entries.findLast((e) => e.authorKind === "person");
    for (const e of entries) if (e.authorKind === "person") e.author = "U-PAGE-VIEWER";
    person.attachments = [file];
    const names = ["chatOutline", "chatLetters", "chatThings", "imageNear", "imageNear"];
    run.asked = names.map((topic) => ({
      name: topic, windowRows: null,
      subscribe: { topic, station, thread, ...(topic === "imageNear" && { path: file.path }) },
    }));
    for (let i = 1; i <= 32; i++) {
      run.asked.push({ name: "extra" + i, windowRows: null, subscribe: { topic: "chatRow", station: "ws/cedar", session: "k-cedar-" + i } });
    }
    const { call, first } = await setupRig(pion, dbPath, scale, run);
    assert.equal(new Set(first.filter((f) => f.value !== undefined).map((f) => f.id)).size, run.asked.length);
    const image = first.find((f) => f.id === 103).value;
    assert.ok(image.count >= 1);
    const work = async () => (await call("viewwork.pageWork", {})).ok;
    await call("viewwork.advance", { ms: 1000 });
    await work();
    const frames = [];
    const send = async (op, args) => frames.push(...(await call("viewwork." + op, args)).ok);
    await send("stationEvent", { station, event: "chat-shared", body: b });
    assertStopped();
    const overview = (set) => send("stationEvent", { station, event: "overview-patch", body: { set } });
    await overview({ counts: { running: 0 } });
    await overview({ disk: { free: 12345, total: 98765 } });
    for (let i = 0; i < 32; i++) {
      await send("sharedDelta", { station, rows: [{ ...b, title: "B" + i }], gone: [] });
    }
    await send("advance", { ms: 1000 });
    assertStopped();
    const unrelated = await work();
    assert.deepEqual(unrelated, {}, "no unrelated evaluation or history read");
    assert.deepEqual(frames.filter((f) => f.id >= 100 && f.id < 105), []);
    await overview({ slackUsers: ["U-PAGE-VIEWER"] });
    const people = await work();
    for (const [i, name] of names.entries()) assert.equal(people["sub/" + (100 + i)], 1, name + " reads slackUsers");
    const valueOf = (id, field) => {
      const changed = frames.filter((f) => f.id === id);
      assert.equal(changed.length, 1, JSON.stringify(changed).slice(0, 300));
      const f = changed[0];
      return f.value?.[field] ?? f.delta?.find((d) => d.path[0] === field)?.set;
    };
    assert.equal(first.find((f) => f.id === 100).value.others, true);
    assert.equal(valueOf(100, "others"), false);
    frames.length = 0;
    await send("sharedDelta", { station, rows: [{ ...a, title: "updated A" }], gone: [] });
    await send("advance", { ms: 1000 });
    const rowWork = await work();
    for (const [i, name] of names.entries()) assert.equal(rowWork["sub/" + (100 + i)], 1, name + " own row");
    frames.length = 0;
    const last = run.initialEntries.last + 1;
    const msg = { ...person, thread, n: last, ts: "1001.000301", text: "next", at: scale.base + 1,
      attachments: [{ ...file, path: "/w/k1/next.png", name: "next.png" }] };
    await send("entries", { station, thread, last, entries: [msg] });
    await send("advance", { ms: 1000 });
    const own = await work();
    for (const [i, name] of names.entries()) assert.equal(own["sub/" + (100 + i)], 1, name);
    for (const id of [103, 104]) {
      assert.equal(valueOf(id, "count"), image.count + 1);
      assert.equal(valueOf(id, "after")?.name, "next.png");
    }
    const payload = (id) => frames.filter((f) => f.id === id).map(({ value, delta }) => ({ value, delta }));
    assert.deepEqual(payload(103), payload(104));
    // One new person, one legacy-letter candidate read and one media read.
    // Both image subscriptions use the same order, with no additional rows.
    assert.equal(own["person/100"], 1);
    assert.equal(own["entry/101"], 1);
    assert.equal(own["entry/102"], 1);
    assert.equal(own.history, 3);
    assert.equal(own.candidates, 1);
    assert.equal(own.thingsMerged, 1);
    assert.equal(own.thingsVisited, 1);
    assert.equal(own.imageNear, 2);
    assert.equal(own.imageVisits, 1);
    for (const id of [103, 104]) assert.equal(own["entry/" + id], undefined);
    for (const offset of [2, 1]) {
      frames.length = 0;
      const n = last + offset;
      await send("entries", { station, thread, last: last + 2, entries: [
        { ...msg, n, ts: "1001.000" + n, at: msg.at + offset, attachments: [] },
      ] });
      await send("advance", { ms: 1000 });
      const filled = await work();
      for (const [i, name] of names.entries()) assert.equal(filled["sub/" + (100 + i)], 1, name + " gap " + offset);
      assert.equal(valueOf(100, "whole"), offset === 1);
    }
    frames.length = 0;
    await send("stationEvent", { station, event: "thread-removed", body: { id: thread } });
    await send("advance", { ms: 1000 });
    const removed = await work();
    for (const [i, name] of names.entries()) {
      const id = 100 + i;
      assert.equal(removed["sub/" + id], 1, name + " deletion");
      assert.deepEqual(frames.filter((f) => f.id === id).map((f) => f.error?.code), ["http_404"]);
    }
  } finally {
    await pion.finished();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("a linked title changes the parent only, a kept preview changes the session image", async () => {
  const read = (name) => brotliDecompressSync(fs.readFileSync(new URL("./fixtures/view-work/" + name, import.meta.url)));
  const [scale] = JSON.parse(read("corpus.json.br")).scales;
  const { chatStation: station, chatThread: thread } = scale;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "page-linked-"));
  const dbPath = path.join(tmp, "held.db");
  const pion = new Pion(bin);
  try {
    fs.writeFileSync(dbPath, read(scale.dbFile));
    const db = new DatabaseSync(dbPath);
    const rows = db.prepare("SELECT json FROM chat WHERE station=? AND archived=0 AND thread != ? ORDER BY id LIMIT 32")
      .all(station, thread).map((r) => JSON.parse(r.json));
    const session = db.prepare("SELECT session FROM chat WHERE station=? AND archived=0 AND thread=?").get(station, thread).session;
    db.close();
    const ref = rows.findIndex((r) => r.id === "k-maple-12");
    assert.ok(ref >= 0 && ref < 8);
    assert.equal(rows.length, 32);
    const run = structuredClone(scale.runs.find((r) => r.long));
    const files = ["left.png", "right.png"].map((name) => ({ name, path: "/w/k1/" + name, size: 100 }));
    const last = run.initialEntries.entries.findLast((e) => e.authorKind === "person" && e.author === scale.email);
    last.text += "\n[Earlier chat](https://app.still.fail/o/ws/maple/k-maple-12)";
    last.attachments = files;
    const topics = ["chatOutline", "chatLetters", "chatThings", "imageNear", "imageNear", "chat"];
    run.asked = topics.map((topic, i) => ({
      name: topic + i, windowRows: null,
      subscribe: { topic, station, ...(i === 4 ? { session } : { thread }), ...(topic === "imageNear" && { path: files[0].path }) },
    }));
    const { call, first } = await setupRig(pion, dbPath, scale, run);
    const near = first.find((f) => f.id === 104).value;
    assert.equal(near.after.name, files[1].name);
    assert.ok(near.after.owner && !near.after.held);
    const parent = first.find((f) => f.id === 105).value;
    assert.ok(parent.messages.some((m) => m.chats?.some((c) => c.title === rows[ref].title)));
    await call("viewwork.advance", { ms: 1000 });
    const work = async () => (await call("viewwork.pageWork", {})).ok;
    await work();
    for (const size of [8, 32]) {
      for (const split of [false, true]) {
        const changed = rows.slice(0, size).map((r, i) => ({ ...r, title: "linked-" + size + "-" + split + "-" + i }));
        const frames = [];
        for (const batch of split ? changed.map((r) => [r]) : [changed]) {
          frames.push(...(await call("viewwork.sharedDelta", { station, rows: batch, gone: [] })).ok);
        }
        frames.push(...(await call("viewwork.advance", { ms: 1000 })).ok);
        assert.deepEqual(await work(), {}, "no page work for linked titles");
        assert.deepEqual(frames.filter((f) => f.id !== 105), []);
        assert.ok(JSON.stringify(frames).includes(changed[ref].title), "parent shows the updated link");
      }
    }
    const keep = async (name) => (await call("viewwork.keepFile", { station, session: near.after.owner, name })).ok;
    await keep("unused.png");
    assert.deepEqual(await work(), {});
    const held = (await keep(files[1].name)).filter((f) => f.id === 104);
    assert.equal(held.length, 1);
    assert.ok(held[0].value?.after?.held || held[0].delta?.some((op) =>
      op.path[0] === "after" && (op.set?.held || (op.path[1] === "held" && op.set === true))));
    assert.deepEqual(await work(), { imageNear: 1, "sub/104": 1 });
    const fresh = (await call("viewwork.wire", { msg: { id: 106, subscribe: run.asked[4].subscribe } })).ok.find((f) => f.id === 106).value;
    const shown = held[0].value ?? (await call("collections.applyKeyed", { value: near, ops: held[0].delta })).ok;
    assert.deepEqual(shown, fresh);
  } finally {
    await pion.finished();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
