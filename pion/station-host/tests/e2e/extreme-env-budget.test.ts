// Full station, including the chat_list worker's fresh SQLite connection per ask.
// The SQL observer in search_chats_cache_test.pion counts actual fills and rows.
// Here a second pass over the text would also exceed the per-ask read budget.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, statfsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { diskLowResume } from "../../../../station/test/support/ops/disk-marks.ts";
import { binary, binOf, fresh, given, launch, plane, readJson, setupRetireHarness, skip, stationDir } from "./fault-replica-retire-harness.ts";
import { makeGrantKeysAndSigner } from "./member-door.ts";

setupRetireHarness();
const MB = 1024 * 1024;

// Run the embedded reader on the same store while the station performs a message and job search.
async function jobEnds(data: string) {
  const reader = spawn(binary!, ["--pion-reader", "--data", data, "--sep", "/"], { stdio: ["pipe", "pipe", "inherit"] });
  const closed = once(reader, "close");
  const chunks: Buffer[] = [];
  reader.stdout.on("data", chunk => chunks.push(chunk));
  reader.stdin.end(JSON.stringify({
    id: 1, op: "internalJobsEnds", args: { ids: ["sample"], withNotices: true },
    lang: "en", names: [], processes: [], clientKeys: [],
  }) + "\n");
  assert.equal((await closed)[0], 0);
  const output = Buffer.concat(chunks);
  const head = output.indexOf(10) + 1;
  const body = output.indexOf(10, head) + 1;
  const frame = JSON.parse(output.subarray(head, body).toString());
  assert.equal(frame.id, 1);
  assert.equal(typeof frame.bytes, "number");
  const rows = JSON.parse(output.subarray(body, body + frame.bytes).toString());
  assert.equal(rows.sample.notices[0].text, "finished");
}

test("extreme: one cold corpus, bounded overflow reads and mixed job search after a low disk restart", {
  skip: process.platform !== "linux" ? "Linux process accounting" : skip, timeout: 10_000,
}, async t => {
  const { sample, io, threadReads } = await import("../steady/linux.ts");
  const hz = Number(execFileSync("getconf", ["CLK_TCK"]));
  const { grantKeys } = makeGrantKeysAndSigner();
  for (const overflow of [false, true]) {
    const a = stationDir({ language: "en" });
    const peers = [{ id: a.id, name: "bench", ips: [] as string[] }];
    const membership = { workspace: "w1", workspace_name: "Home", name: "bench", peers, grant_keys: grantKeys, joined: [] };
    const p = await plane(() => ({ ...membership, workspaces: [] }));
    mkdirSync(join(a.data, "mesh"), { recursive: true });
    writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({
      ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [],
    }));
    const marker = join(a.data, "run", "disk-low.json");
    mkdirSync(join(a.data, "run"), { recursive: true });
    writeFileSync(marker, '{"paused":true}\n');
    const tree = join(a.data, "sessions", "ember", "active", "workspace");
    mkdirSync(tree, { recursive: true });
    if (overflow) {
      for (let i = 0; i < 2048; i++) writeFileSync(join(tree, String(i)), "");
    }
    const station = await launch(a.data, a.app, {
      PATH: binOf("bench"), FAKE_OUT: fresh("out"), FAKE_STATION: "bench", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
    });
    try {
      const pid = station.child.pid!;
      const pinned = spawnSync("taskset", ["-apc", "0,1", String(pid)], { encoding: "utf8" });
      t.diagnostic(pinned.status === 0 ? "station CPUs 0,1" : "using inherited affinity: " + (pinned.error?.message ?? pinned.stderr));
      await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
      const disk = statfsSync(a.data);
      if (disk.bavail * disk.bsize > diskLowResume(disk.blocks * disk.bsize) + MB * 256) {
        await given("disk admission resumed", () => !existsSync(marker), station.err);
      }
      const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
      try {
        const now = Date.now();
        db.prepare("INSERT INTO sessions(key,connect,scope,runtime,profile,workspace,token,created_at,last_active_at) VALUES ('s1','chat','thread','claude','cc',?,'t1',?,?)").run(tree, now, now);
        const thread = db.prepare("INSERT INTO threads(surface,channel,thread_ts,title,created_at) VALUES ('chat','CHAT',?,?,?)");
        const entry = db.prepare("INSERT INTO entries(thread,n,kind,author_kind,author,text,at) VALUES (?,1,'message','person','p',?,?)");
        const text = "x".repeat(32768);
        db.exec("BEGIN IMMEDIATE");
        for (let i = 0; i < (overflow ? 576 : 160); i++) {
          const id = thread.run("seed-" + i, i === 0 ? "unique-target" : "ordinary", now - i).lastInsertRowid;
          entry.run(id, i === 0 ? "findthis" : text, now - i);
          if (i === 0) db.prepare("INSERT INTO thread_sessions(thread,session,connect,joined_at) VALUES (?,'s1','chat',?)").run(id, now);
        }
        db.exec(`
          INSERT INTO jobs(id,session_key,name,command,cwd,token,state,started_at,ended_at,log)
            VALUES ('sample','s1','sample','findthis','/work','token','exited',1,2,'log');
          INSERT INTO job_notices(job_id,at,text) VALUES ('sample',1,'finished');
          COMMIT`);
        // Checkpoint seeded rows into the main DB so both cold and overflow exercise
        // SQLite's checkpointed direct-overflow-read path deterministically instead
        // of racing against the station's background checkpoint.
        await given("wal checkpointed", () => (db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number }).busy === 0, station.err);
      } finally { db.close(); }

      let seq = 0;
      const ask = async (name: string, args: object) => {
        const response = await fetch(`http://127.0.0.1:${station.door}/mcp`, {
          method: "POST", headers: { "content-type": "application/json", authorization: "Bearer t1" },
          body: JSON.stringify({ jsonrpc: "2.0", id: ++seq, method: "tools/call", params: { name, arguments: args } }),
        });
        assert.equal(response.status, 200);
        const j: any = await response.json();
        assert.ok(j.result && !j.result.isError, JSON.stringify(j));
        return j.result.content[0].text as string;
      };
      const list = async () => {
        const out = await ask("chat_list", { query: "unique-target".slice(0, 4 + seq % 10), compact: true, limit: 5 });
        assert.match(out, /CHAT\/seed-0\b/);
        assert.doesNotMatch(out, /ordinary/);
      };
      // `by`: the pool that answers, its reads alone counted. The station builds its indexes from the rows given
      // above whenever it comes to them, so the whole process may read the same text again beside the asks.
      const budget = async (name: string, asks: number, readMB: number, cpuMs: number, run: () => Promise<void>, by?: string) => {
        const start = sample(pid), before = io(pid), had = by ? threadReads(pid, by) : null;
        await run();
        const end = sample(pid), after = io(pid), has = by ? threadReads(pid, by) : null;
        const ms = (end.ticks - start.ticks) * 1000 / hz / asks;
        const whole = (after.rchar - before.rchar) / asks;
        const bytes = has ? [...has].reduce((sum, [tid, n]) => sum + n - (had!.get(tid) ?? 0), 0) / asks : whole;
        t.diagnostic(JSON.stringify({ name, asks, ms, bytes, whole, rssKB: end.rss, elapsed: end.ms - start.ms }));
        assert.ok(bytes > 0, name + ": nothing read by " + (by ?? "the station"));
        assert.ok(bytes < readMB * MB, name + " read bytes/ask " + bytes);
        assert.ok(ms < cpuMs, name + " CPU ms/ask " + ms);
        assert.ok(end.rss < 768 * 1024, name + " RSS KB " + end.rss);
        assert.ok(end.ms - start.ms < 4000, name + " batch latency");
      };
      if (overflow) {
        await list();
        await budget("overflow", 6, 31, 350, async () => {
          await list();
          await list();
          await Promise.all(Array.from({ length: 4 }, list));
        }, "waits");
        assert.ok(existsSync(join(tree, "2047")), "active workspace retained");
      } else {
        await budget("cold", 8, 4, 180, async () => { await Promise.all(Array.from({ length: 8 }, list)); }, "waits");
        await budget("mixed", 1, 64, 500, async () => {
          const [result] = await Promise.all([ask("search", { query: "findthis", kinds: ["message", "job"] }), jobEnds(a.data)]);
          assert.match(result, /job sample/);
          assert.match(result, /s1: findthis/);
        });
      }
    } finally { await station.stop(); }
  }
});
