// Two accounts signed in at once on the native `core_runtime` (`live-contract-cloud-station.test.mjs`'s loopback
// cloud and station, `core_runtime_stdio`): started cold with no `account.switch`, each account's slot links its own
// station (one stream each), what the app asks of no workspace counts every account's (`slot_peers.pion`), and what
// the company's account sends and hears stays its own.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const COMPANY = { sub: "u-company", email: "boss@example.com", name: "Boss", sid: "c" };

/// The account database `name` of `dir` (`databases/account-<sub>.db`), wherever the shell keeps it.
function dbFile(dir, name) {
  const file = fs.readdirSync(dir, { recursive: true }).map(String).find((n) => path.basename(n) === name);
  assert.ok(file, `${name} kept`);
  return path.join(dir, file);
}

export function registerMultiAccountTests({ Loopback, Core, signedIn, signedInToo, keepStorage, viewOf, onAbort, WS, WS_COMPANY, STATION_ID, BUILD }) {
  const twoSignedIn = (dataDir, server) => {
    signedIn(dataDir, server);
    signedInToo(dataDir, server, COMPANY);
    server.meWorkspaces.set("u-live", [{ id: WS, name: "Personal Workspace" }]);
    server.meWorkspaces.set("u-company", [{ id: WS_COMPANY, name: "Company Workspace" }]);
    keepStorage(dataDir, "device/prefs", { device: { workspace: WS } });
    keepStorage(dataDir, "device/choice", { workspaceOwners: { [WS_COMPANY]: "u-company", [WS]: "u-live" } });
  };
  const titlesOf = (v) => (v?.days ?? []).flatMap((d) => (d.items ?? []).map((item) => item.title));

  test("live contract: two accounts started cold link a station each; every account's marks, notices and waits said whole; each account's station kept in its own database", { timeout: 60_000 }, async (t) => {
    const server = await new Loopback().listen();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-live-contract-multi-"));
    twoSignedIn(dataDir, server);
    const core = new Core(dataDir, server.origin);
    const state = { step: "two accounts start" };
    onAbort(t, core, server, state);
    try {
      await core.waitFor((m) => m.id === 0 && m.auth);
      assert.ok(!(await core.call(1, "client.device", { app: "desktop", build: BUILD, locale: "en" })).error);
      core.send({ id: 10, subscribe: { topic: "workspaces" } });
      const entryOf = (v, sub) => (Array.isArray(v) ? v : []).find((e) => e.account?.sub === sub);
      await core.waitFor((m) => m.id === 10 && entryOf(viewOf(core, 10), "u-live")?.loaded && entryOf(viewOf(core, 10), "u-company")?.loaded, "both accounts loaded");
      state.step = "each account's station";
      const streams = () => [...server.sse];
      const personal = await core.call(2, "station.connect", { station: STATION_ID });
      assert.equal(personal.ok?.station, `${WS}/${STATION_ID}`, JSON.stringify(personal));
      await server.heard((e) => e.method === "GET" && e.path === "/events");
      const personalStream = streams()[0];
      const company = await core.call(3, "station.connect", { station: `${WS_COMPANY}/${STATION_ID}` });
      assert.equal(company.ok?.station, `${WS_COMPANY}/${STATION_ID}`, JSON.stringify(company));
      await server.heard((e) => e.method === "GET" && e.path === "/events" && streams().length === 2);
      const companyStream = streams().find((s) => s !== personalStream);
      assert.ok(companyStream, "the company's slot opened a stream of its own");
      // (each slot's own stream: its station's shared chats read and kept by its own slot, `/chats?shared=1` twice)
      await server.heard((e) => e.method === "GET" && e.path === "/chats" && e.url?.search === "?shared=1" && server.seen.filter((x) => x.path === "/chats" && x.url?.search === "?shared=1").length >= 2);
      state.step = "what is every account's";
      core.send({ id: 22, subscribe: { topic: "workspaceMarks" } });
      core.send({ id: 23, subscribe: { topic: "notify" } });
      core.send({ id: 24, subscribe: { topic: "status" } });
      core.send({ id: 25, subscribe: { topic: "doing" } });
      core.send({ id: 26, subscribe: { topic: "notices" } });
      await core.waitFor((m) => m.id === 22 && Object.keys(viewOf(core, 22)?.workspaces ?? {}).length === 2, "both workspaces marked");
      assert.deepEqual(Object.keys(viewOf(core, 22).workspaces).sort(), [WS, WS_COMPANY].sort());
      await core.waitFor((m) => m.id === 23 && (viewOf(core, 23)?.workspaces ?? []).length === 2, "both workspaces heard of");
      assert.deepEqual(viewOf(core, 23).workspaces.map((w) => w.id).sort(), [WS, WS_COMPANY].sort());
      for (const id of [24, 25, 26]) {
        await core.waitFor((m) => m.id === id && ("value" in m || "error" in m), `topic ${id}`);
        assert.ok(!core.messages.some((m) => m.id === id && "error" in m), `topic ${id} answered`);
      }
      // Non-primary account slot (`u-company`, `WS_COMPANY`) calls through `core_runtime` (`route_call` ->
      // `admit_call` -> `slot_routing` -> `emit_reply`): replies must carry handshake `conn` and `WS_COMPANY`'s `authGen`.
      state.step = "company slot calls";
      const latestAuth = [...core.messages].reverse().find((m) => m.id === 0 && m.auth)?.auth;
      assert.ok(latestAuth && typeof latestAuth.conn === "number" && latestAuth.conn > 0, "multi-account auth handshake present");
      const companyAuthGen = latestAuth.scopes?.[WS_COMPANY] ?? latestAuth.global;
      assert.equal(company.conn, latestAuth.conn, `company station.connect ok must carry conn: ${JSON.stringify(company)}`);
      assert.equal(company.authGen, companyAuthGen, `company station.connect ok must carry WS_COMPANY authGen: ${JSON.stringify(company)}`);
      const companyDraftKey = `new:${WS_COMPANY}`;
      const companyPut = await core.call(27, "draft.put", { key: companyDraftKey, text: "company slot draft" });
      assert.ok(!companyPut.error, JSON.stringify(companyPut));
      assert.equal(companyPut.conn, latestAuth.conn, `company draft.put ok must carry conn: ${JSON.stringify(companyPut)}`);
      assert.equal(companyPut.authGen, companyAuthGen, `company draft.put ok must carry WS_COMPANY authGen: ${JSON.stringify(companyPut)}`);
      const companyGet = await core.call(28, "draft.get", { key: companyDraftKey });
      assert.equal(companyGet.ok?.text, "company slot draft", JSON.stringify(companyGet));
      assert.equal(companyGet.conn, latestAuth.conn, `company draft.get ok must carry conn: ${JSON.stringify(companyGet)}`);
      assert.equal(companyGet.authGen, companyAuthGen, `company draft.get ok must carry WS_COMPANY authGen: ${JSON.stringify(companyGet)}`);
      const companyVault = await core.call(29, "vault.state", { workspace: WS_COMPANY });
      assert.ok(companyVault.ok !== undefined, JSON.stringify(companyVault));
      assert.equal(companyVault.conn, latestAuth.conn, `company vault.state ok must carry conn: ${JSON.stringify(companyVault)}`);
      assert.equal(companyVault.authGen, companyAuthGen, `company vault.state ok must carry WS_COMPANY authGen: ${JSON.stringify(companyVault)}`);
      // Secondary-account `link.parse` must route to `u-company` slot instead of primary `dev` returning null (P0-2).
      const companyLink = await core.call(30, "link.parse", { url: `${server.origin}/w/${WS_COMPANY}/s/${STATION_ID}/chats/7` });
      assert.equal(companyLink.ok?.opens, "chat", `secondary link.parse must resolve: ${JSON.stringify(companyLink)}`);
      assert.equal(companyLink.ok?.workspace, WS_COMPANY, JSON.stringify(companyLink));
      assert.equal(companyLink.ok?.station, STATION_ID, JSON.stringify(companyLink));
      assert.equal(companyLink.ok?.chat, "7", JSON.stringify(companyLink));
      // Secondary-account board composer key `new:<ws>:board:<id>` must route to `u-company` without `auth_stale` (P0-1).
      const companyBoard = await core.call(31, "composer.text", { key: `new:${WS_COMPANY}:board:card-7`, station: `${WS_COMPANY}/${STATION_ID}`, text: "company board note" });
      assert.ok(!companyBoard.error, `secondary board composer.text must succeed: ${JSON.stringify(companyBoard)}`);
      assert.ok(!core.messages.some((m) => typeof m.id === "number" && m.id < 0), "nothing said of the slots' own shadows");
      // (each account's station's chat shown by its own slot before the core stops: what was waited on above is the
      // station hearing `GET /chats?shared=1`, not the core taking its answer, which a wake does after the app's
      // messages, never the messages themselves. A slot lists the loopback station, linked under its bare address,
      // only as its own workspace is the one in view (`station_briefs_for_scope`), so each is looked at in turn, as a
      // person switching workspaces does)
      state.step = "each account's station's chat shown";
      core.send({ id: 32, subscribe: { topic: "chats", scope: WS_COMPANY } });
      core.send({ id: 33, subscribe: { topic: "chats", scope: WS } });
      await core.waitFor((m) => m.id === 33 && titlesOf(viewOf(core, 33)).length > 0, "the personal station's chat shown");
      assert.ok(!(await core.call(34, "prefs.set", { workspace: WS_COMPANY })).error, "the company's workspace looked at");
      await core.waitFor((m) => m.id === 32 && titlesOf(viewOf(core, 32)).length > 0, "the company's station's chat shown");
      await core.close();
      // each account's station read and kept by its own slot, in its own database
      for (const [name, sub, binding] of [["account-u-live.db", "u-live", WS], ["account-u-company.db", "u-company", WS_COMPANY]]) {
        const { DatabaseSync } = await import("node:sqlite");
        const db = new DatabaseSync(dbFile(dataDir, name), { readOnly: true });
        try {
          assert.deepEqual(db.prepare("SELECT id FROM chat").all().map((r) => r.id), ["chat-1"], `${sub}: its station's chat kept`);
          const bindings = JSON.parse(db.prepare("SELECT value FROM meta WHERE key = 'membership:station_bindings'").get()?.value ?? "{}");
          assert.deepEqual(Object.keys(bindings), [binding], `${sub}: its own workspace's station bound alone`);
        } finally { db.close(); }
      }
      assert.deepEqual(server.broken, [], "every request is one still.fail cloud and the station take");
    } finally {
      state.ended = true;
      await core.stop();
      await server.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
}
