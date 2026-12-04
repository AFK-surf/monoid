// The station's drive as members ask it over the member door (api/routes/drive.ts, routes/transfers.ts): a home
// workspace's member uploads a file of any bytes, lists it, reads it back whole with `stillfail-total` and its type;
// a read-only member reads but writes nothing (403); a member of the workspace the station joined has its own pinned
// folders alone, the home's refused (404 `not_a_root`), and pins none of the machine's. A folder zipped to download is
// made apart, never over a file beside it. Under scripts/native.ts run (mesh runner), as
// overview-workspaces.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { dirname, join } from "node:path";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

const json = (b: Buffer) => JSON.parse(b.toString("utf8"));

test("members' drive over the member door: upload, list, read whole with its headers; read-only and other workspaces refused", { skip, timeout: 45000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const [homeRoot, joinedRoot, joinedNew] = [fresh("home-root"), fresh("joined-root"), fresh("joined-new")];
  const a = stationDir({
    language: "en", drive: { roots: [homeRoot], workspaces: { w2: [joinedRoot] } },
    profiles: [{ id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));
  const station = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const eps = [await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const home = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id()));
    const looker = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer"));
    const joined = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "member"));
    assert.ok(home.helloReply.ok && looker.helloReply.ok && joined.helloReply.ok, JSON.stringify([home.helloReply, looker.helloReply, joined.helloReply]));
    const q = (o: Record<string, string>) => "?" + new URLSearchParams(o).toString();

    // What each may do, of its own workspace's folders.
    const view = json((await adminRaw(home.conn, "GET", "/drive")).body);
    assert.deepEqual(view.roots.map((r: any) => r.path), [homeRoot]);
    assert.equal(view.write, true);
    assert.equal(view.manage, true);
    assert.equal(view.watch, false, "no watch over the member door: the app reads a folder again as it shows it");
    const lookerView = json((await adminRaw(looker.conn, "GET", "/drive")).body);
    assert.equal(lookerView.write, false);
    assert.equal(lookerView.manage, false);
    const joinedView = json((await adminRaw(joined.conn, "GET", "/drive")).body);
    assert.deepEqual(joinedView.roots.map((r: any) => r.path), [joinedRoot], "the joined workspace's own folders alone");
    assert.equal(joinedView.manage, false);
    // (copies between stations are not made here yet: said so, as the overview's drive is GET /drive's)
    for (const v of [view, lookerView, joinedView]) assert.equal(v.transfers, false);
    const overview = JSON.parse((await adminRaw(home.conn, "GET", "/overview")).body.toString());
    assert.deepEqual(overview.drive.roots, view.roots, "the overview's roots are GET /drive's");
    assert.equal(overview.drive.anywhere, true);
    assert.equal(overview.drive.home, view.home);
    assert.deepEqual(JSON.parse((await adminRaw(joined.conn, "GET", "/overview")).body.toString()).drive, { roots: joinedView.roots });

    // Uploaded (bytes that are no UTF-8, a NUL among them), listed, read whole with its headers.
    const bytes = Buffer.concat([Buffer.from([0xff, 0xfe, 0x00, 0x80, 0xc3]), randomBytes(300_000)]);
    const up = await adminRaw(home.conn, "PUT", "/drive/upload" + q({ root: homeRoot, path: "a b.bin", id: "u1", offset: "0", total: String(bytes.length) }), { "content-type": "application/octet-stream" }, bytes);
    assert.equal(up.status, 200, up.body.toString());
    assert.equal(json(up.body).have, bytes.length);
    assert.deepEqual(readFileSync(join(homeRoot, "a b.bin")), bytes, "written as sent");
    const listed = await adminRaw(home.conn, "GET", "/drive/list" + q({ root: homeRoot, path: "" }));
    assert.equal(listed.status, 200, listed.body.toString());
    assert.ok(JSON.stringify(json(listed.body)).includes("a b.bin"), listed.body.toString());
    const read = await adminRaw(looker.conn, "GET", "/drive/read" + q({ root: homeRoot, path: "a b.bin", offset: "0", length: String(bytes.length) }));
    assert.equal(read.status, 200, read.body.toString().slice(0, 200));
    assert.equal(read.headers["stillfail-total"], String(bytes.length), JSON.stringify(read.headers));
    assert.match(read.headers["stillfail-mtime"] ?? "", /^[0-9]+$/);
    assert.equal(typeof read.headers["content-type"], "string");
    assert.equal(read.headers["cache-control"], "no-store");
    assert.ok(read.body.equals(bytes), `read back ${read.body.length} bytes, as uploaded`);
    // (every answer says the station keeps keyed writes to once, and its build, as admin.ts `handle`)
    assert.equal(read.headers["stillfail-idempotent"], "1");
    assert.equal(read.headers["stillfail-build"], "0.1.9400");

    // A keyed drive write is done once: its retry is given the first answer, its headers too, nothing made twice.
    const mk = () => adminRaw(home.conn, "POST", "/drive/mkdir", { "content-type": "application/json", "idempotency-key": "mk1" }, Buffer.from(JSON.stringify({ root: homeRoot, path: "made" })));
    const made = await mk();
    assert.equal(made.status, 200, made.body.toString());
    const again = await mk();
    assert.equal(again.status, 200, again.body.toString());
    assert.deepEqual(again.body, made.body);
    assert.equal(again.headers["content-type"], made.headers["content-type"]);
    assert.equal(again.headers["stillfail-idempotent"], "1");

    // A read-only member writes nothing.
    const refused = await adminRaw(looker.conn, "PUT", "/drive/upload" + q({ root: homeRoot, path: "x.bin", id: "u2", offset: "0", total: "1" }), {}, Buffer.from("x"));
    assert.equal(refused.status, 403, refused.body.toString());
    const unpinned = await adminRaw(looker.conn, "PUT", "/drive/roots", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ roots: [] })));
    assert.equal(unpinned.status, 403);

    // Another workspace's folders are none of the joined member's.
    for (const [m, path] of [["GET", "/drive/list" + q({ root: homeRoot, path: "" })], ["GET", "/drive/read" + q({ root: homeRoot, path: "a b.bin" })], ["PUT", "/drive/upload" + q({ root: homeRoot, path: "y.bin", id: "u3", offset: "0", total: "1" })]] as const) {
      const r = await adminRaw(joined.conn, m, path, {}, m === "PUT" ? Buffer.from("y") : undefined);
      assert.equal(r.status, 404, `${m} ${path}: ${r.body.toString()}`);
      assert.equal(json(r.body).code, "not_a_root");
    }
    // Every folder of the machine is browsed only by a home member who may write: a read-only one and a joined one are
    // refused (no folder of theirs listed).
    for (const conn of [looker.conn, joined.conn]) {
      const r = await adminRaw(conn, "GET", "/drive/folders" + q({ path: "/" }));
      assert.equal(r.status, 403, r.body.toString());
      assert.ok(!("entries" in json(r.body)), r.body.toString());
    }
    // The picker's first look (`path=`): the home, the way there and the places to start from (drive.ts `folders`).
    const picked = await adminRaw(home.conn, "GET", "/drive/folders" + q({ path: "" }));
    assert.equal(picked.status, 200, picked.body.toString());
    const folders = json(picked.body);
    assert.equal(folders.path, view.home);
    assert.equal(folders.home, view.home);
    assert.ok(Array.isArray(folders.entries) && Array.isArray(folders.folders), picked.body.toString());
    assert.equal(folders.crumbs[0].path, view.home);
    assert.equal(folders.places[0].path, view.home);
    assert.equal((await adminRaw(home.conn, "GET", "/drive/folders" + q({ path: homeRoot }))).status, 200);
    // Only a home member who may write pins folders: a joined one pins none of the machine's (config.json unchanged).
    const before = readFileSync(join(a.data, "config.json"), "utf8");
    const pinned = await adminRaw(joined.conn, "PUT", "/drive/roots", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ roots: [joinedRoot, joinedNew] })));
    assert.equal(pinned.status, 403, pinned.body.toString());
    assert.equal(readFileSync(join(a.data, "config.json"), "utf8"), before);
    // A home member pins through the station's one writer of config.json, the rest of it kept; the answer is the drive.
    const homeNew = fresh("home-new");
    const pinnedHome = await adminRaw(home.conn, "PUT", "/drive/roots", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ roots: [homeRoot, homeNew] })));
    assert.equal(pinnedHome.status, 200, pinnedHome.body.toString());
    assert.deepEqual(json(pinnedHome.body).roots.map((r: any) => r.path), [homeRoot, homeNew]);
    const cfg = JSON.parse(readFileSync(join(a.data, "config.json"), "utf8"));
    assert.deepEqual(cfg.drive, { roots: [homeRoot, homeNew], workspaces: { w2: [joinedRoot] } });
    assert.equal(cfg.language, "en");
    // A config.json that does not read is left as it is, nothing pinned.
    writeFileSync(join(a.data, "config.json"), "{ not json");
    const unread = await adminRaw(home.conn, "PUT", "/drive/roots", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ roots: [homeRoot] })));
    assert.equal(unread.status, 500, unread.body.toString());
    assert.equal(readFileSync(join(a.data, "config.json"), "utf8"), "{ not json");
    writeFileSync(join(a.data, "config.json"), JSON.stringify(cfg));
    // A folder zipped to download: made apart (its own `root`), read back whole; a `Report.zip` beside it untouched.
    mkdirSync(join(homeRoot, "Report"));
    writeFileSync(join(homeRoot, "Report", "a.txt"), "inside the report\n");
    const sentinel = Buffer.from("SENTINEL-not-a-zip");
    writeFileSync(join(homeRoot, "Report.zip"), sentinel);
    const zipped = await adminRaw(home.conn, "POST", "/drive/zip", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ root: homeRoot, path: "Report" })));
    assert.equal(zipped.status, 200, zipped.body.toString());
    const z = json(zipped.body);
    assert.equal(z.name, "Report.zip");
    assert.notEqual(z.root, homeRoot);
    const back = await adminRaw(home.conn, "GET", "/drive/read" + q({ root: z.root, path: z.path, offset: "0", length: String(z.size) }));
    assert.equal(back.status, 200, back.body.toString());
    assert.equal(back.body.length, z.size);
    assert.equal(back.body.readUInt32LE(0), 0x04034b50, "a zip");
    assert.ok(back.body.includes(Buffer.from("inside the report")));
    assert.deepEqual(readFileSync(join(homeRoot, "Report.zip")), sentinel, "the file beside it untouched");
    assert.equal((await adminRaw(looker.conn, "POST", "/drive/zip", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ root: homeRoot, path: "Report" })))).status, 403);

    // A drive's file, and a folder zipped, sent in a chat as the app sends them (composer.ts): staged where uploads wait,
    // then named by a message, which takes each into the chat's own uploads as it takes an upload.
    const opened = await adminRaw(home.conn, "POST", "/sessions", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ runtime: "claude", profile: "p" })));
    assert.equal(opened.status, 200, opened.body.toString());
    const chat = json(opened.body);
    const thread = chat.thread?.id ?? chat.thread?.thread?.id;
    assert.ok(Number.isInteger(thread), opened.body.toString());
    const stagedFile = await adminRaw(home.conn, "POST", "/drive/stage", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ root: homeRoot, path: "Report/a.txt" })));
    assert.equal(stagedFile.status, 200, stagedFile.body.toString());
    const stagedZip = await adminRaw(home.conn, "POST", "/drive/stage", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ root: homeRoot, path: "Report", zip: true })));
    assert.equal(stagedZip.status, 200, stagedZip.body.toString());
    const [sf, sz] = [json(stagedFile.body), json(stagedZip.body)];
    assert.equal(sf.name, "a.txt");
    assert.equal(sz.name, "Report.zip");
    for (const st of [sf, sz]) assert.equal(dirname(st.path), join(a.data, "uploads"), `${st.path}: waiting where uploads wait`);
    const zipBytes = readFileSync(sz.path);
    const sent = await adminRaw(home.conn, "POST", `/threads/${thread}/messages`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ text: "from the drive", attachments: [sf, sz] })));
    assert.equal(sent.status, 200, sent.body.toString());
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    try {
      const shown = JSON.parse((db.prepare("SELECT attachments FROM entries WHERE thread=? AND text='from the drive'").get(thread) as any).attachments);
      assert.deepEqual(shown.map((x: any) => x.name), ["a.txt", "Report.zip"]);
      assert.deepEqual(readFileSync(shown[0].path), Buffer.from("inside the report\n"), "the file read back from the chat as it was");
      assert.deepEqual(readFileSync(shown[1].path), zipBytes, "the zip read back from the chat whole");
      assert.equal(readFileSync(shown[1].path).readUInt32LE(0), 0x04034b50);
    } finally {
      db.close();
    }
    // Its transfers are its own: none yet.
    assert.deepEqual(json((await adminRaw(joined.conn, "GET", "/drive/transfers")).body), { transfers: [] });
  } finally {
    for (const ep of eps) await ep.close();
    await station.stop();
  }
});
