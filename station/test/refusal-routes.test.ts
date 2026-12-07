// What a refused file route answers, byte for byte, as the shared fixture (test/fixtures/refusal-routes.json) says: its
// `error` as before codes (but for a vanished file, which says the lookup miss's key) and its `errorCode` beside it.
// Pion's station-host reads the same fixture. The routes are the real ones (routes/sessions.ts, routes/hub.ts,
// api/admin.ts) over a real store and the real readers.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import fsModule from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { Admin } from "../src/api/admin.ts";
import type { Request } from "../src/api/request.ts";
import { Jobs } from "../src/jobs/jobs.ts";
import { validCode } from "../src/ops/notice-code.ts";
import { Readers } from "../src/read/pool.ts";
import { hubConfig } from "../src/sessions/config.ts";
import { Hub } from "../src/sessions/hub.ts";
import { InternalChat } from "../src/sessions/internal.ts";
import { Store } from "../src/store/store.ts";
import { FakeDriver } from "./hub-fakes.ts";

type Scenario = { id: string; name: string; route: string; status: number; lang?: string; body: string; before: string; same: boolean; pionBody?: string | null; pionStatus?: number; nodeOnly?: boolean; note?: string; pionOnly?: boolean };
const { scenarios } = JSON.parse(readFileSync(new URL("./fixtures/refusal-routes.json", import.meta.url), "utf8")) as { scenarios: Scenario[] };
const scenario = (name: string): Scenario => scenarios.find((s) => s.name === name) ?? assert.fail(`no scenario ${name}`);

const member = { sub: "u", email: "a@x", name: "A", role: "member", workspace: "w", device: "d" };
const viewer = { ...member, role: "viewer" };

function rig() {
  const data = mkdtempSync(join(tmpdir(), "rr-"));
  const raw = { profiles: [{ id: "cc", runtime: "claude", home: "homes/cc", models: ["opus"] }] };
  const config = hubConfig(raw, data);
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  const hub = new Hub({ config: () => config, store, chats: () => undefined, drivers: [new FakeDriver("claude")], mcpUrl: "http://127.0.0.1:1/mcp", internal: new InternalChat(), runners: () => [] });
  const jobs = new Jobs({ store, data, notify: () => {}, link: () => null });
  hub.setJobs(jobs);
  const readers = new Readers(data, 1);
  readers.processes = () => hub.readProcesses();
  const admin = new Admin(readers, { store, agents: { hub, jobs } as any });
  /// The answer as it is: its status and its body's bytes.
  const ask = async (method: string, path: string, query: [string, string][] = [], body: Buffer = Buffer.alloc(0), who = member) => {
    const r: Request = { method, path, query, headers: {}, body, viewer: who, lang: "en" };
    const a = await admin.handle(r);
    return { status: a.status, body: String(a.body) };
  };
  const close = async () => {
    await hub.shutdown();
    await jobs.shutdown();
    readers.close();
    store.close();
    rmSync(data, { recursive: true, force: true });
  };
  return { data, store, readers, ask, close };
}

/// A chat with its workspace: `key` as a path segment, and the directory its uploads are in.
async function chat(r: ReturnType<typeof rig>) {
  const made = JSON.parse((await r.ask("POST", "/sessions", [], Buffer.from(JSON.stringify({ runtime: "claude" })))).body);
  const workspace = r.store.getSession(made.key)!.workspace;
  mkdirSync(join(workspace, "uploads"), { recursive: true });
  return { key: encodeURIComponent(made.key), workspace, uploads: join(workspace, "uploads") };
}

/// Checks an answer against its scenario: the status, the bytes of the body, and that its code is one clients take.
function same(got: { status: number; body: string }, s: Scenario) {
  assert.deepEqual([got.status, got.body], [s.status, s.body], s.name);
  const code = (JSON.parse(got.body) as { errorCode?: unknown }).errorCode;
  if (code !== undefined) assert.ok(validCode(code), `${s.name}: a code a client takes`);
}

/// Runs `f` with `fs/promises`'s `name` made to do `before(path)` first, once, for the file named `base`: the seam that
/// makes a file vanish between a route's lookup and its read, or fail as the disk says. (What hub-routes.test.ts does
/// to `rename`: the routes import the functions by name, so the live bindings are synced.)
async function seamed<T>(name: "readFile" | "open", base: string, before: () => void, f: () => Promise<T>): Promise<T> {
  const promises = fsModule.promises as any;
  const real = promises[name];
  let done = false;
  promises[name] = (async (path: any, ...rest: any[]) => {
    if (!done && typeof path === "string" && basename(path) === base) {
      done = true;
      before();
    }
    return real(path, ...rest);
  }) as any;
  syncBuiltinESMExports();
  try {
    const out = await f();
    assert.ok(done, `${name} of ${base} was reached`);
    return out;
  } finally {
    promises[name] = real;
    syncBuiltinESMExports();
  }
}

test("a file nobody sent answers the key of its lookup miss, with its code (S1)", async () => {
  const r = rig();
  try {
    const { key } = await chat(r);
    same(await r.ask("GET", `/sessions/${key}/files`, [["name", "nope"]]), scenario("files.lookupMiss"));
    // The same for the part's and the poster's lookup.
    const miss = scenario("files.lookupMiss");
    same(await r.ask("GET", `/sessions/${key}/parts`, [["name", "nope"]]), miss);
  } finally {
    await r.close();
  }
});

test("a file that is gone between its lookup and its read says the lookup miss's words, status 500 (S2, S3)", async () => {
  const r = rig();
  try {
    const { key, uploads, workspace } = await chat(r);
    const file = join(uploads, "gone.txt");
    writeFileSync(file, "x");
    same(await seamed("readFile", "gone.txt", () => unlinkSync(file), () => r.ask("GET", `/sessions/${key}/files`, [["name", "gone.txt"]])), scenario("files.vanished"));
    writeFileSync(file, "x");
    same(await seamed("open", "gone.txt", () => unlinkSync(file), () => r.ask("GET", `/sessions/${key}/parts`, [["name", "gone.txt"]])), scenario("parts.vanished"));
    // (an open of a file in the chat's folder: its read fails in the same words)
    const there = join(workspace, "v.txt");
    writeFileSync(there, "x");
    same(await seamed("readFile", "v.txt", () => unlinkSync(there), () => r.ask("GET", `/sessions/${key}/open`, [["path", "v.txt"]])), scenario("open.vanished"));
  } finally {
    await r.close();
  }
});

test("a file the disk will not read stays the OS's words beside the station-fault code (S4)", async () => {
  const r = rig();
  try {
    const { key, uploads } = await chat(r);
    writeFileSync(join(uploads, "locked.txt"), "x");
    const promises = fsModule.promises as any;
    const real = promises.readFile;
    promises.readFile = (async (path: any, ...rest: any[]) => {
      if (typeof path === "string" && basename(path) === "locked.txt") throw Object.assign(new Error("EACCES: permission denied, open"), { code: "EACCES", errno: -13 });
      return real(path, ...rest);
    }) as any;
    syncBuiltinESMExports();
    try {
      same(await r.ask("GET", `/sessions/${key}/files`, [["name", "locked.txt"]]), scenario("files.unreadable"));
    } finally {
      promises.readFile = real;
      syncBuiltinESMExports();
    }
  } finally {
    await r.close();
  }
});

test("an unknown session is a chat that is gone (S5)", async () => {
  const r = rig();
  try {
    same(await r.ask("GET", "/sessions/nokey/files", [["name", "x"]]), scenario("files.unknownSession"));
  } finally {
    await r.close();
  }
});

test("opening a folder, or a file too big, says its own code (S6, S7)", async () => {
  const r = rig();
  try {
    const { key, workspace } = await chat(r);
    mkdirSync(join(workspace, "src"), { recursive: true });
    same(await r.ask("GET", `/sessions/${key}/open`, [["path", "src"]]), scenario("open.isFolder"));
    const big = join(workspace, "big.bin");
    writeFileSync(big, "");
    truncateSync(big, 16 * 1024 * 1024 + 1);
    same(await r.ask("GET", `/sessions/${key}/open`, [["path", "big.bin"]]), scenario("open.tooBig"));
  } finally {
    await r.close();
  }
});

test("a range that is not numbers is a bad request in a part and in an open (S8)", async () => {
  const r = rig();
  try {
    const { key, uploads, workspace } = await chat(r);
    writeFileSync(join(uploads, "a.txt"), "x");
    writeFileSync(join(workspace, "b.txt"), "x");
    const s = scenario("parts.badRange");
    same(await r.ask("GET", `/sessions/${key}/parts`, [["name", "a.txt"], ["offset", "x"]]), s);
    same(await r.ask("GET", `/sessions/${key}/open`, [["path", "b.txt"], ["raw", "1"], ["offset", "x"]]), s);
  } finally {
    await r.close();
  }
});

test("no route, a read-only member, a body that is not JSON and one too large (S9 to S12)", async () => {
  const r = rig();
  try {
    same(await r.ask("GET", "/nope"), scenario("noRoute"));
    // (a path under /sessions/:key that no action names: the route's own)
    const { key } = await chat(r);
    const own = await r.ask("GET", `/sessions/${key}/nope`);
    assert.deepEqual([own.status, own.body], [404, JSON.stringify({ error: `no route GET /sessions/${key}/nope`, errorCode: { key: "station.refused.noRoute", args: { method: "GET", path: `/sessions/${key}/nope` } } })]);
    same(await r.ask("POST", "/sessions", [], Buffer.from("{}"), viewer), scenario("readOnly"));
    same(await r.ask("PUT", "/progress", [], Buffer.from("{")), scenario("invalidJson"));
    same(await r.ask("PUT", "/progress", [], Buffer.alloc(1_000_001, 0x20)), scenario("tooLarge"));
    same(await r.ask("POST", "/changed/sessions", [], Buffer.from("{}")), scenario("changed.badHeld"));
    same(await r.ask("GET", "/threads/99"), scenario("thread.gone"));
    same(await r.ask("GET", "/threads/99/entries"), scenario("entries.gone"));
  } finally {
    await r.close();
  }
});

test("the fixture holds every scenario once, S1 to S17 and S2b, S18 to S21, each body with its code right after its error", () => {
  assert.deepEqual(scenarios.map((s) => s.id), [...Array.from({ length: 17 }, (_, i) => `S${i + 1}`), "S2b", "S18", "S19", "S20", "S21"]);
  for (const s of scenarios) {
    const body = JSON.parse(s.body) as Record<string, unknown>;
    assert.equal(JSON.stringify(body), s.body, `${s.name}: body is compact JSON`);
    assert.equal(Object.keys(body)[0], "error", s.name);
    if ("errorCode" in body) assert.equal(Object.keys(body)[1], "errorCode", s.name);
    assert.equal(s.same || typeof s.pionBody === "string" || s.pionBody === null, true, `${s.name}: a difference names Pion's body`);
    assert.ok(!("errorCode" in (JSON.parse(s.before) as object)), `${s.name}: main had no code`);
  }
});

test("a git place that cannot be read is no vanished file: a missing git binary stays uncoded (N1)", async () => {
  const r = rig();
  const readers = r.readers as any;
  const real = readers.readBytes;
  try {
    const { key } = await chat(r);
    const place = { path: "src/a.txt", name: "a.txt", dir: false, size: 3, mtime: 1, contentType: "text/plain", git: { repo: "/nonexistent-repo", ref: "origin/main", file: "src/a.txt" } };
    readers.readBytes = async (op: string, args: unknown, ...rest: unknown[]) => (op === "sessionPlace" ? Buffer.from(JSON.stringify(place)) : real.call(readers, op, args, ...rest));
    const path = process.env.PATH;
    process.env.PATH = "";
    try {
      for (const query of [[["path", "src/a.txt"], ["raw", "1"], ["offset", "0"]], [["path", "src/a.txt"], ["raw", "1"]]] as [string, string][][]) {
        const got = await r.ask("GET", `/sessions/${key}/open`, query);
        assert.equal(got.status, 500, got.body);
        assert.equal((JSON.parse(got.body) as { errorCode?: unknown }).errorCode, undefined, `${got.body}: no vanished-file code`);
      }
    } finally {
      process.env.PATH = path;
    }
  } finally {
    readers.readBytes = real;
    await r.close();
  }
});
