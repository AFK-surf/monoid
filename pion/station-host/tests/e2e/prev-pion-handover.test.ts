// A station handed over by the real launcher (pion/launcher, `stillfail-station run`, SIGUSR2): from the previous
// stable pure-Pion release (scripts/last-pion-release.sh) to this host and on to the next of this host, on a release
// laid out as station-bundle.sh lays one (cross-engine-harness.ts).
// The next process must keep what a person has going: the session answers its next turn under it, its job stays running
// in the group it had, the event stream resumes where it was, an in-flight turn completes once, and a stop ends clean.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, type FSWatcher, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, watch, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Twins, alive, commandOf, events, mcp, prevPionRelease, readJson, runner, script, settled, skipPrevPion, stationBinary, turn, withTimeout, type Made, type Station } from "./cross-engine-harness.ts";

type EventStream = Awaited<ReturnType<typeof events>>;
type SseFrame = { id?: string; event?: string; data?: string; raw: string };

const sha256File = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
const handingOver = (s: Station, from: number, to: number) => s.logs().includes(`handing over from Pion ${from} to Pion ${to}`);

function assertRetired(log: string, pid: number, hop: string) {
  const match = new RegExp(`\\bPion ${pid} handed over and `);
  const exits = log.split("\n").filter((l) => match.test(l));
  assert.equal(exits.length, 1, `${hop}: expected 1 retired log for Pion ${pid}, got ${JSON.stringify(exits)}`);
  assert.match(exits[0]!, /handed over and exited with 0(?:\s|$)/, `${hop}: ${exits[0]}`);
}

/// Parent holds the FIFO with O_RDWR|O_NONBLOCK so releasing never blocks in libuv even if the reader exits early.
function createReleaseGate(fifoPath: string) {
  execFileSync("mkfifo", [fifoPath]);
  const fd = openSync(fifoPath, constants.O_RDWR | constants.O_NONBLOCK);
  let closed = false;
  return {
    release() {
      if (closed) throw new Error("release gate already closed");
      writeSync(fd, "go\n");
    },
    close() {
      if (closed) return;
      closed = true;
      closeSync(fd);
    },
  };
}

function headerOf(stream: EventStream, name: string): string | undefined {
  const low = name.toLowerCase();
  for (const [k, v] of Object.entries(stream.head.headers ?? {})) {
    if (k.toLowerCase() === low) return String(v);
  }
  return undefined;
}

/// Complete `\n\n`-delimited SSE frames only (ignores any trailing incomplete half-frame).
function parseSseFrames(text: string): SseFrame[] {
  const norm = text.replaceAll("\r\n", "\n");
  const end = norm.lastIndexOf("\n\n");
  if (end < 0) return [];
  const out: SseFrame[] = [];
  for (const block of norm.slice(0, end).split("\n\n")) {
    const ev: SseFrame = { raw: block };
    for (const ln of block.split("\n")) {
      if (ln.startsWith("id:")) ev.id = ln.slice(3).replace(/^ /, "");
      else if (ln.startsWith("event:")) ev.event = ln.slice(6).replace(/^ /, "");
      else if (ln.startsWith("data:")) {
        const v = ln.slice(5).replace(/^ /, "");
        ev.data = ev.data === undefined ? v : `${ev.data}\n${v}`;
      }
    }
    if (ev.id !== undefined || ev.event !== undefined || ev.data !== undefined) out.push(ev);
  }
  return out;
}

function toldFrame(stream: EventStream, stationName: string, is: (frame: SseFrame) => boolean, what: string, ms = 30_000): Promise<SseFrame> {
  let off = () => {};
  return withTimeout(
    new Promise<SseFrame>((resolve, reject) => {
      const check = () => {
        const hit = parseSseFrames(stream.text()).find(is);
        if (hit !== undefined) resolve(hit);
        else if (!stream.open()) reject(new Error(`${stationName}: the event stream ended before ${what}: ${stream.text().slice(-600)}`));
      };
      off = stream.onChange(check);
      check();
    }),
    ms,
    `${stationName}: ${what}`,
  ).finally(() => off());
}

/// Event-driven wait on launcher output/exit, watched directory changes, and SSE chunks (zero polling).
async function whenStation<T>(s: Station, what: string, f: () => T | false | null | undefined | "" | 0, ms = 30_000, watchDirs: string[] = [], detail: () => string = s.tail): Promise<T> {
  const seen = new Map<string, FSWatcher>();
  let off = () => {};
  let check = () => {};
  const follow = () => {
    for (const dir of watchDirs) {
      if (!seen.has(dir) && existsSync(dir)) seen.set(dir, watch(dir, () => check()));
    }
  };
  try {
    return await new Promise<T>((resolve, reject) => {
      const give = (error: Error | null, value?: T) => {
        off();
        timeout.onabort = null;
        if (error) reject(error); else resolve(value!);
      };
      check = () => {
        follow();
        const value = f();
        if (value) give(null, value);
        else if (s.exited() !== "") give(new Error(`the launcher ended before: ${what} (${s.exited()})\n${detail()}`));
      };
      const timeout = AbortSignal.timeout(ms);
      timeout.onabort = () => give(new Error(`never came: ${what} in ${ms} ms\n${detail()}`));
      off = s.onLook(check);
      check();
    });
  } finally {
    for (const w of seen.values()) w.close();
  }
}

function parseCursor(id: string): { run: string; seq: number } {
  const m = /^([^.]+)\.(\d+)$/.exec(id);
  assert.ok(m !== null, `expected <run>.<seq> cursor id, got ${JSON.stringify(id)}`);
  return { run: m[1]!, seq: Number(m[2]!) };
}

function threadOf(frame: SseFrame): number | null {
  if (frame.data === undefined) return null;
  try {
    const parsed = JSON.parse(frame.data);
    return typeof parsed?.thread === "number" ? parsed.thread : null;
  } catch {
    return null;
  }
}

test("a handover by the launcher: previous stable Pion → candidate → candidate, the session answers, its job runs on in its group, the event stream resumes", { skip: skipPrevPion, timeout: 240_000 }, async () => {
  const prevPionSha = sha256File(join(prevPionRelease, "station", "stillfail-station-pion"));
  const candidateSha = sha256File(stationBinary!);
  assert.notEqual(prevPionSha, candidateSha, "previous stable Pion and candidate must be distinct binaries");

  const twins = new Twins();
  let at = "start";
  try {
    await twins.start(["prev-pion"]);
    const s = twins.stations[0]!;
    assert.ok(!existsSync(join(s.app, "station", "main.js")), "prev-pion layout has no main.js");
    const firstPid = s.takenOver()[0]!;
    const firstCmd = commandOf(firstPid);
    assert.ok(firstCmd.includes("stillfail-station-pion") && !firstCmd.includes("main.js"), `initial process is stillfail-station-pion: ${firstCmd}`);
    assert.equal(sha256File(`/proc/${firstPid}/exe`), prevPionSha, "initial serving process must execute previous stable Pion binary");

    const openSession = async (): Promise<Made> => {
      const said = await s.ask("POST", "/sessions", { runtime: "claude", profile: "cc" });
      assert.equal(said.status, 200, said.text);
      return { key: said.json.key, thread: said.json.thread?.id ?? said.json.thread?.thread?.id };
    };
    const made = await openSession();
    // Idle session whose title updates emit unique append-only `chat-changed` marker frames after each saved cursor.
    const marker = await openSession();

    // a turn that names the chat and starts a job that lasts past every hop
    await turn(twins, [made], "chain-start", [
      ["start", mcp(1, "job_start", { name: "lasting", command: "echo started; exec sleep 600" })],
      ["post", mcp(2, "chat_post", { to: "$TO", text: "started", title: "Chain", kind: "all_done", done: "started the lasting job" })],
    ], undefined, "prev-pion-home-send");
    const jobRow = () => {
      const db = s.db();
      try { return db.prepare("SELECT id, state, pgid FROM jobs").get() as { id: string; state: string; pgid: number | null }; } finally { db.close(); }
    };
    const job = await whenStation(s, "the job running with its group", () => {
      const j = jobRow();
      return j?.state === "running" && j.pgid !== null ? j : null;
    }, 30_000, [s.data]);

    let stream = await events(s);
    await toldFrame(stream, s.name, (f) => f.id !== undefined && /^[^.]+\.\d+$/.test(f.id), "the event stream's first cursor frame");

    const hops = ["prev-pion → candidate", "candidate → candidate"];
    for (const [i, hop] of hops.entries()) {
      const lastId = parseSseFrames(stream.text()).filter((f) => f.id !== undefined && /^[^.]+\.\d+$/.test(f.id)).at(-1)!.id!;
      const lastCursor = parseCursor(lastId);
      // Emit an identifiable post-cursor event and confirm it entered the live log before handover.
      const mark = await s.ask("PUT", `/threads/${marker.thread}/title`, { title: `hop-marker-${i}` });
      assert.equal(mark.status, 200, `${hop}: marker title update: ${mark.text}`);
      const markerFrame = await toldFrame(
        stream,
        s.name,
        (f) => f.event === "chat-changed" && f.id !== undefined && /^[^.]+\.\d+$/.test(f.id)
          && parseCursor(f.id).run === lastCursor.run && parseCursor(f.id).seq > lastCursor.seq
          && threadOf(f) === marker.thread,
        `${hop}: post-cursor marker event`,
      );
      const markerId = markerFrame.id!;
      stream.close();

      const before = s.takenOver().at(-1)!;
      const seen = s.takenOver().length;
      const seenMesh = s.meshPorts().length;
      const seenServing = s.memberDoorServing();
      Twins.layOut(s.app, "pion");
      assert.ok(readFileSync(join(s.app, "station", "stillfail-runner")).equals(readFileSync(runner)), `${hop}: the release's own runner`);
      assert.deepEqual(readdirSync(join(s.app, "station")).filter((name) => name.endsWith(".next")), [], hop);
      assert.ok(!existsSync(join(s.app, "station", "main.js")), `${hop}: no main.js`);
      s.child.kill("SIGUSR2");
      at = `${hop}: handover`;
      const next = await whenStation(s, `${hop}: the next process took over`, () => s.takenOver()[seen], 60_000);
      assert.notEqual(next, before, `${hop}: new PID took over`);
      assert.ok(handingOver(s, before, next), `${hop}: missing paired handover log from ${before} to ${next}`);
      assertRetired(s.logs(), before, hop);
      // lifecycle.pion:136 publishes takeover only after retiring child exit is reaped.
      assert.ok(!alive(before), `${hop}: the process before (${before}) still alive after takeover`);
      await whenStation(s, `${hop}: mesh listening`, () => s.meshPorts()[seenMesh], 30_000);
      await whenStation(s, `${hop}: member door serving`, () => s.memberDoorServing() > seenServing, 30_000);
      const failed = s.said.split("\n").filter((l) => /memory is not carried over|carried over is not taken up/.test(l));
      assert.deepEqual(failed, [], `${hop}: every part's memory carried over and taken up: ${failed.join("\n")}`);
      const cmd = commandOf(next);
      assert.ok(cmd.includes("stillfail-station-pion") && !cmd.includes("main.js"), `${hop}: the process serving is the release's: ${cmd}`);
      assert.equal(sha256File(`/proc/${next}/exe`), candidateSha, `${hop}: serving process must execute candidate binary`);
      await twins.connect(s);

      at = `${hop}: keyed message replay`;
      const text = i === 0 ? "do: chain-start" : "do: chain-0";
      const key = i === 0 ? "prev-pion-home-send" : "pion-home-send";
      const replay = await s.ask("POST", `/threads/${made.thread}/messages`, { text }, { "idempotency-key": key });
      assert.equal(replay.status, 200, replay.text);
      const dbCount = s.db();
      try {
        assert.equal((dbCount.prepare("SELECT count(*) AS n FROM entries WHERE thread=? AND text=?").get(made.thread, text) as { n: number }).n, 1, at);
      } finally {
        dbCount.close();
      }

      // the event stream taken up where it was: resumed header, replay-end, no missed, strictly newer same-run ids, marker once
      at = `${hop}: events`;
      stream = await events(s, lastId);
      assert.equal(headerOf(stream, "stillfail-resumed"), "1", `${hop}: expected stillfail-resumed: 1, got ${JSON.stringify(stream.head.headers)}`);
      await toldFrame(stream, s.name, (f) => f.event === "replay-end", `${hop}: replay-end frame`);
      const allFrames = parseSseFrames(stream.text());
      const replayEnd = allFrames.findIndex((f) => f.event === "replay-end");
      assert.ok(replayEnd >= 0, `${hop}: missing replay-end frame`);
      const replayed = allFrames.slice(0, replayEnd);
      assert.ok(!replayed.some((f) => f.event === "missed"), `${hop}: nothing missed: ${JSON.stringify(replayed)}`);
      for (const f of replayed) {
        if (f.id === undefined) continue;
        const c = parseCursor(f.id);
        assert.equal(c.run, lastCursor.run, `${hop}: replayed run changed: ${f.id} vs ${lastId}`);
        assert.ok(c.seq > lastCursor.seq, `${hop}: replayed seq not strictly greater than ${lastCursor.seq}: ${f.id}`);
      }
      const markerHits = replayed.filter((f) => f.event === "chat-changed" && f.id === markerId && threadOf(f) === marker.thread);
      assert.equal(markerHits.length, 1, `${hop}: expected marker ${markerId} once in replay, got ${JSON.stringify(markerHits)}`);

      // the session's next turn, under the next process
      at = `${hop}: turn`;
      const [said] = await turn(twins, [made], `chain-${i}`, [
        ["list", mcp(1, "job_list", {})],
        ["post", mcp(2, "chat_post", { to: "$TO", text: `hop ${i}`, kind: "all_done", done: `hop ${i} answered` })],
      ], undefined, i === 0 ? "pion-home-send" : undefined);
      assert.match(JSON.stringify(said!.post), /all_done/, `${hop}: the session's next turn posted`);
      assert.match(JSON.stringify(said!.list), new RegExp(job.id), `${hop}: the job listed`);
      // the job still running, in the group it had, that group alive
      const j = jobRow();
      assert.equal(j.state, "running", `${hop}: ${JSON.stringify(j)}`);
      assert.equal(j.pgid, job.pgid, `${hop}: the job's group`);
      assert.ok(alive(job.pgid!), `${hop}: the job's group ${job.pgid} alive`);
      await whenStation(s, `${hop}: health.json of the process serving`, () => readJson(join(s.data, "run", "health.json"))?.pid === next, 30_000, [join(s.data, "run")], () => JSON.stringify(readJson(join(s.data, "run", "health.json"))));
    }
    stream.close();
    const db = s.db();
    try {
      const t = db.prepare("SELECT declared FROM turns WHERE session_key = ? AND ended_at IS NOT NULL ORDER BY started_at").all(made.key) as { declared: string | null }[];
      assert.ok(t.filter((x) => x.declared === "all_done").length >= 1 + hops.length, JSON.stringify(t));
    } finally {
      db.close();
    }
    at = "stop";
    s.child.kill("SIGTERM");
    assert.equal(await withTimeout(s.ended, 30_000, "SIGTERM exit"), 0, s.tail());
  } catch (e) {
    const said = twins.stations.map((x) => `\n--- ${x.kind} ---\n${x.said.slice(-1500)}`).join("");
    throw new Error(`[at ${at}] ${(e as Error).message}${said}`, { cause: e });
  } finally {
    await twins.stop();
  }
});

test("a turn under way handed over by the launcher from previous stable Pion to candidate completes once", { skip: skipPrevPion, timeout: 240_000 }, async () => {
  const prevPionSha = sha256File(join(prevPionRelease, "station", "stillfail-station-pion"));
  const candidateSha = sha256File(stationBinary!);
  assert.notEqual(prevPionSha, candidateSha, "previous stable Pion and candidate must be distinct binaries");

  const twins = new Twins();
  let at = "start";
  try {
    await twins.start(["prev-pion"]);
    const s = twins.stations[0]!;
    assert.ok(!existsSync(join(s.app, "station", "main.js")), "prev-pion layout has no main.js");
    const firstPid = s.takenOver()[0]!;
    assert.equal(sha256File(`/proc/${firstPid}/exe`), prevPionSha, "initial serving process must execute previous stable Pion binary");

    const said = await s.ask("POST", "/sessions", { runtime: "claude", profile: "cc" });
    assert.equal(said.status, 200, said.text);
    const made: Made = { key: said.json.key, thread: said.json.thread?.id ?? said.json.thread?.thread?.id };
    // (named first, so no title's nudge follows the held turn below)
    await turn(twins, [made], "named", [["post", mcp(1, "chat_post", { to: "$TO", text: "named", title: "Held turn", kind: "all_done", done: "named" })]]);
    const namedTurns = (() => {
      const db = s.db();
      try { return db.prepare("SELECT id FROM turns WHERE session_key = ?").all(made.key) as { id: string }[]; } finally { db.close(); }
    })();
    assert.equal(namedTurns.length, 1, `expected one named turn, got ${JSON.stringify(namedTurns)}`);
    const namedTurnId = namedTurns[0]!.id;

    const hop = "prev-pion → candidate";
    const name = "held-0";
    const releaseFifo = join(s.out, `release-${name}.fifo`);
    const gate = createReleaseGate(releaseFifo);
    try {
      writeFileSync(
        join(twins.scripts, `${name}.sh`),
        `exec 3< "${releaseFifo}"\n/bin/echo started > "$FAKE_OUT/started-${name}"\nIFS= read -r token <&3 || exit 1\nexec 3<&-\n[ "$token" = "go" ] || exit 1\n`
          + script([["post", mcp(1, "chat_post", { to: "$TO", text: "held 0", kind: "all_done", done: "held 0 done" })]]),
      );
      at = `${hop}: the turn under way`;
      const sent = await s.ask("POST", `/threads/${made.thread}/messages`, { text: `do: ${name}` });
      assert.ok(sent.status >= 200 && sent.status < 300, sent.text);
      await whenStation(s, `${hop}: the agent holding its turn`, () => existsSync(join(s.out, `started-${name}`)), 30_000, [s.out]);
      const open = s.db();
      const held = (() => {
        try { return open.prepare("SELECT id FROM turns WHERE session_key = ? AND ended_at IS NULL").all(made.key) as { id: string }[]; } finally { open.close(); }
      })();
      assert.equal(held.length, 1, `${hop}: one turn under way: ${JSON.stringify(held)}`);
      const heldTurnId = held[0]!.id;
      assert.notEqual(heldTurnId, namedTurnId, `${hop}: held turn must differ from named turn`);

      const before = s.takenOver().at(-1)!;
      const seen = s.takenOver().length;
      const seenMesh = s.meshPorts().length;
      const seenServing = s.memberDoorServing();
      Twins.layOut(s.app, "pion");
      s.child.kill("SIGUSR2");
      at = `${hop}: handover`;
      const next = await whenStation(s, `${hop}: the next process took over`, () => s.takenOver()[seen], 60_000);
      assert.notEqual(next, before, `${hop}: new PID took over`);
      assert.ok(handingOver(s, before, next), `${hop}: missing paired handover log from ${before} to ${next}`);
      assertRetired(s.logs(), before, hop);
      assert.ok(!alive(before), `${hop}: the process before (${before}) still alive after takeover`);
      await whenStation(s, `${hop}: mesh listening`, () => s.meshPorts()[seenMesh], 30_000);
      await whenStation(s, `${hop}: member door serving`, () => s.memberDoorServing() > seenServing, 30_000);
      const failed = s.said.split("\n").filter((l) => /memory is not carried over|carried over is not taken up/.test(l));
      assert.deepEqual(failed, [], `${hop}: every part's memory carried over and taken up: ${failed.join("\n")}`);
      const cmd = commandOf(next);
      assert.ok(cmd.includes("stillfail-station-pion") && !cmd.includes("main.js"), `${hop}: the process serving is the release's: ${cmd}`);
      assert.equal(sha256File(`/proc/${next}/exe`), candidateSha, `${hop}: serving process must execute candidate binary`);
      await twins.connect(s);
      const mid = s.db();
      try {
        const row = mid.prepare("SELECT ended_at FROM turns WHERE id = ?").get(heldTurnId) as { ended_at: number | null };
        assert.equal(row.ended_at, null, `${hop}: the turn still under way under the next process`);
      } finally {
        mid.close();
      }

      at = `${hop}: the turn's end`;
      const turnStream = await events(s);
      try {
        gate.release();
        await whenStation(
          s,
          `${hop}: agent script finished`,
          () => readdirSync(s.out).some((f) => f.endsWith("-done") && readFileSync(join(s.out, f), "utf8").split("\n").includes(name)),
          60_000,
          [s.out],
        );
        await whenStation(s, `${hop}: the turn ended with its state`, () => settled(s, made.key), 60_000, [s.data, s.out]);
      } finally {
        turnStream.close();
      }
      const db = s.db();
      try {
        const t = db.prepare("SELECT outcome, declared, ended_at FROM turns WHERE id = ?").get(heldTurnId) as { outcome: string | null; declared: string | null; ended_at: number | null };
        assert.deepEqual({ outcome: t.outcome, declared: t.declared }, { outcome: "completed", declared: "all_done" }, `${hop}: ${JSON.stringify(t)}`);
        const extra = db.prepare("SELECT id, kind FROM turns WHERE session_key = ? AND id NOT IN (?, ?)").all(made.key, namedTurnId, heldTurnId);
        assert.deepEqual(extra, [], `${hop}: no extra turn (no message given again, no nudge)`);
      } finally {
        db.close();
      }
      const prompts = readdirSync(s.out).filter((f) => f.endsWith("-prompt.json") && readFileSync(join(s.out, f), "utf8").includes(`do: ${name}`));
      assert.equal(prompts.length, 1, `${hop}: the message given once: ${prompts.join(", ")}`);
      const ran = readdirSync(s.out).filter((f) => f.endsWith("-done")).flatMap((f) => readFileSync(join(s.out, f), "utf8").split("\n")).filter((x) => x === name);
      assert.equal(ran.length, 1, `${hop}: the agent ran it once`);

      at = "stop";
      s.child.kill("SIGTERM");
      assert.equal(await withTimeout(s.ended, 30_000, "SIGTERM exit"), 0, s.tail());

      // Confirm durable single-completion state after graceful shutdown.
      const post = s.db();
      try {
        const entryCount = (post.prepare("SELECT count(*) AS n FROM entries WHERE thread = ? AND text = 'held 0'").get(made.thread) as { n: number }).n;
        assert.equal(entryCount, 1, `${hop}: expected exactly 1 'held 0' entry after SIGTERM`);
        const allTurns = post.prepare("SELECT id, outcome, declared, ended_at FROM turns WHERE session_key = ?").all(made.key) as { id: string; outcome: string | null; declared: string | null; ended_at: number | null }[];
        assert.deepEqual(allTurns.map((x) => x.id).sort(), [namedTurnId, heldTurnId].sort(), `${hop}: expected exact turns after SIGTERM: ${JSON.stringify(allTurns)}`);
        const heldPost = allTurns.find((x) => x.id === heldTurnId)!;
        assert.ok(heldPost.ended_at !== null && heldPost.outcome === "completed" && heldPost.declared === "all_done", `${hop}: held turn after SIGTERM: ${JSON.stringify(heldPost)}`);
        const extra = post.prepare("SELECT id, kind FROM turns WHERE session_key = ? AND id NOT IN (?, ?)").all(made.key, namedTurnId, heldTurnId);
        assert.deepEqual(extra, [], `${hop}: no extra turn persisted after SIGTERM`);
      } finally {
        post.close();
      }
    } finally {
      gate.close();
    }
  } catch (e) {
    const said = twins.stations.map((x) => `\n--- ${x.kind} ---\n${x.said.slice(-3000)}`).join("");
    throw new Error(`[at ${at}] ${(e as Error).message}${said}`, { cause: e });
  } finally {
    await twins.stop();
  }
});

test("release gate returns cleanly without blocking when its reader exits early", { skip: process.platform === "win32" && "mkfifo is Unix-only", timeout: 10_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "release-gate-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fifo = join(dir, "gate.fifo");
  const continued = join(dir, "continued");
  const gate = createReleaseGate(fifo);
  try {
    const child = spawn("/bin/sh", ["-c", 'exec 3< "$1"; exec 3<&-; exit 17; IFS= read -r token <&3 || exit 1; [ "$token" = "go" ] && : > "$2"', "_", fifo, continued], { stdio: "ignore" });
    const code = await withTimeout(new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (c) => resolve(c));
    }), 5_000, "early reader exit");
    assert.equal(code, 17);
    gate.release();
    gate.close();
    gate.close();
    assert.equal(existsSync(continued), false, "exited reader must not continue");
    assert.throws(() => gate.release(), /already closed/);
  } finally {
    gate.close();
  }
});
