// What the Node station's member routes answered, asked of the Pion station. `member-routes-by-node.json` holds what
// that station answered in this same fixture: each route's status to a read-only member and to a member, and two
// members' GET /usage/recap with its ETag. It also names the routes not asked here, by why, and
// `member_routes_check.py` holds that the Pion station has them all.
// `member-routes-pion-only.json` says the same of the routes that station never had, as the Pion station answers them.
// Each entry names a concrete method and one expanded route. :p is the path parameter.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon } from "../../../../station/test/support/mesh/endpoint.ts";
import { adminRaw, LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { binOf, emptyStore, fresh, given, launch, plane, readJson, setupRetireHarness, skip, stationDir } from "./fault-replica-retire-harness.ts";
import { TestStore } from "./test-store.ts";

setupRetireHarness();

const node: {
  status: Record<string, { viewer: number; member: number }>;
  recap: Record<"lin" | "pat", { etag: string; body: { total: { calls: number } } }>;
} = JSON.parse(readFileSync(new URL("./member-routes-by-node.json", import.meta.url), "utf8"));
const ROUTES = Object.keys(node.status);
const pionOnly: { status: Record<string, { viewer: number; member: number }> } =
  JSON.parse(readFileSync(new URL("./member-routes-pion-only.json", import.meta.url), "utf8"));
/// 403 and 404 are told apart, every other status by its hundred.
const category = (status: number) => [403, 404].includes(status) ? status : Math.floor(status / 100);

/// The marks of their own a read-only member may write (the Node station's `readOnlyMay`, api/admin.ts): what they
/// read, kept or dismissed, and pinned, changes nothing anyone else sees.
const OWN_MARKS = /^\/*threads\/+[^/]+\/+(read|hidden|muted|dismissed|closed-card)(?:\/.*)?$/;
/// Reads that send what the client holds, several reads in one, and the preview of a chat's subchats.
const READS = /^\/*(changed\/+(chats|threads|sessions|shared)|batch|sessions\/+subchats)$/;
function readOnlyMay({ method, path }: { method: string; path: string }): boolean {
  return method === "GET" || method === "HEAD" || (method === "PUT" && (OWN_MARKS.test(path) || path === "/folders")) ||
    ((method === "PUT" || method === "DELETE") && /^\/sessions\/[^/]+\/pin$/.test(path)) ||
    (method === "POST" && (["/sessions/batch-pin", "/folders/migrate-from-projects"].includes(path) || READS.test(path)));
}

type Viewer = { sub: string; email: string };
const ADA: Viewer = { sub: "u1", email: "ada@x.com" };

/// A Pion station of w1 (and `joined`) as the one asked for `member-routes-by-node.json` was set up, not run yet.
function laidOut(joined: { workspace: string; workspace_name: string; name: string; peers: unknown[]; revocations: unknown[] }[] = []) {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const out = fresh("out");
  const s = stationDir({ language: "en", profiles: [{ id: "cc", runtime: "claude", home: "homes/cc" }], maxNudges: 1, drive: { roots: [out] } });
  writeFileSync(join(out, "sample.txt"), "sample");
  mkdirSync(join(s.data, "homes", "cc"), { recursive: true });
  writeFileSync(join(s.data, "homes", "cc", ".credentials.json"), "{}");
  return { ...s, out, joined, grantKeys, signMemberJwt };
}

/// That station run, and members' requests on its door: `connect` first, then `ask` as who connected last.
async function run(s: ReturnType<typeof laidOut>) {
  const p = await plane(() => ({ workspace: "w1", workspace_name: "Home", name: "mac", peers: [], ...(s.joined.length ? { workspaces: s.joined } : {}) }));
  mkdirSync(join(s.data, "mesh"), { recursive: true });
  writeFileSync(join(s.data, "mesh", "cloud.json"), JSON.stringify({
    origin: p.origin, station: s.id, workspace: "w1", workspace_name: "Home", name: "mac", relay_url: "", relay_urls: [], grant_keys: s.grantKeys, peers: [], revocations: [],
    ...(s.joined.length ? { joined: s.joined } : {}),
  }));
  const station = await launch(s.data, s.app, { PATH: binOf("reply"), FAKE_OUT: s.out, FAKE_STATION: "mac", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const ep = await loadAddon([process.env.STILLFAIL_MESH_NATIVE!]).bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const stop = async () => {
    try {
      await ep.close();
    } finally {
      await station.stop();
    }
  };
  let port: Awaited<ReturnType<typeof station.meshPort>>;
  try {
    port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(s.data, "run", "presence.json"))?.online === true, station.err);
  } catch (e) {
    await stop();
    throw e;
  }
  let member: Awaited<ReturnType<typeof openAdminConn>> | null = null;
  const connect = async (role: string, ws = "w1", viewer = ADA) => {
    member?.conn.close(0, "reconnecting");
    member = await openAdminConn(ep, s.id, `127.0.0.1:${port}`, s.signMemberJwt(ws, ep.id(), role, viewer));
    assert.equal(member.helloReply.ok, true, JSON.stringify(member.helloReply));
  };
  const ask = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const r = await adminRaw(member!.conn, method, path, { "content-type": "application/json", ...headers }, body === undefined ? undefined : Buffer.from(JSON.stringify(body)));
    const text = r.body.toString("utf8");
    let json: any = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, headers: r.headers, text, json };
  };
  /// Its first count of its transcripts done: the usage reads say `reading` until then. The event stream is opened
  /// first and the read made again as it tells `usage`.
  const usageCounted = async () => {
    const stream = await member!.conn.openBi();
    await writeLine(stream, { method: "GET", path: "/admin/api/events", headers: {} });
    await stream.finish();
    const events = new LineReader(stream);
    assert.equal((await events.line()).status, 200);
    for (let heard = "", seen = 0; ;) {
      const r = await ask("GET", RECAP);
      assert.equal(r.status, 200, r.text);
      if (r.json.reading === false) return;
      for (;;) {
        const told = heard.match(/^event: usage$/gm)?.length ?? 0;
        if (told > seen) {
          seen = told;
          break;
        }
        const more = await events.chunk();
        assert.ok(more, "the event stream ended before the first count was told");
        heard += more.toString("utf8");
      }
    }
  };
  return { ...s, connect, ask, usageCounted, stop };
}

const RECAP = "/usage/recap?year=2026&tz=0";

async function fixture(s: Awaited<ReturnType<typeof run>>) {
  const made = await s.ask("POST", "/sessions", { runtime: "claude", profile: "cc" });
  assert.equal(made.status, 200, made.text);
  const db = new DatabaseSync(join(s.data, "stillfail.db"), { timeout: 5000 });
  try {
    // A schedule belongs to the store. A synthetic process job has no live
    // JobManager entry and cannot exercise stop on the station.
    const atMs = Date.now() + 86_400_000;
    db.prepare(`INSERT INTO jobs (id, session_key, name, command, cwd, token, state, started_at, log, kind, schedule_json, next_run_at)
      VALUES ('j', ?, 'job', 'true', ?, 'fixture', 'running', ?, ?, 'schedule', ?, ?)`)
      .run(made.json.key, s.data, Date.now(), s.data + "/job.log", JSON.stringify({ type: "once", atMs }), atMs);
    // Idle for longer than an agent is told of a job someone stopped. Told, it runs a turn beside the requests, and
    // what a later one is answered (a clear) follows how fast that turn went.
    db.prepare("UPDATE sessions SET last_active_at = ? WHERE key = ?").run(Date.now() - 10 * 60_000, made.json.key);
  } finally {
    db.close();
  }
  return { s, key: made.json.key as string, thread: made.json.thread.id as number };
}

type Chat = Awaited<ReturnType<typeof fixture>>;

function request({ s, key, thread }: Chat, route: string) {
  const [method, pattern] = route.split(" ") as [string, string];
  const path = pattern.replace("/sessions/:p", "/sessions/" + encodeURIComponent(key))
    .replace("/threads/:p", "/threads/" + thread).replace("/jobs/:p", "/jobs/j")
    .replace("/profiles/:p", "/profiles/cc").replace("/asks/:p", "/asks/pa_" + "0".repeat(32)).replaceAll(":p", "1");
  const bodies: Record<string, unknown> = {
    "/sessions": { runtime: "claude", profile: "cc" },
    "/sessions/batch-pin": { items: [{ session: key, pinned: true }] },
    "/threads/batch-classify": { items: [{ thread, tags: [] }] },
    "/folders": { folders: {} },
    "/sessions/subchats": { keys: [key] },
    "/sessions/delete": { subchats: [] },
    "/batch": { gets: ["/sessions"] },
  };
  const query = path === "/search" ? "?q=example" : path === "/usage/recap" ? "?year=2026&tz=0" : ["/drive/list", "/drive/stat", "/drive/read"].includes(path)
    ? "?root=" + encodeURIComponent(s.out) + (path === "/drive/list" ? "" : "&path=sample.txt") : "";
  return s.ask(method, path + query, method === "GET" ? undefined : bodies[path] ?? {});
}

test("member routes answer as the Node station's did", { skip, timeout: 60_000 }, async () => {
  const s = await run(laidOut([{ workspace: "w2", workspace_name: "Joined", name: "second", peers: [], revocations: [] }]));
  try {
    await s.connect("owner");
    const chat = await fixture(s);
    const differences: string[] = [];
    const mustSucceed = new Set(["GET /sessions/:p", "GET /threads/:p", "GET /jobs/:p", "GET /folders",
      "PUT /folders", "POST /folders/migrate-from-projects", "GET /usage/recap"]);
    await s.connect("member", "w2");
    for (const route of ["GET /sessions/:p", "GET /threads/:p", "GET /jobs/:p", "PUT /sessions/:p/pin", "PUT /threads/:p/read", "POST /jobs/:p/stop"]) {
      assert.equal((await request(chat, route)).status, 404, route);
    }
    // Viewer first. Leave archive and deletion until all reads and marks have used the same chat.
    const last = (r: string) => r === "DELETE /sessions/:p" ? 3 : r.endsWith("/archive") ? 2 : r.startsWith("DELETE") ? 1 : 0;
    for (const role of ["viewer", "member"] as const) {
      await s.connect(role);
      for (const route of [...ROUTES].sort((a, b) => last(a) - last(b))) {
        const { status, text } = await request(chat, route);
        const [method, path] = route.split(" ") as [string, string];
        // These GET handlers also require drive management or pool management.
        const managed = route === "GET /drive/folders" || route === "GET /pool/hosts";
        const denied = role === "viewer" && (managed || !readOnlyMay({ method, path }));
        const collection = /^POST \/(sessions|threads)\/[^/:]+$/.test(route);
        const asked = node.status[route]![role];
        if (status < 100 || status >= 500 || category(status) !== category(asked) ||
            (role === "viewer" && (status === 403) !== denied) ||
            ((collection || mustSucceed.has(route)) && !denied && status !== 200)) {
          differences.push(`${role} ${route} Node ${asked} Pion ${status} ${text.slice(0, 200)}`);
        }
      }
    }
    assert.deepEqual(differences, []);
  } finally {
    await s.stop();
  }
});

test("the routes only the Pion station has answer each role as listed", { skip, timeout: 60_000 }, async () => {
  const s = await run(laidOut());
  try {
    await s.connect("owner");
    const chat = await fixture(s);
    const differences: string[] = [];
    for (const role of ["viewer", "member"] as const) {
      await s.connect(role);
      for (const [route, asked] of Object.entries(pionOnly.status)) {
        const { status, text } = await request(chat, route);
        if (category(status) !== category(asked[role])) differences.push(`${role} ${route} listed ${asked[role]} answered ${status} ${text.slice(0, 200)}`);
      }
    }
    assert.deepEqual(differences, []);
  } finally {
    await s.stop();
  }
});

/// Two members' chats and the calls their agents made, as a station's own counter keeps them.
async function recapStore(data: string) {
  await emptyStore(data);
  const at2026 = Date.UTC(2026, 6, 4, 15, 0, 0);
  const at2025 = Date.UTC(2025, 6, 4, 15, 0, 0);
  const store = new TestStore(data);
  const db = new DatabaseSync(join(data, "stillfail.db"), { timeout: 5000 });
  try {
    const thread = (who: string, title: string) => {
      const key = `s-${who}`;
      store.insertSession({ key, workspace: `/w/${key}`, token: key, at: at2026 });
      db.prepare("UPDATE sessions SET created_by = ? WHERE key = ?").run(`${who}@example.com`, key);
      return store.openThread("CHAT", `t-${who}`, { title, createdBy: `${who}@example.com`, home: key, at: at2026 });
    };
    const [lin, pat] = [thread("lin", "Lin Year Chat"), thread("pat", "Pat Year Chat")];
    const call = db.prepare(`INSERT INTO usage (id, at, session, thread, person, profile, runtime, model, input, cache_read, cache_write, cache_write_long, output, calls)
      VALUES (?, ?, ?, ?, ?, 'cc', 'claude', ?, ?, ?, ?, 0, ?, ?)`);
    call.run("u1", at2026, "s-lin", lin, "system:auto", "claude-opus-5-5", 10_000, 2000, 500, 3000, 4);
    call.run("u2", at2025, "s-lin", lin, "lin@example.com", "claude-opus-5-5", 99_000, 0, 0, 9000, 9);
    call.run("u3", at2026, "s-pat", pat, "pat@example.com", "claude-sonnet-5-5", 4000, 0, 0, 1000, 2);
    const file = db.prepare("INSERT INTO usage_files (path, session, offset, model) VALUES (?, ?, ?, NULL)");
    file.run("/lin.jsonl", "s-lin", 2);
    file.run("/pat.jsonl", "s-pat", 1);
  } finally {
    db.close();
    store.close();
  }
}

test("GET /usage/recap answers the Node station's JSON and ETag, 304 on If-None-Match, and isolates viewers", { skip, timeout: 60_000 }, async () => {
  const laid = laidOut();
  await recapStore(laid.data);
  const s = await run(laid);
  try {
    await s.connect("owner");
    await s.usageCounted();

    await s.connect("member", "w1", { sub: "u-lin", email: "lin@example.com" });
    const lin = await s.ask("GET", RECAP);
    assert.equal(lin.status, 200, lin.text);
    assert.deepEqual(lin.json, node.recap.lin.body);
    assert.equal(lin.json.total.calls, 4);
    assert.equal(lin.headers.etag, node.recap.lin.etag);
    const again = await s.ask("GET", RECAP, undefined, { "if-none-match": lin.headers.etag! });
    assert.equal(again.status, 304, "304 on If-None-Match");

    // Another member with the first one's ETag: their own year, never a 304.
    await s.connect("member", "w1", { sub: "u-pat", email: "pat@example.com" });
    const pat = await s.ask("GET", RECAP, undefined, { "if-none-match": lin.headers.etag! });
    assert.equal(pat.status, 200, "no 304 across viewers");
    assert.deepEqual(pat.json, node.recap.pat.body);
    assert.equal(pat.json.total.calls, 2);
    assert.equal(pat.headers.etag, node.recap.pat.etag);
    assert.notEqual(pat.headers.etag, lin.headers.etag, "viewers' ETags differ");
  } finally {
    await s.stop();
  }
});
