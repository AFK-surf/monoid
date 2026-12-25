import { legacyFolderId, mergeUserFolders, userFoldersOf } from "../../shared/folder-records.ts";
// What a viewer marks, as admin/mod.rs answers it: read positions, names, pins, keeping, dismissing, closing a card,
// widget states.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Admin, readOnlyMay } from "../src/api/admin.ts";
import type { Request } from "../src/api/request.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { Store, newMessage } from "../src/store/store.ts";
import { StationParts } from "../src/parts.ts";
import { CodedRefusal, code } from "../src/ops/notice-code.ts";
import { choiceConfirms, matchCloseCardOption } from "../src/store/card-choice.ts";
import { ManagedMcp } from "../src/tools/managed-mcp.ts";
import { ManagedMcpAsks } from "../src/tools/managed-mcp-tool.ts";

const viewer = { sub: "u", email: "a@x", name: "A", role: "member", workspace: "w", device: "d" };
const readers: any = { names: new Map(), read: async (op: string, a: any) => JSON.stringify({ op, id: a.id }) };

function rig() {
  const store = Store.open(":memory:", null);
  store.insertSession({ key: "s1", connect: "ds", runtime: "claude", profile: "cc", workspace: "/w/s1", token: "t", createdAt: 1, lastActiveAt: 1 });
  const chat = store.openThread("ember", "CHAT", "1.1", null, "a@x");
  const slack = store.openThread("slack", "C1", "2.2", null, null);
  store.insertMessage(newMessage(chat.id, "1.2", "person", "a@x", "hi"));
  store.insertMessage(newMessage(chat.id, "1.3", "agent", "s1", "which one?"));
  const admin = new Admin(readers, { store });
  const ask = async (method: string, path: string, body?: unknown) => {
    const r: Request = { method, path, query: [], headers: {}, body: Buffer.from(body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body)), viewer, lang: "en" };
    const a = await admin.handle(r);
    return [a.status, JSON.parse(String(a.body))] as const;
  };
  return { store, chat, slack, ask };
}

test("read positions, names, keeping and dismissing", async () => {
  const { store, chat, slack, ask } = rig();
  assert.deepEqual(await ask("PUT", `/threads/${chat.id}/read`, { n: 1 }), [200, { viewer: "a@x", thread: chat.id, n: 1 }]);
  assert.deepEqual(await ask("PUT", `/threads/${chat.id}/read`, { n: 0 }), [200, { viewer: "a@x", thread: chat.id, n: 1 }]);
  assert.deepEqual(await ask("PUT", `/threads/${chat.id}/read`, { n: 1.5 }), [400, { error: "n must be an integer", errorCode: { key: "station.admin.badN" } }]);
  assert.deepEqual(await ask("PUT", `/threads/${chat.id}/read`, { n: "x" }), [400, { error: "n must be an integer", errorCode: { key: "station.admin.badN" } }]);
  assert.equal((await ask("PUT", `/threads/${chat.id}/read`, "{")).join(), [400, { error: "invalid JSON" }].join());
  assert.deepEqual(await ask("PUT", `/threads/999/read`, { n: 1 }), [404, { error: "unknown thread 999", errorCode: { key: "station.refused.chat.gone" } }]);
  assert.deepEqual(await ask("PUT", `/threads/${chat.id}/title`, { title: "  named  " }), [200, { op: "thread", id: String(chat.id) }]);
  assert.equal(store.getThread(chat.id)!.title, "named");
  assert.equal((await ask("PUT", `/threads/${slack.id}/title`, { title: "x" }))[0], 400);
  assert.deepEqual(await ask("PUT", `/threads/${chat.id}/keep`), [200, { kept: true }]);
  assert.deepEqual([...store.keptChats("a@x")], [chat.id]);
  assert.deepEqual(await ask("DELETE", `/threads/${chat.id}/keep`), [200, { kept: false }]);
  assert.deepEqual([...store.keptChats("a@x")], []);
  assert.equal((await ask("PUT", `/threads/${chat.id}/dismissed`, { n: 1 }))[0], 404);
  assert.deepEqual(await ask("PUT", `/threads/${chat.id}/dismissed`, { n: 2 }), [200, { dismissed: { thread: chat.id, n: 2 } }]);
  const [n] = store.insertMessage({ ...newMessage(chat.id, "1.4", "agent", "s1", "deploy?"), card: { type: "options", options: [{ label: "no", action: "close" }] } });
  assert.deepEqual(await ask("PUT", `/threads/${chat.id}/closed-card`, { n }), [400, { error: "option must be one the agent offered", errorCode: { key: "station.admin.badOption" } }]);
  for (const bad of [0, "x", 1.5]) assert.deepEqual(await ask("PUT", `/threads/${chat.id}/closed-card`, { n: bad, option: "no" }), [400, { error: "n must be an integer", errorCode: { key: "station.admin.badN" } }]);
  assert.deepEqual(await ask("PUT", `/threads/${chat.id}/closed-card`, { n, option: " no " }), [200, { closedCard: { thread: chat.id, n } }]);
  assert.equal(store.readPosition("a@x", chat.id), n);
});

test("hiding is a personal mark, can be undone, and does not archive the chat", async () => {
  const { store, chat, ask } = rig();
  const changes: unknown[] = [];
  store.subscribe((change) => changes.push(change));
  assert.equal(readOnlyMay({ method: "PUT", path: `/threads/${chat.id}/hidden` }), true);
  assert.equal((await ask("PUT", `/threads/${chat.id}/hidden`, { hidden: "yes" }))[0], 400);
  assert.deepEqual(await ask("PUT", `/threads/${chat.id}/hidden`, { hidden: true }), [200, { hidden: true }]);
  assert.deepEqual(store.db.prepare("SELECT viewer, thread FROM hidden_chats").all().map((r) => [r.viewer, r.thread]), [["a@x", chat.id]]);
  assert.equal(store.getThread(chat.id)!.hiddenAt, null);
  assert.deepEqual(changes.at(-1), { type: "hidden", viewer: "a@x", thread: chat.id, hidden: true });
  assert.deepEqual(await ask("PUT", `/threads/${chat.id}/hidden`, { hidden: false }), [200, { hidden: false }]);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM hidden_chats").get()!.n, 0);
  assert.equal(readOnlyMay({ method: "PUT", path: `/threads/${chat.id}/muted` }), true);
  assert.deepEqual(await ask("PUT", `/threads/${chat.id}/muted`, { muted: true }), [200, { muted: true }]);
  assert.deepEqual(await ask("PUT", `/threads/${chat.id}/muted`, { muted: false }), [200, { muted: false }]);
  store.close();
});

test("sessions' names, pins and widget states", async () => {
  const { store, ask } = rig();
  assert.deepEqual(await ask("POST", "/sessions/s1/title", { title: "x".repeat(100) }), [200, { ok: true }]);
  assert.equal(store.getSession("s1")!.title, "x".repeat(80));
  assert.deepEqual(await ask("POST", "/sessions/nope/title", {}), [404, { error: "unknown session nope", errorCode: { key: "station.refused.chat.gone" } }]);
  assert.deepEqual(await ask("PUT", "/sessions/s1/pin"), [200, { session: "s1", pinned: true, folder: null }]);
  assert.deepEqual(await ask("DELETE", "/sessions/s1/pin"), [200, { session: "s1", pinned: false }]);
  assert.deepEqual(await ask("PUT", "/sessions/s1/widget-state", { state: {} }), [400, { error: "path is required" }]);
  assert.deepEqual(await ask("PUT", "/sessions/s1/widget-state", { path: "w.html", state: { modelContent: { a: 1 } } }), [200, { ok: true }]);
  assert.equal(store.widgetState("s1", "w.html"), '{"modelContent":{"a":1}}');
  assert.equal((await ask("PUT", "/sessions/s1/widget-state", { path: "w.html", state: "x".repeat(17000) }))[0], 400);
});

test("a card is closed by its option's id when it gives ids, keeping its own label, and never by a wrong id", async () => {
  const store = Store.open(":memory:", null);
  store.insertSession({ key: "s1", connect: "ds", runtime: "claude", profile: "cc", workspace: "/w/s1", token: "t", createdAt: 1, lastActiveAt: 1 });
  const chat = store.openThread("ember", "CHAT", "1.1", null, "a@x");
  store.insertMessage(newMessage(chat.id, "1.2", "person", "a@x", "hi"));
  const told: [string, string | undefined][] = [];
  let refused: string | CodedRefusal | null = null;
  const parts = new StationParts();
  parts.cardChoice("mcpServer", { may: () => refused, chosen: (_v, _c, option, _at, optionId) => void told.push([option, optionId]) });
  const admin = new Admin(readers, { store, parts });
  const ask = async (body: unknown) => {
    const r: Request = { method: "PUT", path: `/threads/${chat.id}/closed-card`, query: [], headers: {}, body: Buffer.from(JSON.stringify(body)), viewer, lang: "en" };
    const a = await admin.handle(r);
    return [a.status, JSON.parse(String(a.body))] as const;
  };
  const kept = (n: number) => store.db.prepare("SELECT option FROM card_choices WHERE thread = ? AND n = ?").get(chat.id, n)?.option ?? null;
  const closed = (n: number) => store.db.prepare("SELECT 1 FROM closed_cards WHERE thread = ? AND n = ?").get(chat.id, n) !== undefined;
  // (posted by a station speaking Chinese)
  const post = (ts: string, ids: boolean) => store.insertMessage({
    ...newMessage(chat.id, ts, "agent", "s1", "批准吗？"),
    card: {
      type: "options",
      options: [
        { ...(ids ? { id: "confirm" } : {}), label: "批准并应用", action: "close", recommended: true },
        { ...(ids ? { id: "decline" } : {}), label: "拒绝", action: "close" },
      ],
      mcpServer: { ask: "mcp_1", action: "upsert", name: "docs" },
    },
  })[0];

  const n = post("1.3", true);
  assert.equal((await ask({ n }))[0], 400, "neither a label nor an id");
  assert.equal((await ask({ n, option: " ", optionId: " " }))[0], 400);
  // Who may choose is asked first: refused, the card stays.
  refused = "Only workspace owners or admins can approve MCP server changes.";
  assert.deepEqual(await ask({ n, option: "Approve and apply", optionId: "confirm" }), [403, { error: refused }]);
  assert.equal(closed(n), false);
  // A coded refusal of the part says its code beside the same words.
  refused = new CodedRefusal(refused, { errorCode: code("station.refused.mcp.askGone") });
  assert.deepEqual(await ask({ n, option: "Approve and apply", optionId: "confirm" }), [403, { error: refused.message, errorCode: { key: "station.refused.mcp.askGone" } }]);
  assert.equal(closed(n), false);
  refused = null;
  // A wrong id closes nothing, even with a label of the card's beside it.
  assert.equal((await ask({ n, option: "批准并应用", optionId: "nope" }))[0], 409);
  assert.equal(closed(n), false);
  assert.equal((await ask({ n, option: "批准并应用", optionId: "decline " }))[0], 200, "the id decides, not the label");
  assert.deepEqual([kept(n), told], ["拒绝", [["拒绝", "decline"]]]);

  // The label shown in the viewer's language (not the card's) closes it by its id; the card's own label is kept.
  const n2 = post("1.4", true);
  assert.deepEqual(await ask({ n: n2, option: "Approve and apply", optionId: "confirm" }), [200, { closedCard: { thread: chat.id, n: n2 } }]);
  assert.deepEqual([kept(n2), told.at(-1)], ["批准并应用", ["批准并应用", "confirm"]]);
  // Only its id: the same.
  const n3 = post("1.5", true);
  assert.equal((await ask({ n: n3, optionId: "confirm" }))[0], 200);
  assert.deepEqual([kept(n3), told.at(-1)], ["批准并应用", ["批准并应用", "confirm"]]);

  // A card from before ids: its label decides; an id asked for is not the part's to go by.
  const n4 = post("1.6", false);
  assert.equal((await ask({ n: n4, option: "Approve and apply", optionId: "confirm" }))[0], 409, "a label not the card's closes nothing");
  assert.equal(closed(n4), false);
  assert.equal((await ask({ n: n4, option: " 拒绝 ", optionId: "confirm" }))[0], 200);
  assert.deepEqual([kept(n4), told.at(-1)], ["拒绝", ["拒绝", undefined]]);
  store.close();
});

test("choiceConfirms: the id wins over the label, a blank id falls back to it, both trimmed", () => {
  assert.equal(choiceConfirms("anything", "Yes", " confirm "), true);
  assert.equal(choiceConfirms("Yes", "Yes", "decline"), false);
  assert.equal(choiceConfirms(" Yes ", "Yes", "   "), true);
  assert.equal(choiceConfirms("No", "Yes", ""), false);
  assert.equal(choiceConfirms(" Yes ", "Yes"), true);
  assert.equal(choiceConfirms("No", "Yes"), false);
});

test("a card whose only id is on a non-closing option is still chosen by label", () => {
  const card = { type: "options", options: [{ label: "Yes", action: "close" }, { label: "Later", id: "later", action: "reply" }] };
  assert.deepEqual(matchCloseCardOption(card, "Yes", "later"), { label: "Yes" });
  assert.equal(matchCloseCardOption(card, "Later", "later"), null);
  const ids = { type: "options", options: [{ label: "Yes", id: "yes", action: "close" }] };
  assert.equal(matchCloseCardOption(ids, "Yes", "nope"), null);
  assert.deepEqual(matchCloseCardOption(ids, "x", "yes"), { label: "Yes", id: "yes" });
});

test("pin moves preserve time, conditional undo respects later changes, deletions heal on replay", async () => {
  const { store, ask } = rig();
  const pin = "/sessions/s1/pin";
  assert.equal((await ask("PUT", pin, { folder: "a!" }))[0], 400);
  await ask("PUT", pin);
  const at = store.pins(viewer.email).get("s1");
  assert.deepEqual(await ask("PUT", pin, { folder: "a" }), [200, { session: "s1", pinned: true, folder: "a" }]);
  assert.equal(store.pins(viewer.email).get("s1"), at);
  const move = (expectPinned?: boolean) => ask("POST", "/sessions/batch-pin", {
    items: [{ session: "s1", pinned: true, folder: "b", expectPinned, expectFolder: null }],
  });
  assert.equal((await move())[1].skipped, 1, "an explicit null only matches a chat outside folders");
  assert.equal((await move(false))[1].skipped, 1, "a plan cannot overwrite a concurrent drag");
  const undo = (expectFolder: string) => ask("POST", "/sessions/batch-pin", { items: [{ session: "s1", pinned: false, expectFolder, expectPinned: true }] });
  assert.equal((await undo("b"))[1].skipped, 1);
  assert.equal((await undo("a"))[1].applied, 1);
  assert.equal(store.pins(viewer.email).size, 0);
  store.insertSession({ key:"foreign", connect:"ds", runtime:"claude", profile:"cc", workspace:"/w/foreign", token:"tf", createdAt:1,lastActiveAt:1, ws:"other" });
  store.setPin(viewer.email, "foreign", true, "a");
  const gone = { folders: { a: { id: "a", gone: true, rev: 2, updatedAt: 10 } } };
  assert.deepEqual(await ask("PUT", "/folders", gone), [200, gone]);
  await ask("PUT", pin, { folder: "a" });
  store.setPin("bob@example.com", "s1", true, "a");
  assert.deepEqual(await ask("PUT", "/folders", gone), [200, gone]);
  assert.deepEqual([...store.pins(viewer.email).keys()], ["foreign"]);
  assert.equal(store.db.prepare("SELECT folder FROM pins WHERE session='foreign'").get()?.folder, "a");
  assert.equal(store.pins("bob@example.com").size, 1);
  assert.deepEqual(await ask("GET", "/folders"), [200, gone]);
  store.close();
});

test("migration selects personal participation, upgrades top pins and never repeats an undone move", async () => {
  for (const singleMember of [false,true]) {
    const { store, chat, ask } = rig();
    store.joinThread(chat.id, "s1", "ds");
    store.db.prepare("UPDATE threads SET project='A' WHERE id=?").run(chat.id);
    store.setPin(viewer.email,"s1",true);
    const at = store.pins(viewer.email).get("s1");
    for (const key of ["other", "own", "manual", "pinned", "hidden", "slack", "foreign", "invalid", "alias"]) {
      store.insertSession({ key, connect: "ds", runtime: "claude", profile: "cc", workspace: "/w/"+key, token: key, createdAt: 1, lastActiveAt: 1 });
      const t = store.openThread("ember","CHAT",key,null,key === "own" ? "A@X" : "other@example.com");
      store.joinThread(t.id,key,"ds");
      store.db.prepare("UPDATE threads SET project='A', hidden_at=? WHERE id=?").run(key === "hidden" ? 1 : null,t.id);
      if (key === "foreign") store.db.prepare("UPDATE sessions SET ws='other' WHERE key=?").run(key);
      if (key === "alias") store.db.prepare("UPDATE sessions SET conv='foreign' WHERE key=?").run(key);
      if (["foreign","alias","invalid"].includes(key)) store.db.prepare("UPDATE threads SET project=? WHERE id=?").run(key === "invalid" ? "bad\u0080" : "Private",t.id);
      if (key === "pinned") store.setPin(viewer.email,key,true,"mine");
      if (key === "slack") {
        store.db.prepare("INSERT INTO identities(viewer,slack_user,at) VALUES(?,?,?)").run(viewer.email,"U1",1);
        store.insertMessage(newMessage(t.id, "2.4", "person", "U1", "hi"));
      }
    }
    const migrate = () => ask("POST","/folders/migrate-from-projects",{singleMember, extraSessions:["manual","foreign","invalid","alias"]});
    assert.equal((await ask("POST","/sessions/batch-pin",{items:[{session:"foreign",pinned:true}]}))[0],404);
    const result = await migrate();
    assert.deepEqual(result,[200,{migratedCount: singleMember ? 5 : 4, discoveredFolders:[{id:"p_559aead08264",name:"A"}]}]);
    assert.equal(store.pins(viewer.email).get("s1"),at);
    assert.equal(store.db.prepare("SELECT folder FROM pins WHERE session='pinned'").get()?.folder,"mine");
    store.setPin(viewer.email,"s1",false);
    assert.equal((await migrate())[1].migratedCount,0);
    assert.equal(store.pins(viewer.email).has("s1"),false);
    store.close();
  }
});

test("offline migrations converge by UTF-8 project name, including after deletion", () => {
  const id = legacyFolderId("设计📚");
  assert.equal(id, "p_c5265a7230ed");
  const migrated = (at: number) => userFoldersOf({
    folders: { [id]: { id, name: "设计📚", rev: 1, updatedAt: at } },
    order: { top: ["folder:" + id], rev: 1, updatedAt: at },
    migratedFromProjects: { rev: 1, at }, migratedStations: { s: at },
  });
  const a = migrated(12);
  const b = migrated(31);
  assert.deepEqual(mergeUserFolders(a,b), b);
  assert.deepEqual(mergeUserFolders(b,a), b);
  const removed = userFoldersOf({ folders: { [id]: { id, gone: true, rev: 1, updatedAt: 1 } } });
  assert.deepEqual(mergeUserFolders(removed,b).folders, removed.folders);
  assert.deepEqual(mergeUserFolders(b,removed).folders, removed.folders);
});

test("folder limits hold on input and on union without silently dropping a record", () => {
  const folder = (id: string) => ({ id, name: "A", rev: 1, updatedAt: 0 });
  for (const change of [{ name: "a,b" }, { refs: Array(51).fill("x") }, { rev: 0 }, { icon: "glyph:!" }, { prompt: "x".repeat(4001) }]) {
    assert.throws(() => userFoldersOf({ folders: { a: { ...folder("a"), ...change } } }));
  }
  const full = userFoldersOf({ folders: Object.fromEntries(Array.from({ length: 200 }, (_, i) => [String(i), folder(String(i))])) });
  assert.equal(Object.keys(mergeUserFolders(full, { folders: { a: folder("a") } }).folders).length, 201);
  const large = (start: number) => userFoldersOf({ folders: Object.fromEntries(Array.from({length: 100}, (_,i) => {
    const id = String(start+i);
    return [id,{ ...folder(id), prompt: "界".repeat(2000) }];
  })) });
  assert.throws(() => mergeUserFolders(large(0),large(100)), RangeError);
});

test("closing an MCP card distinguishes closed/already/rejected, ignores stale double-close, and preserves fresh approval with subscribe pruning", async () => {
  const dir = mkdtempSync(join(tmpdir(), "stillfail-marks-mcp-"));
  const store = Store.open(":memory:", null);
  const config = new ConfigFile(join(dir, "config.json"));
  const mgr = new ManagedMcp({ config });
  try {
    store.insertSession({ key: "s1", connect: "ds", runtime: "claude", profile: "cc", workspace: "/w/s1", token: "t", createdAt: 1, lastActiveAt: 1 });
    const chat = store.openThread("ember", "CHAT", "1.1", null, "owner@example.com");
    const owner = { sub: "u", email: "owner@example.com", name: "O", role: "owner", workspace: "w", device: "d" };
    const staleCard = {
      type: "options",
      options: [
        { id: "confirm", label: "Approve and apply", action: "close", recommended: true },
        { id: "decline", label: "Refuse", action: "close" },
      ],
      mcpServer: { ask: "mcp_stale1", action: "upsert", name: "docs" },
    };
    const [staleN] = store.insertMessage({ ...newMessage(chat.id, "1.2", "agent", "s1", "Add docs?"), card: staleCard });

    // 1. closeCardWithResult distinguishes closed, already, and rejected.
    assert.equal(store.closeCardWithResult("owner@example.com", chat.id, 999, "Refuse", "en", "decline"), "rejected");
    assert.equal(store.closeCardWithResult("owner@example.com", chat.id, staleN, "Nope", "en", "bogus"), "rejected");
    assert.equal(store.closeCardWithResult("owner@example.com", chat.id, staleN, "Refuse", "en", "decline"), "closed");
    assert.equal(store.closeCardWithResult("owner@example.com", chat.id, staleN, "Approve and apply", "en", "confirm"), "already");

    // A scheduling policy's card is the Pion station's: closing it here would say confirmed with no policy written.
    const [policyN] = store.insertMessage({ ...newMessage(chat.id, "1.3", "agent", "s1", "Use this policy?"), card: { type: "options", schedulingPolicy: { ask: "sp1" }, options: [{ label: "Use it", id: "confirm", action: "close" }, { label: "Keep", id: "decline", action: "close" }] } });
    assert.equal(store.closeCardWithResult("owner@example.com", chat.id, policyN, "Use it", "en", "confirm"), "rejected");
    assert.equal(store.closeCardWithResult("owner@example.com", chat.id, policyN, "Keep", "en", "decline"), "rejected");

    // 2. Route-level stale restore: mcp-asks.json still says "asked" while SQLite already closed the card.
    const asksFile = join(dir, "mcp-asks.json");
    writeFileSync(asksFile, JSON.stringify([{
      id: "mcp_stale1",
      session: "s1",
      ws: "w",
      action: "upsert",
      name: "docs",
      patch: { docs: { type: "http", url: "https://docs.example.com/mcp", headers: { Authorization: "Bearer stale-secret" } } },
      confirmLabel: "Approve and apply",
      state: "asked",
      thread: chat.id,
      ts: "1.2",
      by: null,
    }]));
    const notices: string[] = [];
    const noticeWaiters: (() => void)[] = [];
    const waitNotice = (count: number) =>
      new Promise<void>((resolve) => {
        const check = () => (notices.length >= count ? resolve() : void noticeWaiters.push(check));
        check();
      });
    const mcpAsks = new ManagedMcpAsks({
      managedMcp: mgr,
      config,
      data: dir,
      wsOf: (s) => (s === "s1" ? "w" : null),
      cards: {
        post: async (session, text, card) => {
          const ts = `1.${Date.now()}${Math.floor(Math.random() * 1000)}`;
          store.insertMessage({ ...newMessage(chat.id, ts, "agent", session, text), card: card as Record<string, unknown> });
          return { thread: chat.id, ts };
        },
        isPending: (thread, ts, askId) => store.isPendingMcpCard(thread, ts, askId),
        withdraw: (session, thread, ts) => { store.withdrawCard(session, thread, ts); },
      },
      notify: (_session, text) => {
        notices.push(text);
        for (const w of noticeWaiters.splice(0)) w();
      },
    });
    let chosenCalls = 0;
    const parts = new StationParts();
    parts.cardChoice("mcpServer", {
      may: (v, c, at) => mcpAsks.may(v, c, at),
      chosen: (v, c, option, at, optionId) => {
        chosenCalls += 1;
        mcpAsks.chosen(v, c, option, at, optionId);
      },
    });
    // Wire a fresh stale instance WITHOUT isPending reconciliation so `may` still passes, matching the stale-restore race.
    // Load `staleOnly` before `mcpAsks` so `mcpAsks.load()` has not yet scrubbed `mcp_stale1` on disk.
    const staleOnly = new ManagedMcpAsks({
      managedMcp: mgr,
      config,
      data: dir,
      wsOf: (s) => (s === "s1" ? "w" : null),
      cards: {
        post: async () => null,
      },
      notify: (_session, text) => void notices.push(text),
    });
    await staleOnly.load();
    const staleParts = new StationParts();
    staleParts.cardChoice("mcpServer", {
      may: (v, c, at) => staleOnly.may(v, c, at),
      chosen: (v, c, option, at, optionId) => {
        chosenCalls += 1;
        staleOnly.chosen(v, c, option, at, optionId);
      },
    });
    const staleAdmin = new Admin(readers, { store, parts: staleParts });
    const staleRes = await staleAdmin.handle({
      method: "PUT",
      path: `/threads/${chat.id}/closed-card`,
      query: [],
      headers: {},
      body: Buffer.from(JSON.stringify({ n: staleN, option: "Approve and apply", optionId: "confirm" })),
      viewer: owner,
      lang: "en",
    });
    assert.equal(staleRes.status, 200);
    assert.equal(chosenCalls, 0, "already-closed card must not call chosen()");
    assert.equal(config.raw().mcpServers, undefined, "stale double-close must not write config.json");
    assert.equal(notices.length, 0);

    await mcpAsks.load();
    // 3. Fresh approval with agents.ts store.subscribe queueMicrotask defer still applies chosen() cleanly.
    const stopSub = store.subscribe((change) => {
      if (change.type !== "thread") return;
      if (change.entries.length > 0 || change.answered !== undefined) {
        mcpAsks.pruneEnded(change.id);
      } else if (change.closed !== undefined) {
        const threadId = change.id;
        queueMicrotask(() => mcpAsks.pruneEnded(threadId));
      }
    });
    try {
      const posted = await mcpAsks.tool("s1", {
        action: "upsert",
        args: { name: "fresh", type: "http", url: "https://fresh.example.com/mcp", headers: { Authorization: "Bearer fresh-secret" } },
      }) as { ask: string };
      const freshEntry = store.db.prepare("SELECT n, card FROM entries WHERE thread = ? ORDER BY n DESC LIMIT 1").get(chat.id) as { n: number; card: string };
      assert.equal(JSON.parse(freshEntry.card).mcpServer.ask, posted.ask);
      const admin = new Admin(readers, { store, parts });
      const approveRes = await admin.handle({
        method: "PUT",
        path: `/threads/${chat.id}/closed-card`,
        query: [],
        headers: {},
        body: Buffer.from(JSON.stringify({ n: freshEntry.n, option: "Approve and apply", optionId: "confirm" })),
        viewer: owner,
        lang: "en",
      });
      assert.equal(approveRes.status, 200);
      assert.equal(chosenCalls, 1, "fresh close must invoke chosen() before microtask prune");
      await Promise.resolve();
      await mcpAsks.written();
      await waitNotice(1);
      const cfgServers = config.raw().mcpServers as Record<string, { headers?: Record<string, string> }> | undefined;
      assert.equal(cfgServers?.fresh?.headers?.Authorization, "Bearer fresh-secret");
      const persisted = readFileSync(asksFile, "utf8");
      assert.ok(persisted.includes("\"confirmed\""));
      assert.ok(!persisted.includes("fresh-secret"));
    } finally {
      stopSub();
    }
  } finally {
    await mgr.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
