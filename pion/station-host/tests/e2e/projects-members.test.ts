// station/test/projects-routes.test.ts and preset-projects / presets routes on the host, over the member door: a
// workspace's PROJECTS.jsonl read and set where Node keeps it (the agent home), a chat classified by a person with its
// project locked and registered, each person's default project per preset in the store's
// `preset_projects`, a preset made by an app from before kept in the workspace's presets.json; a read-only member
// changes none of it. Under scripts/native.ts run (mesh runner), as member-workspaces.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { seedProposal } from "./legacy-proposal.ts";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { loadAddon, type Connection } from "../../../../station/test/support/mesh/endpoint.ts";
import { LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

async function ask(conn: Connection, method: string, path: string, body?: unknown) {
  const stream = await conn.openBi();
  const bytes = body === undefined ? null : Buffer.from(JSON.stringify(body));
  await writeLine(stream, { method, path: "/admin/api" + path, headers: bytes ? { "content-type": "application/json" } : {} });
  if (bytes) await stream.write(bytes);
  await stream.finish();
  const reader = new LineReader(stream);
  const head = await reader.line();
  const text = (await reader.rest()).toString("utf8");
  return { status: head.status as number, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
}

async function withTimeout<T>(p: Promise<T>, ms: number, msg: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => rej(new Error(msg)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

test("a workspace's projects and presets over the member door: kept where Node keeps them, a person's alone", { skip, timeout: 90000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers: [{ id: a.id, name: "a", ips: [] }], grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));
  const station = await launch(a.data, a.app, { PATH: binOf("r-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const [memberEp, viewerEp] = [await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const member = (await openAdminConn(memberEp, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", memberEp.id(), "member"))).conn;
    const viewer = (await openAdminConn(viewerEp, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", viewerEp.id(), "viewer", { sub: "user-ann", email: "ann@example.com" }))).conn;

    // PROJECTS.jsonl in the agent home, a line a project sorted by its name's bytes, as info.ts writes it.
    const set = await ask(member, "PUT", "/projects/info", { name: "Pion", note: "the language", refs: ["https://x"] });
    assert.equal(set.status, 200, set.text);
    assert.deepEqual(Object.keys(set.json.projects), ["Pion"]);
    const file = () => readFileSync(join(a.data, "agent", "PROJECTS.jsonl"), "utf8");
    assert.match(file(), /^\{"name":"Pion","note":"the language","noteAt":\d+,"refs":\["https:\/\/x"\],"refsAt":\d+,"refAts":\{"https:\/\/x":\d+\},"updatedAt":\d+\}\n$/);
    assert.equal((await ask(member, "PUT", "/projects/info", { note: "x" })).status, 400);
    assert.equal((await ask(viewer, "PUT", "/projects/info", { name: "Pion", note: "a viewer's" })).status, 403);
    assert.equal((await ask(viewer, "GET", "/projects/info")).json.projects.Pion.note, "the language");

    // A chat classified by a person: with a locked project, its project registered.
    const made = await ask(member, "POST", "/sessions", { runtime: "claude", profile: "p", title: "a chat" });
    assert.equal(made.status, 200, made.text);
    const thread = made.json.thread.id as number;
    const classed = await ask(member, "PUT", `/threads/${thread}/classification`, { project: " Monoid ", tags: ["ui", "ui"] });
    assert.equal(classed.status, 200, classed.text);
    assert.deepEqual([classed.json.changed, classed.json.thread.project, classed.json.thread.projectLocked, classed.json.thread.tags], [true, "Monoid", true, ["ui"]]);
    assert.ok(file().startsWith('{"name":"Monoid","updatedAt":'), file());
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    assert.deepEqual({ ...db.prepare("SELECT project, project_locked, tags FROM threads WHERE id = ?").get(thread) }, { project: "Monoid", project_locked: 1, tags: '["ui"]' });
    assert.equal((await ask(member, "PUT", "/threads/99999/classification", { project: "Monoid" })).status, 404);

    // A person's default project per preset: theirs alone, merged by rev.
    const put = await ask(member, "PUT", "/preset-projects", { presetProjects: { p1: { project: "Pion", rev: 1, at: 5 } } });
    assert.equal(put.status, 200, put.text);
    assert.deepEqual(put.json, { presetProjects: { p1: { project: "Pion", rev: 1, at: 5 } } });
    const older = await ask(member, "PUT", "/preset-projects", { presetProjects: { p1: { project: "Old", rev: 1, at: 4 } } });
    assert.equal(older.json.presetProjects.p1.project, "Pion");
    const rows = db.prepare("SELECT workspace, json FROM preset_projects").all() as { workspace: string; json: string }[];
    assert.deepEqual(rows.map((r) => [r.workspace, JSON.parse(r.json).p1.project]), [["w1", "Pion"]]);
    assert.deepEqual((await ask(viewer, "GET", "/preset-projects")).json, { presetProjects: {} });
    assert.equal((await ask(member, "PUT", "/preset-projects", { presetProjects: { "bad id": { project: null, rev: 1, at: 0 } } })).status, 400);
    db.close();

    // A preset an app from before makes: kept in the workspace's presets.json, its folder's origin named.
    const folder = fresh("folder");
    mkdirSync(join(folder, ".git"), { recursive: true });
    writeFileSync(join(folder, ".git", "config"), '[remote "origin"]\n\turl = git@github.com:acme/app.git\n');
    const preset = await ask(member, "POST", "/presets", { name: "Web", dirs: [folder] });
    assert.equal(preset.status, 200, preset.text);
    const kept = readJson(join(a.data, "agent", "presets.json"));
    assert.deepEqual([kept.presets.length, kept.presets[0].name, kept.presets[0].dirs[0].repo, kept.gone], [1, "Web", "github.com/acme/app", []]);
    const listed = await ask(member, "GET", "/presets");
    assert.equal(listed.status, 200, listed.text);
    assert.ok(JSON.stringify(listed.json).includes('"Web"'), listed.text);
    assert.equal((await ask(viewer, "POST", "/presets", { name: "Viewer's", dirs: [folder] })).status, 403);
  } finally {
    await memberEp.close();
    await viewerEp.close();
    await station.stop();
  }
});

async function mcpTool(port: number, token: string, name: string, args: unknown) {
  const method = name === "tools/list" ? "tools/list" : "tools/call";
  const params = name === "tools/list" ? {} : { name, arguments: args };
  const r = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return (await r.json()) as any;
}

const mcpSaid = (j: any) => ({
  text: String(j.error?.message ?? j.result?.content?.[0]?.text ?? ""),
  error: Boolean(j.error) || j.result?.isError === true,
});

test("retired project_manage, proposals/resolve, projects/rename|merge, and presets/clone over real host", { skip, timeout: 90000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const peerEp = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [Buffer.from("stillfail/station/2"), Buffer.from("stillfail/station/1")], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const peerAddr = peerEp.sockets()[0]!;
  let peerHeldResolve: (() => void) | null = null;
  const peerHeld = new Promise<void>((r) => { peerHeldResolve = r; });
  let releasePeerResolve: (() => void) | null = null;
  const releasePeer = new Promise<void>((r) => { releasePeerResolve = r; });
  let holdNextProjectsNames = false;
  let peerAcceptDone = false;
  const peerAcceptLoop = (async () => {
    while (!peerAcceptDone) {
      let conn: Connection | null;
      try { conn = await peerEp.accept(); } catch { break; }
      if (!conn) break;
      const isV2 = Buffer.from(conn.alpn()).toString("utf8") === "stillfail/station/2";
      (async () => {
        while (!peerAcceptDone) {
          let st;
          try { st = await conn!.acceptBi(); } catch { break; }
          if (!st) break;
          const reader = new LineReader(st);
          const msg: any = isV2 ? await reader.line() : JSON.parse((await reader.rest()).toString("utf8"));
          if (msg?.request?.method === "projects.names" && holdNextProjectsNames) {
            holdNextProjectsNames = false;
            peerHeldResolve?.();
            await releasePeer;
          }
          const reply = JSON.stringify({ result: { exists: false, projects: [], tags: [] } }) + (isV2 ? "\n" : "");
          await st.write(Buffer.from(reply));
          await st.finish();
        }
      })().catch(() => {});
    }
  })().catch(() => {});

  const a = stationDir({
    language: "en",
    profiles: [{ id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const membership = {
    workspace: "w1",
    workspace_name: "Home",
    name: "a",
    peers: [{ id: a.id, name: "a", ips: [], online: true }, { id: peerEp.id(), name: "p-slow", ips: [peerAddr], online: true }],
    grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Other", name: "a", peers: [{ id: a.id, name: "a", ips: [] }], revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));
  const station = await launch(a.data, a.app, {
    PATH: binOf("r-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  });
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const [memberEp, viewerEp, otherWsEp] = [await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const member = (await openAdminConn(memberEp, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", memberEp.id(), "member", { sub: "user-lin", email: "lin@example.com" }))).conn;
    const viewer = (await openAdminConn(viewerEp, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", viewerEp.id(), "viewer", { sub: "user-ann", email: "ann@example.com" }))).conn;
    const otherWs = (await openAdminConn(otherWsEp, a.id, `127.0.0.1:${port}`, signMemberJwt("w2", otherWsEp.id(), "member", { sub: "user-bob", email: "bob@example.com" }))).conn;

    const made = await ask(member, "POST", "/sessions", { runtime: "claude", profile: "p", title: "pm chat" });
    assert.equal(made.status, 200, made.text);
    const key = made.json.key as string;
    const thread = made.json.thread.id as number;
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    const row = db.prepare("SELECT token FROM sessions WHERE key = ?").get(key) as { token: string };

    // Agents cannot create projects. Members can still resolve existing proposals.
    const listedTools = (await mcpTool(station.door, row.token, "tools/list", {})).result.tools.map((t: any) => t.name);
    assert.ok(!listedTools.includes("project_manage"));
    const badCreate = mcpSaid(await mcpTool(station.door, row.token, "project_manage", { action: "create", args: { name: "Nope" } }));
    assert.ok(badCreate.error && badCreate.text.includes("unknown tool"), badCreate.text);
    const proposal = seedProposal(a.data, thread, key, { name: "Alpha", note: "alpha note", refs: ["https://alpha.example"] });

    // POST /threads/:id/proposals/:n/resolve enforces read-only 403 & cross-workspace 404, then accepts.
    assert.equal((await ask(viewer, "POST", `/threads/${thread}/proposals/${proposal.n}/resolve`, { action: "accept" })).status, 403);
    assert.equal((await ask(otherWs, "POST", `/threads/${thread}/proposals/${proposal.n}/resolve`, { action: "accept" })).status, 404);
    const resolved = await ask(member, "POST", `/threads/${thread}/proposals/${proposal.n}/resolve`, { action: "accept" });
    assert.equal(resolved.status, 200, resolved.text);
    assert.equal(resolved.json.proposal.status, "accepted");
    assert.equal(resolved.json.proposal.resolvedProject, "Alpha");
    assert.equal(resolved.json.alreadyResolved, false);
    const infoText = () => readFileSync(join(a.data, "agent", "PROJECTS.jsonl"), "utf8");
    assert.ok(infoText().includes('"name":"Alpha"'), infoText());

    const setInfo = await ask(member, "PUT", "/projects/info", { name: "Alpha", note: "updated note" });
    assert.equal(setInfo.status, 200, setInfo.text);
    assert.equal(setInfo.json.projects.Alpha.note, "updated note");
    const classified = await ask(member, "PUT", `/threads/${thread}/classification`, { project: "Alpha" });
    assert.equal(classified.status, 200, classified.text);
    const tagged = mcpSaid(await mcpTool(station.door, row.token, "chat_configure", { tags: ["backend"] }));
    assert.ok(!tagged.error, tagged.text);
    assert.deepEqual(JSON.parse(tagged.text).tags, ["backend"]);

    // POST /projects/rename & POST /projects/merge (threads + PROJECTS.jsonl + preset_projects + read-only 403).
    assert.equal((await ask(member, "PUT", "/preset-projects", { presetProjects: { p1: { project: "Alpha", rev: 1, at: 10 } } })).status, 200);
    assert.equal((await ask(viewer, "POST", "/projects/rename", { from: "Alpha", to: "Gamma" })).status, 403);
    const renamed = await ask(member, "POST", "/projects/rename", { from: "Alpha", to: "Gamma" });
    assert.equal(renamed.status, 200, renamed.text);
    assert.equal(renamed.json.local.updated, 1);
    assert.ok(infoText().includes('"name":"Gamma"'), infoText());
    const ppAfter = await ask(member, "GET", "/preset-projects");
    assert.equal(ppAfter.json.presetProjects.p1.project, "Gamma");
    assert.equal(ppAfter.json.presetProjects.p1.rev, 1);
    assert.ok(typeof ppAfter.json.presetProjects.p1.ren === "number");

    assert.equal((await ask(member, "PUT", "/projects/info", { name: "Target", note: "dest" })).status, 200);
    assert.equal((await ask(viewer, "POST", "/projects/merge", { from: "Gamma", to: "Target" })).status, 403);
    const merged = await ask(member, "POST", "/projects/merge", { from: "Gamma", to: "Target" });
    assert.equal(merged.status, 200, merged.text);
    assert.equal(merged.json.local.updated, 1);
    assert.equal((db.prepare("SELECT project FROM threads WHERE id = ?").get(thread) as { project: string }).project, "Target");
    db.close();

    // POST /presets/clone & DELETE /presets/clones/:id (validation, read-only 403, cached "there", 404 drop).
    assert.equal((await ask(viewer, "POST", "/presets/clone", { url: "AFK-surf/monoid" })).status, 403);
    assert.equal((await ask(viewer, "DELETE", "/presets/clones/c-abc12")).status, 403);
    assert.equal((await ask(member, "POST", "/presets/clone", { url: "file:///etc/passwd" })).status, 400);
    assert.equal((await ask(member, "POST", "/presets/clone", { url: "-u evil" })).status, 400);
    assert.equal((await ask(member, "DELETE", "/presets/clones/c-missing")).status, 404);
    const cachedRepo = join(a.data, "repos", "demo-repo");
    mkdirSync(join(cachedRepo, ".git"), { recursive: true });
    writeFileSync(join(cachedRepo, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/acme/demo-repo.git\n');
    const there = await ask(member, "POST", "/presets/clone", { url: "acme/demo-repo" });
    assert.equal(there.status, 200, there.text);
    assert.equal(there.json.state, "there");
    assert.equal(there.json.repo, "github.com/acme/demo-repo");

    // Concurrent renames serialize while GET /status stays responsive.
    assert.equal((await ask(member, "PUT", "/projects/info", { name: "ConcX", note: "x" })).status, 200);
    assert.equal((await ask(member, "PUT", "/projects/info", { name: "ConcY", note: "y" })).status, 200);
    const [rx, ry, st] = await Promise.all([
      ask(member, "POST", "/projects/rename", { from: "ConcX", to: "ConcZ" }),
      ask(member, "POST", "/projects/rename", { from: "ConcY", to: "ConcZ" }),
      ask(member, "GET", "/status"),
    ]);
    const renameStatuses = [rx.status, ry.status].sort((x, y) => x - y);
    assert.deepEqual(renameStatuses, [200, 409], `expected [200, 409], got rx=${rx.status}:${rx.text} ry=${ry.status}:${ry.text}`);
    assert.equal(st.status, 200, st.text);

    // Hold rename_locks via slow peer, park an inbound PeerProjectRename on WaitPool,
    //    and prove sessions actor answers GET /status 200 BEFORE releasing the rename lock!
    assert.equal((await ask(member, "PUT", "/projects/info", { name: "HoldX", note: "hx" })).status, 200);
    holdNextProjectsNames = true;
    const localRenameP = ask(member, "POST", "/projects/rename", { from: "HoldX", to: "HoldZ" }).catch((e) => ({ status: 0, text: String(e), json: null }));
    await withTimeout(peerHeld, 5000, "timed out waiting for peerHeld");
    const peerConn = await peerEp.connect({ id: a.id, ips: [`127.0.0.1:${port}`] }, Buffer.from("stillfail/station/2"));
    const peerRenameP = (async () => {
      const s = await peerConn.openBi();
      const now = Date.now();
      await writeLine(s, {
        workspace: "w1",
        request: { method: "thread.classify", rename: { from: "Target", to: "TargetViaPeer", action: "rename", opId: "op-peer-r4", renamedAt: now, wallAt: now, originSeq: 1 } },
      });
      await s.finish();
      return await new LineReader(s).line();
    })().catch((e) => ({ error: String(e) }));
    await new Promise((r) => setTimeout(r, 60));
    const stWhileParked = await ask(member, "GET", "/status");
    assert.equal(stWhileParked.status, 200, "sessions actor must answer GET /status while inbound PeerProjectRename is parked");
    releasePeerResolve?.();
    const [localRenameRes, peerRenameRes] = await Promise.all([localRenameP, peerRenameP]);
    assert.equal(localRenameRes.status, 200, localRenameRes.text);
    assert.ok(peerRenameRes.result && typeof peerRenameRes.result.updated === "number", JSON.stringify(peerRenameRes));
    peerConn.close(0, "done");
  } finally {
    peerAcceptDone = true;
    releasePeerResolve?.();
    await peerEp.close().catch(() => {});
    await memberEp.close();
    await viewerEp.close();
    await otherWsEp.close();
    await station.stop();
  }
});
