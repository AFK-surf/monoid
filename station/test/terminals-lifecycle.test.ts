import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Viewer } from "../src/mesh/credential.ts";
import { frame } from "../src/mesh/screens.ts";
import type { Stream } from "../src/mesh/native.ts";
import { TerminalLink, type Wire, runnerWire } from "../src/terminals/link.ts";
import { KIND, MOST, TerminalRefused, Terminals } from "../src/terminals/terminals.ts";

class FakeRunner {
  sent: any[] = [];
  #lines: ((m: any) => void)[] = [];
  #closes: (() => void)[] = [];
  writeError: Error | null = null;
  readonly wire: Wire = {
    write: (line) => {
      if (this.writeError) throw this.writeError;
      this.sent.push(JSON.parse(line));
    },
    end: () => undefined,
    on: (event: "line" | "close", f: any) => void (event === "line" ? this.#lines.push(f) : this.#closes.push(f)),
  };
  #at = 0;
  say(m: any) {
    for (const f of [...this.#lines]) f(m);
  }
  out(text: string) {
    const data = Buffer.from(text);
    this.say({ op: "out", stream: "out", at: this.#at, data: data.toString("base64") });
    this.#at += data.length;
  }
  get at() {
    return this.#at;
  }
  screen(text: string, at = this.#at) {
    this.say({ op: "screen", at, data: Buffer.from(text).toString("base64") });
  }
  ops(op: string) {
    return this.sent.filter((m) => m.op === op);
  }
}

class FakeStream implements Stream {
  written: Buffer[] = [];
  writesAfterFinish = 0;
  #in: (Buffer | null)[] = [];
  #wait: ((b: Buffer | null) => void) | null = null;
  finished = false;
  async read() {
    const next = this.#in.shift();
    if (next !== undefined) return next;
    return new Promise<Buffer | null>((resolve) => (this.#wait = resolve));
  }
  async write(bytes: Buffer) {
    if (this.finished) this.writesAfterFinish++;
    this.written.push(bytes);
  }
  async finish() {
    this.finished = true;
  }
  async stopped() {
    return null;
  }
  async reset() {}
  send(b: Buffer | null) {
    if (this.#wait) {
      const w = this.#wait;
      this.#wait = null;
      w(b);
    } else this.#in.push(b);
  }
  answered(): { head: any; frames: { kind: number; payload: Buffer }[] } {
    const all = Buffer.concat(this.written);
    const nl = all.indexOf(10);
    const head = JSON.parse(all.subarray(0, nl).toString());
    const frames: { kind: number; payload: Buffer }[] = [];
    let rest = all.subarray(nl + 1);
    while (rest.length >= 5) {
      const n = rest.readUInt32BE(1);
      frames.push({ kind: rest[0]!, payload: rest.subarray(5, 5 + n) });
      rest = rest.subarray(5 + n);
    }
    return { head, frames };
  }
  shown() {
    return this.answered().frames.filter((f) => f.kind === KIND.screen || f.kind === KIND.out).map((f) => `${f.kind === KIND.screen ? "screen" : "out"}:${f.payload.toString()}`);
  }
}

const viewer = (name: string): Viewer => ({ sub: name, email: `${name}@x`, name, role: "member", workspace: "w1", device: `${name}-device` });
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

test("overlapping giveScreen calls on back-to-back resize do not throw on null pending or emit stale screen", async () => {
  const runners: FakeRunner[] = [];
  let n = 0;
  const terminals = new Terminals({
    home: "/home/a",
    chatDir: () => undefined,
    newId: () => `term-${++n}`,
    changed: () => undefined,
    gone: () => undefined,
    async start() {
      const r = new FakeRunner();
      runners.push(r);
      return new TerminalLink(r.wire);
    },
  });

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    const s1 = new FakeStream();
    const v1 = terminals.answer(s1, Buffer.alloc(0), { method: "POST", path: "/admin/api/terminals/new/view", terminal: { cols: 80, rows: 24 } }, viewer("alice"));
    await flush();
    assert.equal(runners.length, 1);
    const r = runners[0]!;
    assert.equal(r.ops("screen").length, 1);
    r.screen("init", 0);
    await flush();

    // Watcher connects (screen request #2 is in flight) while output arrives, then alice resizes (screen request #3 overlaps #2).
    const s2 = new FakeStream();
    const v2 = terminals.answer(s2, Buffer.alloc(0), { method: "POST", path: "/admin/api/terminals/term-1/view", terminal: { cols: 80, rows: 24, control: false } }, viewer("bob"));
    await flush();
    assert.equal(r.ops("screen").length, 2);
    r.out("first-");
    s1.send(frame(KIND.resize, Buffer.from(JSON.stringify({ cols: 100, rows: 30 }))));
    await flush();
    assert.equal(r.ops("screen").length, 3);
    r.out("second");

    // Stale screen #2 resolves first, then fresh screen #3 resolves (covering "first-" only, leaving "second" past screen).
    r.screen("stale-80x24", 0);
    await flush();
    r.screen("fresh-100x30", 6);
    await flush();
    await flush();

    assert.deepEqual(unhandled, [], `unexpected unhandled rejections: ${unhandled.map(String).join("; ")}`);
    assert.deepEqual(s2.shown(), ["screen:fresh-100x30", "out:second"]);

    s1.send(null);
    s2.send(null);
    await Promise.all([v1, v2]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("late screen resolution after viewer stream teardown does not write past stream.finish()", async () => {
  const runners: FakeRunner[] = [];
  let n = 0;
  const terminals = new Terminals({
    home: "/home/a",
    chatDir: () => undefined,
    newId: () => `term-${++n}`,
    changed: () => undefined,
    gone: () => undefined,
    async start() {
      const r = new FakeRunner();
      runners.push(r);
      return new TerminalLink(r.wire);
    },
  });

  const s1 = new FakeStream();
  const v1 = terminals.answer(s1, Buffer.alloc(0), { method: "POST", path: "/admin/api/terminals/new/view", terminal: { cols: 80, rows: 24 } }, viewer("alice"));
  await flush();
  assert.equal(runners.length, 1);
  const r = runners[0]!;
  assert.equal(r.ops("screen").length, 1);

  // Close viewer before the runner answers the pending screen request.
  s1.send(null);
  await v1;
  assert.equal(s1.finished, true);

  // Runner replies late: view must ignore the screen and never write after stream.finish().
  r.screen("too-late", 0);
  await flush();
  await flush();
  assert.equal(s1.writesAfterFinish, 0, "must not write terminal frames after stream.finish()");
});

test("concurrent open() calls reserve slots up front and never exceed MOST", async () => {
  const pendingStarts: { resolve: () => void; reject: (e: Error) => void }[] = [];
  let n = 0;
  const terminals = new Terminals({
    home: "/home/a",
    chatDir: () => undefined,
    newId: () => `term-${++n}`,
    changed: () => undefined,
    gone: () => undefined,
    start() {
      return new Promise<TerminalLink>((resolve, reject) => {
        pendingStarts.push({
          resolve: () => resolve(new TerminalLink(new FakeRunner().wire)),
          reject,
        });
      });
    },
  });

  const attempts = Array.from({ length: MOST + 3 }, (_, i) =>
    terminals.open({ cols: 80, rows: 24, by: `u${i}`, workspace: "w1" }),
  );
  // Only MOST runners may start concurrently; the extra 3 must be refused immediately with 429.
  assert.equal(pendingStarts.length, MOST, `must start at most ${MOST} runners concurrently`);

  // Fail the first start to verify the reserved slot is released on error, then open one replacement.
  pendingStarts[0]!.reject(new Error("spawn failed"));
  for (let i = 1; i < pendingStarts.length; i++) pendingStarts[i]!.resolve();

  const results = await Promise.allSettled(attempts);
  const fulfilled = results.filter((r) => r.status === "fulfilled");
  const refused429 = results.filter((r) => r.status === "rejected" && r.reason instanceof TerminalRefused && r.reason.status === 429);
  assert.equal(fulfilled.length, MOST - 1);
  assert.equal(refused429.length, 3);
  assert.equal(terminals.list("w1").length, MOST - 1);

  // Released slot allows opening the MOST-th terminal.
  const replacement = terminals.open({ cols: 80, rows: 24, by: "replacement", workspace: "w1" });
  assert.equal(pendingStarts.length, MOST + 1);
  pendingStarts.at(-1)!.resolve();
  await replacement;
  assert.equal(terminals.list("w1").length, MOST);
});

test("answer refuses malformed percent-encoded terminal id with 404 instead of throwing URIError", async () => {
  const terminals = new Terminals({
    home: "/home/a",
    chatDir: () => undefined,
    newId: () => "term-1",
    changed: () => undefined,
    gone: () => undefined,
    async start() {
      return new TerminalLink(new FakeRunner().wire);
    },
  });

  const s = new FakeStream();
  await assert.doesNotReject(() =>
    terminals.answer(s, Buffer.alloc(0), { method: "POST", path: "/admin/api/terminals/%E0%A4%A/view", terminal: { cols: 80, rows: 24 } }, viewer("alice")),
  );
  assert.equal(s.answered().head.status, 404);
});

test("TerminalLink rejects malformed screen replies, removes failed screen waiters, and isolates listener throws", async () => {
  const r = new FakeRunner();
  const link = new TerminalLink(r.wire);

  // 1. Malformed screen reply must reject the waiter immediately instead of hanging forever.
  const malformed = link.screen().then(
    () => ({ ok: true as const }),
    (err: Error) => ({ ok: false as const, message: err.message }),
  );
  r.say({ op: "screen", at: "not-a-number" });
  const outcome = await Promise.race([malformed, flush().then(() => ({ ok: "hung" as const }))]);
  assert.deepEqual(outcome, { ok: false, message: "malformed screen reply" });

  // 2. Synchronous wire.write throw must reject and pop its waiter so the next valid screen() gets its own reply.
  r.writeError = new Error("EPIPE");
  await assert.rejects(link.screen(), /EPIPE/);
  r.writeError = null;
  const good = link.screen();
  r.screen("ok-screen", 7);
  const shown = await good;
  assert.equal(shown.at, 7);
  assert.equal(shown.data.toString("utf8"), "ok-screen");

  // 3. One throwing listener or ended callback must not skip remaining callbacks.
  const seenOut: string[] = [];
  link.listen(() => { throw new Error("boom out"); });
  link.listen((out) => seenOut.push(out.bytes.toString("utf8")));
  r.out("hello");
  assert.deepEqual(seenOut, ["hello"]);

  const seenEnd: number[] = [];
  link.ended(() => { throw new Error("boom end"); });
  link.ended((e) => seenEnd.push(e?.code ?? -1));
  r.say({ op: "exit", code: 0, signal: null });
  assert.deepEqual(seenEnd, [0]);
});

test("runnerWire decodes multi-byte UTF-8 JSON characters split across socket chunks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sf-term-wire-"));
  const sockPath = join(dir, "runner.sock");
  const server = createServer((conn) => {
    const outLine = Buffer.from(`${JSON.stringify({ op: "out", stream: "out", at: 0, data: Buffer.from("x").toString("base64") })}\n`, "utf8");
    const errLine = Buffer.from(`${JSON.stringify({ op: "error", error: "连接断开" })}\n`, "utf8");
    const kanjiOffset = errLine.indexOf(Buffer.from("连", "utf8"));
    let buf = "";
    // Send outLine + first byte of 3-byte UTF-8 "连"; wait for TerminalLink's ack (proving chunk 1 was read), then send the rest.
    conn.write(Buffer.concat([outLine, errLine.subarray(0, kanjiOffset + 1)]));
    conn.on("data", (d) => {
      buf += d.toString("utf8");
      if (buf.includes("\"op\":\"ack\"")) {
        conn.end(errLine.subarray(kanjiOffset + 1));
      }
    });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(sockPath, () => resolve());
    });
    const wire = runnerWire({ id: "t", runner: 1, pid: 1, pgid: 1, startedAt: 0, program: "sh", args: [], socket: sockPath });
    const link = new TerminalLink(wire);
    const errPromise = link.screen().then(
      () => "",
      (err: Error) => err.message,
    );
    const closed = new Promise<void>((resolve) => wire.on("close", resolve));
    const got = await errPromise;
    await closed;
    assert.equal(got, "连接断开");
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
