// A chat moved between two stations over real iroh and back, each way, both under the real
// launcher (cross-engine-harness.ts): what the other asks of a plan answered, the hand-over back a told step
// (move/told.ts), its files byte for byte, its messages and usage carried, answered there and home again.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { basename, join } from "node:path";
import { test } from "node:test";
import { Station, Twins, addon, closers, controlPlane, events, fresh, mcp, script, settled, skip, turn, until, withTimeout, type Answer, type Made } from "./cross-engine-harness.ts";

/// Start at the source stream's length before POST. Earlier moves of the same chat cannot satisfy this check.
function moveSnapshots(stream: Awaited<ReturnType<typeof events>>, start: number, key: string) {
  type Moving = { sessions: string[]; to: string; held: boolean; stage?: string };
  // (whole, or a patch whose `set` says `move` where it moved: a patch saying none leaves it as it was)
  return [...stream.text().slice(start).matchAll(/^event: (overview(?:-patch)?)\ndata: (.+)\n\n/gm)].flatMap((m) => {
    const parsed = JSON.parse(m[2]!);
    const move: { chats: Moving[] } | undefined = m[1] === "overview" ? parsed.move : parsed.set?.move;
    return move === undefined ? [] : [move.chats.find((chat) => chat.sessions.includes(key))];
  });
}

async function toldMove(stream: Awaited<ReturnType<typeof events>>, start: number, key: string, to: Station, way: string) {
  const seen = () => moveSnapshots(stream, start, key);
  const snapshots = await until(way + ": moving, then released", () => {
    const all = seen();
    return all.some((chat) => chat?.stage) && !all.at(-1) && all;
  }, () => JSON.stringify(seen()));
  for (const chat of snapshots) {
    if (!chat) continue;
    assert.equal(chat.to, to.id, way);
    assert.equal(typeof chat.held, "boolean", way);
    if (chat.stage) assert.match(chat.stage, /^(begin|gather|lacking|put|place|turn|rows|prune|counts|show)$/, way);
  }
  const stages = snapshots.map((chat) => chat?.stage).filter(Boolean);
  console.log(`[move] ${way} to ${to.name}: ${stages.join(" → ")} → released`);
}

/// The files a test put in a chat's room (`paths`), by their path: each one's mode and its bytes' hash (what each
/// station puts there of its own, its agents' skills, is that station's).
function treeOf(dir: string, paths = ["notes.md", "deep/er/blob.bin", "run.sh"]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of paths) {
    const full = join(dir, p);
    if (!existsSync(full)) continue;
    out[p] = `${(statSync(full).mode & 0o777).toString(8)} ${createHash("sha256").update(readFileSync(full)).digest("hex")}`;
  }
  return out;
}

/// The move page of `s` toward `other`, and the chat `key` on it.
const pageOf = async (s: Station, other: Station) => (await s.ask("GET", `/move?to=${other.id}`)).json;
const chatOn = (p: any, key: string) => p?.modules?.find((m: any) => m.id === "chats")?.items?.find((x: any) => x.id === key);

/// Wait for the move `from` was asked for (`how`; it follows one of the other kind, or `after` is when the one before
/// it ended) to end with chat `key` in `state` ("there": on `to`), and give its page. One that failed is said at once, with why.
const moveEnded = async (what: string, from: Station, to: Station, key: string, state: "here" | "there", how = state === "there" ? "move" : "back", after = 0) => {
  const page = await until(what, async () => {
    const p = await pageOf(from, to);
    return p?.moving === null && p.last?.how === how && p.last.at > after && (p.last.failed !== null || chatOn(p, key)?.state === state) ? p : null;
  }, () => `${from.tail()}\n--- ${to.name} ---\n${to.tail()}`, 60_000);
  assert.equal(chatOn(page, key)?.state, state, `${what}: ${JSON.stringify(page.last)}`);
  return page;
};

/// A row of a station's store now (the program writing it is another process: each read opened and closed).
function rowOf<T>(s: Station, sql: string, ...args: (string | number)[]): T | undefined {
  const db = s.db();
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    return db.prepare(sql).get(...args) as T | undefined;
  } finally {
    db.close();
  }
}

/// Park the fake's first answer on a loopback request. The station can still serve member writes and tell
/// the move's progress. Release the answer only after the refusal and the actual wait for this turn.
async function moveDuringTurn(twins: Twins, from: Station, to: Station, stream: Awaited<ReturnType<typeof events>>) {
  const way = `${from.name} -> ${to.name}`;
  const created = await from.ask("POST", "/sessions", { runtime: "claude", profile: "cc" });
  assert.equal(created.status, 200, created.text);
  const made: Made = { key: created.json.key, thread: created.json.thread?.id ?? created.json.thread?.thread?.id };
  const name = `held-${from.name}`;
  const reply = `finished ${name}`;
  const key = `move-send-${name}`;
  const text = `do: resume-${from.name}`;
  const body = Buffer.from(JSON.stringify({ text }));
  const send = (s: Station, thread: number) => s.ask("POST", `/threads/${thread}/messages`, body, {
    "content-type": "application/json", "content-length": String(body.length), "idempotency-key": key,
  });
  // Unique markers across both stations, including any copy written to the wrong thread.
  const message = (s: Station, value: string) => rowOf<{ copies: number; thread: number; n: number; author_kind: string }>(s,
    "SELECT count(*) OVER () AS copies, thread, n, author_kind FROM entries WHERE kind = 'message' AND text = ?", value);
  const absent = () => {
    for (const s of [from, to]) assert.equal(message(s, text), undefined, `${way}: unexpected write on ${s.name}`);
  };
  const post = (answer: string) => script([["post", mcp(1, "chat_post", {
    to: "$TO", text: answer, title: "Move during a turn", kind: "all_done", done: "answered",
  })]]);
  const arrived = Promise.withResolvers<ServerResponse>();
  let waiting: ServerResponse | undefined;
  const gate = createServer((req, res) => {
    if (req.method !== "GET" || req.url !== "/hold" || waiting) {
      res.writeHead(404).end();
      return;
    }
    waiting = res;
    arrived.resolve(res);
  });
  let start = 0;
  try {
    gate.listen(0, "127.0.0.1");
    await withTimeout(once(gate, "listening"), 5_000, `${way}: local gate`);
    const addr = gate.address();
    assert.ok(addr && typeof addr !== "string" && addr.address === "127.0.0.1");
    const hold = `/usr/bin/curl -q --noproxy '*' -fsS --max-time 90 http://127.0.0.1:${addr.port}/hold || exit 1\n`;
    writeFileSync(join(twins.scripts, `${name}.sh`), hold + post(reply));
    writeFileSync(join(twins.scripts, `resume-${from.name}.sh`), post(`received ${name}`));
    const first = await from.ask("POST", `/threads/${made.thread}/messages`, { text: `do: ${name}` });
    assert.equal(first.status, 200, first.text);
    const held = await withTimeout(arrived.promise, 30_000, `${way}: original turn running`);
    start = stream.text().length;
    const move = await from.ask("POST", "/move", { to: to.id, module: "chats", item: made.key, withNeeds: true, wait: true });
    assert.equal(move.status, 202, move.text);
    const rejected = await send(from, made.thread);
    assert.equal(rejected.status, 409, rejected.text);
    assert.equal(rejected.json.errorCode?.key, "station.refused.chat.moving");
    assert.equal(Object.hasOwn(rejected.json, "moved"), false);
    absent();
    const turn = await until(`${way}: waiting for the original reply`, () =>
      moveSnapshots(stream, start, made.key).find((chat) => chat?.stage === "turn"));
    assert.equal(turn.to, to.id);
    assert.equal(turn.held, false);
    assert.ok(!held.destroyed && !held.writableEnded);
    console.log("[blocked]", way, move.status, rejected.status, rejected.json.errorCode.key, "held=false moved=false copies=0/0");
  } finally {
    if (waiting && !waiting.writableEnded) waiting.writeHead(204, { connection: "close" }).end();
    gate.close();
  }

  const stages = await until(`${way}: shown and released`, () => {
    const all = moveSnapshots(stream, start, made.key);
    return all.some((chat) => chat?.stage === "show" && chat.to === to.id) && !all.at(-1) && all.map((chat) => chat?.stage).filter(Boolean);
  }, () => JSON.stringify(moveSnapshots(stream, start, made.key)), 60_000);
  assert.equal(rowOf<{ station: string }>(from, "SELECT station FROM handed_over WHERE session = ?", made.key)?.station, to.id);
  const there = rowOf<{ thread: number }>(to, "SELECT thread FROM thread_sessions WHERE session = ? ORDER BY thread LIMIT 1", made.key)!.thread;
  const original = message(to, reply);
  assert.equal(original?.copies, 1, `${way}: original reply carried once`);
  assert.equal(original.thread, there);
  const redirect = await send(from, made.thread);
  assert.equal(redirect.status, 409, redirect.text);
  assert.deepEqual(redirect.json.moved, { station: to.id, session: made.key, thread: made.thread, there });
  absent();
  console.log("[redirect]", way, stages.join(" -> "), "-> released", "reply=1 moved=true copies=0/0");
  const retried = await send(to, there);
  assert.equal(retried.status, 200, retried.text);
  assert.ok(Number.isInteger(retried.json.n));
  await until(`${way}: answered on the new station`, () => message(to, `received ${name}`) && settled(to, made.key));
  const found = message(to, text);
  assert.equal(message(from, text), undefined);
  assert.equal(found?.copies, 1);
  assert.equal(found.thread, there);
  assert.equal(found.author_kind, "person");
  assert.equal(found.n, retried.json.n);
  console.log("[accepted]", way, `key=${key} status=200 copies=0/1 entry=${found.n} receipt=${retried.json.n}`);
}

test("a chat moved between two stations and back, each way, twice: move.open on there, its files byte for byte, its messages and usage carried, answered there, back with everything once and answered home", { skip, timeout: 240_000 }, async () => {
  const twins = new Twins();
  let at = "start";
  try {
    twins.plane = await controlPlane();
    twins.client = await addon!.bind({ secretKey: randomBytes(32), alpns: [Buffer.from("client/1")], relayUrls: [], discovery: false, bindAddr: "127.0.0.1:0" });
    closers.push(() => void twins.client.close().catch(() => undefined));
    twins.scripts = fresh("scripts-mixed");
    writeFileSync(join(twins.scripts, "nudge.sh"), script([["nudge", mcp(1, "chat_post", { to: "$TO", text: "named it", title: "Mixed chat", kind: "all_done", done: "named the chat" })]]));
    twins.stations = [await twins.station("pion", { name: "one", peer: true, later: true }), await twins.station("pion", { name: "two", peer: true, later: true })];
    for (const s of twins.stations) await twins.launch(s);
    const [one, two] = twins.stations as [Station, Station];
    await twins.wirePeers(twins.stations);

    const streams = new Map([[one, await events(one)], [two, await events(two)]]);
    for (const [from, to] of [[one, two], [two, one]] as [Station, Station][]) {
      const way = `${from.name} → ${to.name}`;
      at = `${way}: a chat`;
      const said = await from.ask("POST", "/sessions", { runtime: "claude", profile: "cc" });
      assert.equal(said.status, 200, said.text);
      const made: Made = { key: said.json.key, thread: said.json.thread?.id ?? said.json.thread?.thread?.id };
      const only = { scripts: twins.scripts, stations: [from] } as unknown as Twins;
      // Send the first turn with a real upload. The other station must replay its receipt even though
      // the upload path in the original body belongs to the source.
      const key = `move-note-${from.name}-to-${to.name}`;
      const note = Buffer.from(`note.txt / ${key}\n一份跨站附件\n`);
      const upload = await from.ask("POST", "/uploads?name=note.txt", note, { "content-length": String(note.length) });
      assert.equal(upload.status, 200, upload.text);
      assert.equal(upload.json.size, note.length);
      assert.ok(typeof upload.json.path === "string" && upload.json.path.length > 0);
      const name = `${from.name}-first`;
      const text = `do: ${name}`;
      const body = Buffer.from(JSON.stringify({ text, attachments: [{ path: upload.json.path, name: "note.txt" }] }));
      const send = (s: Station, thread: number) => s.ask("POST", `/threads/${thread}/messages`, body, {
        "idempotency-key": key, "content-type": "application/json", "content-length": String(body.length),
      });
      let sent!: Answer;
      await turn(only, [made], name, [["post", mcp(1, "chat_post", { to: "$TO", text: `first on ${from.name}`, title: "Moving", kind: "all_done", done: "answered" })]],
        undefined, async (s, thread) => sent = await send(s, thread));
      assert.equal(sent.status, 200, sent.text);
      assert.ok(Number.isInteger(sent.json.n), sent.text);
      const checkNote = async (s: Station, thread: number, phase: string) => {
        const row = rowOf<{ copies: number; n: number; attachments: string }>(s,
          "SELECT count(*) OVER () AS copies, n, attachments FROM entries WHERE thread = ? AND kind = 'message' AND author_kind = 'person' AND text = ?", thread, text);
        assert.ok(row, `${way}: first message ${phase}`);
        assert.equal(row.copies, 1, `${way}: first message once ${phase}`);
        assert.equal(row.n, sent.json.n, `${way}: entry matches receipt ${phase}`);
        const attachments = JSON.parse(row.attachments);
        assert.ok(Array.isArray(attachments));
        assert.equal(attachments.length, 1);
        assert.equal(attachments[0].name, "note.txt");
        const file = basename(attachments[0].path);
        const read = await s.ask("GET", `/sessions/${encodeURIComponent(made.key)}/files?name=${encodeURIComponent(file)}`);
        assert.equal(read.status, 200, read.text);
        assert.deepEqual(Buffer.from(read.text), note, `${way}: note.txt ${phase}`);
        console.log(`[note] ${way} ${phase}: entry=${row.n} receipt=${sent.json.n} copies=${row.copies} bytes=${note.length}`);
      };
      await checkNote(from, made.thread, "at source");
      const room = (s: Station) => rowOf<{ workspace: string }>(s, "SELECT workspace FROM sessions WHERE key = ?", made.key)?.workspace;
      const ws = room(from)!;
      writeFileSync(join(ws, "notes.md"), `# notes\nwritten on ${from.name}\n`);
      mkdirSync(join(ws, "deep", "er"), { recursive: true });
      writeFileSync(join(ws, "deep", "er", "blob.bin"), randomBytes(200_000));
      writeFileSync(join(ws, "run.sh"), "#!/bin/sh\necho moved\n");
      chmodSync(join(ws, "run.sh"), 0o755);
      const files = treeOf(ws);
      assert.equal(Object.keys(files).length, 3, JSON.stringify(files));
      const texts = async (s: Station, thread: number) => {
        const r = await s.ask("GET", `/threads/${thread}/entries`);
        assert.equal(r.status, 200, `${s.name}: ${r.text}`);
        return (r.json.entries as any[]).filter((e) => e.kind === "message").map((e) => String(e.text ?? ""));
      };
      const usage = (s: Station) => rowOf<{ n: number }>(s, "SELECT COUNT(*) AS n FROM usage WHERE session = ?", made.key)?.n ?? 0;
      await until(`${way}: its usage counted where it is`, () => usage(from) >= 1, from.tail);
      const usedBefore = usage(from);
      const before = await texts(from, made.thread);

      // ── moved: the other says moving is on there, the chat goes whole ──
      at = `${way}: move`;
      await until(`${way}: the chat movable`, async () => chatOn(await pageOf(from, to), made.key)?.state === "here", () => from.tail(), 30_000);
      const outStream = streams.get(from)!;
      const backStream = streams.get(to)!;
      const outStart = outStream.text().length;
      const moved = await from.ask("POST", "/move", { to: to.id, module: "chats", item: made.key, withNeeds: true });
      assert.equal(moved.status, 202, `${way}: ${moved.text}`);
      await moveEnded(`${way}: the chat there`, from, to, made.key, "there");
      assert.equal(rowOf<{ station: string }>(from, "SELECT station FROM handed_over WHERE session = ?", made.key)?.station, to.id);
      await toldMove(outStream, outStart, made.key, to, at);
      const there = await until(`${way}: its room there`, () => room(to), to.tail);
      assert.deepEqual(treeOf(there), files, `${way}: its files byte for byte`);
      const threadThere = rowOf<{ thread: number }>(to, "SELECT thread FROM thread_sessions WHERE session = ? ORDER BY thread LIMIT 1", made.key)!.thread;
      assert.deepEqual(await texts(to, threadThere), before, `${way}: its messages there`);
      assert.equal(usage(to), usedBefore, `${way}: its usage there`);
      await checkNote(to, threadThere, "on arrival");
      const replay = await send(to, threadThere);
      assert.equal(replay.status, sent.status, replay.text);
      assert.equal(replay.text, sent.text, `${way}: original receipt`);
      await checkNote(to, threadThere, "after replay");
      // (its login known there by the same key on both engines: nothing lent, nothing shared for it)
      for (const st of [from, to]) assert.ok(!(JSON.parse(readFileSync(join(st.data, "config.json"), "utf8")).profiles as any[]).some((p) => p.share !== undefined), `${way}: no share made on ${st.name}`);

      // ── answered there ──
      at = `${way}: there`;
      const onlyThere = { scripts: twins.scripts, stations: [to] } as unknown as Twins;
      await turn(onlyThere, [{ key: made.key, thread: threadThere }], `${to.name}-there`, [["post", mcp(1, "chat_post", { to: "$TO", text: `answered on ${to.name}`, kind: "all_done", done: "answered there" })]]);
      await until(`${way}: answered there`, async () => (await texts(to, threadThere)).includes(`answered on ${to.name}`), to.tail);
      await until(`${way}: the usage there counted`, () => usage(to) > usedBefore, to.tail);

      // ── back: everything once, the files as they were, answered home ──
      at = `${way}: back`;
      const backStart = backStream.text().length;
      const back = await from.ask("POST", "/move/back", { from: to.id, module: "chats", item: made.key });
      assert.equal(back.status, 202, `${way}: ${back.text}`);
      await moveEnded(`${way}: the chat home`, from, to, made.key, "here");
      assert.equal(rowOf(from, "SELECT station FROM handed_over WHERE session = ?", made.key), undefined, `${way}: not handed away any more`);
      assert.deepEqual(treeOf(room(from)!), files, `${way}: its files as they were`);
      await toldMove(backStream, backStart, made.key, from, at);
      await checkNote(from, made.thread, "back home");
      const home = await texts(from, made.thread);
      for (const t of [...before, `answered on ${to.name}`]) assert.equal(home.filter((x) => x === t).length, 1, `${way}: ${t} once: ${JSON.stringify(home)}`);
      assert.ok(usage(from) >= usage(to), `${way}: the usage made there home too`);
      await turn(only, [made], `${from.name}-home`, [["post", mcp(1, "chat_post", { to: "$TO", text: `home on ${from.name}`, kind: "all_done", done: "answered home" })]]);
      await until(`${way}: answered home`, async () => (await texts(from, made.thread)).includes(`home on ${from.name}`), from.tail);

      // ── the same chat there and back once more: another hand-over back, never the first one's answer again ──
      at = `${way}: again`;
      const againStart = outStream.text().length;
      assert.equal((await from.ask("POST", "/move", { to: to.id, module: "chats", item: made.key, withNeeds: true })).status, 202);
      await moveEnded(`${way}: there again`, from, to, made.key, "there");
      await toldMove(outStream, againStart, made.key, to, at);
      at = `${way}: back again`;
      const backAgainStart = backStream.text().length;
      assert.equal((await from.ask("POST", "/move/back", { from: to.id, module: "chats", item: made.key })).status, 202);
      await moveEnded(`${way}: home again`, from, to, made.key, "here");
      await toldMove(backStream, backAgainStart, made.key, from, at);
      assert.equal(rowOf(from, "SELECT station FROM handed_over WHERE session = ?", made.key), undefined, `${way}: home again, not handed away`);
      assert.equal(rowOf<{ ws: string | null }>(to, "SELECT ws FROM sessions WHERE key = ?", made.key)?.ws, "handed:w1", `${way}: out of sight there again`);
      assert.deepEqual(treeOf(room(from)!), files, `${way}: its files as they were, again`);
      await checkNote(from, made.thread, "back home again");
      await turn(only, [made], `${from.name}-home-again`, [["post", mcp(1, "chat_post", { to: "$TO", text: `home again on ${from.name}`, kind: "all_done", done: "answered home again" })]]);
      await until(`${way}: answered home again`, async () => (await texts(from, made.thread)).includes(`home again on ${from.name}`), from.tail);
    }
    for (const [from, to] of [[one, two], [two, one]] as [Station, Station][]) {
      at = `${from.name} → ${to.name}: move during a turn`;
      await moveDuringTurn(twins, from, to, streams.get(from)!);
    }
  } catch (e) {
    const said = twins.stations.map((x) => `\n--- ${x.name} ---\n${x.said.slice(-3000)}`).join("");
    throw new Error(`[at ${at}] ${(e as Error).message}${said}`, { cause: e });
  } finally {
    await twins.stop();
  }
});

test("a chat moved without its files between stations with different accounts comes back the same way: in its own runtime session where it ran nowhere since, told where its files there are where it did, and stays there with the reason where it cannot", { skip, timeout: 150_000 }, async () => {
  const twins = new Twins();
  let at = "start";
  try {
    twins.plane = await controlPlane();
    twins.client = await addon!.bind({ secretKey: randomBytes(32), alpns: [Buffer.from("client/1")], relayUrls: [], discovery: false, bindAddr: "127.0.0.1:0" });
    closers.push(() => void twins.client.close().catch(() => undefined));
    twins.scripts = fresh("scripts-light");
    writeFileSync(join(twins.scripts, "nudge.sh"), script([["nudge", mcp(1, "chat_post", { to: "$TO", text: "named it", title: "Light chat", kind: "all_done", done: "named the chat" })]]));
    // (an account each: neither station can run a chat on the other's)
    twins.stations = [await twins.station("pion", { name: "one", peer: true, later: true }), await twins.station("pion", { name: "two", peer: true, later: true, account: "other" })];
    for (const s of twins.stations) await twins.launch(s);
    const [one, two] = twins.stations as [Station, Station];
    await twins.wirePeers(twins.stations);

    const said = await one.ask("POST", "/sessions", { runtime: "claude", profile: "cc" });
    assert.equal(said.status, 200, said.text);
    const made: Made = { key: said.json.key, thread: said.json.thread?.id ?? said.json.thread?.thread?.id };
    const on = (s: Station) => ({ scripts: twins.scripts, stations: [s] }) as unknown as Twins;
    const row = (s: Station) => rowOf<{ profile: string; rsid: string | null; workspace: string; ws: string | null }>(s, "SELECT profile, runtime_session_id AS rsid, workspace, ws FROM sessions WHERE key = ?", made.key)!;
    const threadOn = (s: Station) => rowOf<{ thread: number }>(s, "SELECT thread FROM thread_sessions WHERE session = ? ORDER BY thread LIMIT 1", made.key)!.thread;
    const note = () => rowOf<{ text: string }>(one, "SELECT text FROM moved_notes WHERE session = ?", made.key)?.text;
    const post = (text: string): [string, string] => ["post", mcp(1, "chat_post", { to: "$TO", text, title: "Light chat", kind: "all_done", done: "answered" })];
    const go = async () => {
      const r = await one.ask("POST", "/move", { to: two.id, module: "chats", item: made.key, files: "without" });
      assert.equal(r.status, 202, r.text);
      await moveEnded(at, one, two, made.key, "there");
      assert.equal(row(two).profile, "other", `${at}: on the account there`);
    };
    let ended = 0;
    const back = async (state: "here" | "there") => {
      const r = await one.ask("POST", "/move/back", { from: two.id, module: "chats", item: made.key });
      assert.equal(r.status, 202, r.text);
      const page = await moveEnded(at, one, two, made.key, state, "back", ended);
      ended = page.last.at;
      assert.equal(page.last.failed === null, state === "here", JSON.stringify(page.last));
      return page.last;
    };

    at = "first turn";
    await turn(on(one), [made], "light-first", [post("first on one")]);
    writeFileSync(join(row(one).workspace, "notes.md"), "written on one\n");
    const rsid = row(one).rsid;
    assert.ok(rsid, "it has a runtime session");

    at = "there and back with no turn between";
    await go();
    const quiet = await back("here");
    assert.equal(row(one).profile, "cc");
    assert.equal(row(one).rsid, rsid, "in its own runtime session");
    assert.equal(note(), undefined, "nothing to tell its agent");
    assert.equal(quiet.notes, undefined, `nor who moved it: ${JSON.stringify(quiet)}`);
    assert.equal(readFileSync(join(row(one).workspace, "notes.md"), "utf8"), "written on one\n");

    at = "there, a turn and a job of its own";
    await go();
    const there: Made = { key: made.key, thread: threadOn(two) };
    await turn(on(two), [there], "light-there", [["job", mcp(1, "job_start", { name: "kept", command: "sleep 120" })], post("answered on two")]);
    const room = row(two).workspace;
    writeFileSync(join(room, "made-there.md"), "written on two\n");

    at = "kept there by its job";
    const kept = await back("there");
    assert.match(kept.failed.error, /1 background jobs running on two/, JSON.stringify(kept));
    assert.equal(row(one).ws, "handed:w1", "still away");
    const job = rowOf<{ id: string }>(two, "SELECT id FROM jobs WHERE session_key = ?", made.key)!.id;
    const [stopped] = await turn(on(two), [there], "light-stop", [["stop", mcp(1, "job_stop", { id: job })], post("stopped it on two")]);
    assert.match(JSON.stringify(stopped!.stop), /is stopped/);

    at = "back after it ran there";
    const home = await back("here");
    assert.equal(home.notes?.length, 1, JSON.stringify(home));
    assert.equal(home.notes[0].item.id, made.key);
    assert.ok(home.notes[0].why.includes(room) && home.notes[0].why.includes("two"), `who moved it is told where its files there are: ${home.notes[0].why}`);
    assert.equal(row(one).profile, "cc");
    assert.equal(row(one).rsid, null, "anew: its agent ran elsewhere");
    assert.ok(note()?.includes(room), `told where its files there are: ${note()}`);
    assert.equal(readFileSync(join(room, "made-there.md"), "utf8"), "written on two\n", "its files there stay");
    assert.ok(!existsSync(join(row(one).workspace, "made-there.md")), "and none came");
    assert.equal(row(two).ws, "handed:w1", "out of sight there");
    await turn(on(one), [made], "light-home", [post("home on one")]);
    const entries = await one.ask("GET", `/threads/${made.thread}/entries`);
    const texts = (entries.json.entries as any[]).filter((e) => e.kind === "message").map((e) => String(e.text ?? ""));
    for (const t of ["first on one", "answered on two", "stopped it on two", "home on one"]) assert.equal(texts.filter((x) => x === t).length, 1, `${t} once: ${JSON.stringify(texts)}`);
  } catch (e) {
    const said = twins.stations.map((x) => `\n--- ${x.name} ---\n${x.said.slice(-3000)}`).join("");
    throw new Error(`[at ${at}] ${(e as Error).message}${said}`, { cause: e });
  } finally {
    await twins.stop();
  }
});
