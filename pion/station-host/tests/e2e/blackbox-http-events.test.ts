// Black-box HTTP member-door parity tests (Batch 6E): events.test.ts
// (GET /events SSE baseline handshake, live workspace-scoped thread fan-out, viewer-scoped hidden
// mark isolation, cross-workspace isolation between home and joined, ?since= replay of missed events,
// and unknown-run missed event)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

interface SseEvent {
  id?: string;
  event?: string;
  data?: string;
}

class SseStream {
  private stream: any;
  private reader: LineReader;
  private textBuf = "";
  readonly events: SseEvent[] = [];
  private waiters: Array<() => void> = [];
  private closed = false;
  private pump: Promise<void>;

  constructor(stream: any, reader: LineReader) {
    this.stream = stream;
    this.reader = reader;
    this.pump = this.run();
  }

  private async run() {
    try {
      for (;;) {
        const chunk = await this.reader.chunk();
        if (chunk === null) break;
        this.textBuf += chunk.toString("utf8");
        for (;;) {
          const sep = this.textBuf.indexOf("\n\n");
          if (sep < 0) break;
          const block = this.textBuf.slice(0, sep);
          this.textBuf = this.textBuf.slice(sep + 2);
          const ev: SseEvent = {};
          for (const line of block.split("\n")) {
            if (line.startsWith("id: ")) ev.id = line.slice(4).trim();
            else if (line.startsWith("event: ")) ev.event = line.slice(7).trim();
            else if (line.startsWith("data: ")) ev.data = ev.data === undefined ? line.slice(6) : `${ev.data}\n${line.slice(6)}`;
          }
          if (ev.id !== undefined || ev.event !== undefined || ev.data !== undefined) {
            this.events.push(ev);
            const ws = this.waiters.splice(0);
            for (const w of ws) w();
          }
        }
      }
    } catch {
      // Stream closed during teardown.
    } finally {
      this.closed = true;
      const ws = this.waiters.splice(0);
      for (const w of ws) w();
    }
  }

  async waitFor(pred: (ev: SseEvent) => boolean, label: string, timeoutMs = 15000): Promise<SseEvent> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const hit = this.events.find(pred);
      if (hit) return hit;
      if (this.closed) throw new Error(`SSE stream closed before ${label}; seen=${JSON.stringify(this.events.map((e) => ({ id: e.id, event: e.event })))}`);
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`timed out waiting for SSE ${label}; seen=${JSON.stringify(this.events.map((e) => ({ id: e.id, event: e.event })))}`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(left, 200));
        this.waiters.push(() => { clearTimeout(timer); resolve(); });
      });
    }
  }

  async close() {
    try { await this.stream.finish(); } catch {}
    await this.pump.catch(() => {});
  }
}

async function openSse(conn: any, path: string, headers: Record<string, string> = {}) {
  const stream = await conn.openBi();
  await writeLine(stream, { method: "GET", path: "/admin/api" + path, headers: { "stillfail-lang": "en", ...headers } });
  await stream.finish();
  const reader = new LineReader(stream);
  const head = await reader.line();
  assert.equal(head.status, 200, `expected 200 for ${path}, got ${JSON.stringify(head)}`);
  return new SseStream(stream, reader);
}

test("blackbox HTTP: GET /events SSE streams live deltas, isolates viewers & workspaces, and replays via ?since=", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));

  const station = await launch(a.data, a.app, {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const eps = [await bound(), await bound(), await bound()];
  const streams: SseStream[] = [];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const alice = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-alice", email: "alice@example.com" }));
    const bob = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "member", { sub: "u-bob", email: "bob@example.com" }));
    const carol = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "u-carol", email: "carol@example.com" }));
    assert.ok(alice.helloReply.ok && bob.helloReply.ok && carol.helloReply.ok);

    const ask = async (c: typeof alice, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    // 1. Open SSE streams for Alice (w1), Bob (w1), Carol (w2) and confirm initial `made` + cursor `id` baseline.
    // (Fresh streams without `?since=` intentionally omit `event: overview`; resuming streams emit it.)
    const sseAlice = await openSse(alice.conn, "/events");
    const sseBob = await openSse(bob.conn, "/events");
    const sseCarol = await openSse(carol.conn, "/events");
    streams.push(sseAlice, sseBob, sseCarol);

    for (const [label, s] of [["alice", sseAlice], ["bob", sseBob], ["carol", sseCarol]] as const) {
      const made = await s.waitFor((e) => e.event === "made", `${label} made`);
      assert.deepEqual(JSON.parse(made.data!), { rows: true, marks: true, shared: true });
      const cursor = await s.waitFor((e) => Boolean(e.id) && !e.event, `${label} initial cursor id`);
      assert.match(cursor.id!, /^[^.]+\.\d+$/, `unexpected initial cursor id for ${label}: ${cursor.id}`);
    }

    // 2. Create a session in w1 and classify it -> Alice and Bob both receive workspace-scoped `event: thread`; Carol (w2) does not.
    const c1 = await ask(alice, "POST", "/sessions", { runtime: "claude", profile: "cc", title: "W1LiveEventChat" });
    assert.equal(c1.status, 200, c1.text);
    const thread1 = c1.json.thread.id as number;
    assert.equal((await ask(alice, "PUT", `/threads/${thread1}/classification`, { project: "Alpha" })).status, 200);

    const aliceEv1 = await sseAlice.waitFor((e) => e.event === "thread" && !!e.data && e.data.includes(`"id":${thread1}`), "alice w1 thread event");
    const bobEv1 = await sseBob.waitFor((e) => e.event === "thread" && !!e.data && e.data.includes(`"id":${thread1}`), "bob w1 thread event");
    assert.ok(aliceEv1.id && bobEv1.id, "live events must carry event ids");

    // 3. Alice sets a personal `hidden` mark -> Alice receives `event: hidden`, Bob does NOT.
    const hideRes = await ask(alice, "PUT", `/threads/${thread1}/hidden`, { hidden: true });
    assert.equal(hideRes.status, 200, hideRes.text);
    const aliceHidden = await sseAlice.waitFor((e) => e.event === "hidden" && !!e.data && e.data.includes(`"thread":${thread1}`), "alice personal hidden mark");
    assert.ok(aliceHidden.id, "hidden event must carry an id");

    // Trigger a shared `thread` event on a second w1 chat as a barrier for Bob, and a w2 `thread` event as a barrier for Carol.
    const c2 = await ask(alice, "POST", "/sessions", { runtime: "claude", profile: "cc", title: "W1BarrierChat" });
    assert.equal(c2.status, 200, c2.text);
    const thread2 = c2.json.thread.id as number;
    assert.equal((await ask(alice, "PUT", `/threads/${thread2}/classification`, { project: "Alpha" })).status, 200);
    await sseBob.waitFor((e) => e.event === "thread" && !!e.data && e.data.includes(`"id":${thread2}`), "bob w1 barrier event");
    assert.ok(
      !sseBob.events.some((e) => e.event === "hidden" && !!e.data && e.data.includes(`"thread":${thread1}`)),
      `Bob must not receive Alice's personal hidden mark: ${JSON.stringify(sseBob.events.filter((e) => e.event === "hidden"))}`,
    );

    const cw2 = await ask(carol, "POST", "/sessions", { runtime: "claude", profile: "cc", title: "W2BarrierChat" });
    assert.equal(cw2.status, 200, cw2.text);
    const threadW2 = cw2.json.thread.id as number;
    assert.equal((await ask(carol, "PUT", `/threads/${threadW2}/classification`, { project: "Gamma" })).status, 200);
    await sseCarol.waitFor((e) => e.event === "thread" && !!e.data && e.data.includes(`"id":${threadW2}`), "carol w2 barrier event");
    assert.ok(
      !sseCarol.events.some((e) => e.event === "thread" && !!e.data && (e.data.includes(`"id":${thread1}`) || e.data.includes(`"id":${thread2}`))),
      "Carol (w2) must not receive w1 thread events",
    );

    // 4. Replay via ?since=<lastId>: create a 3rd w1 chat + classification, then open a fresh stream from aliceEv1.id -> replays thread2 & thread3 without `missed`.
    const c3 = await ask(alice, "POST", "/sessions", { runtime: "claude", profile: "cc", title: "W1ReplayChat" });
    assert.equal(c3.status, 200, c3.text);
    const thread3 = c3.json.thread.id as number;
    assert.equal((await ask(alice, "PUT", `/threads/${thread3}/classification`, { project: "Alpha" })).status, 200);

    const sseReplay = await openSse(alice.conn, `/events?since=${encodeURIComponent(aliceEv1.id!)}`);
    streams.push(sseReplay);
    await sseReplay.waitFor((e) => e.event === "thread" && !!e.data && e.data.includes(`"id":${thread3}`), "replay thread3");
    await sseReplay.waitFor((e) => e.event === "overview", "replay overview on ?since= reconnect");
    assert.ok(sseReplay.events.some((e) => e.event === "thread" && !!e.data && e.data.includes(`"id":${thread2}`)), "replay must include intermediate thread2");
    assert.ok(!sseReplay.events.some((e) => e.event === "missed"), "valid ?since= must not emit missed");

    // 5. Unknown run id in ?since= -> emits `event: missed`.
    const sseMissed = await openSse(alice.conn, "/events?since=deadbeef.9999");
    streams.push(sseMissed);
    await sseMissed.waitFor((e) => e.event === "missed", "unknown-run missed event");
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await Promise.all(streams.map((s) => s.close()));
    await station.stop();
  }
});
