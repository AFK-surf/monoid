// One chat of a station in two workspaces moved from one to the other and back (move/workspaces.ts, station_move with
// `workspace`): who sees it changes, its turn is waited for and it is held meanwhile, its agent is told once, a project
// the other workspace has not is left behind; what cannot go is refused saying what to do; the card is confirmed only
// by an owner or admin of both workspaces.
import assert from "node:assert/strict";
import { test } from "node:test";
import { sessionSeen } from "../src/api/seen.ts";
import { WorkspaceMoves } from "../src/move/workspaces.ts";
import { newSession } from "../src/sessions/lifecycle.ts";
import type { StoreChange } from "../src/store/rows.ts";
import { MoveAsks } from "../src/tools/move.ts";
import { StationParts } from "../src/parts.ts";
import { stationLang, tr } from "../src/ops/i18n.ts";
import { Rig, say, settle } from "./hub-fakes.ts";
import { mkdtempSync } from "node:fs";
import { PlainStore } from "../src/vault/plain.ts";
import { Secrets } from "../src/vault/secrets.ts";
import { VaultStore } from "../src/vault/store.ts";
import { join } from "node:path";
import { tmpdir } from "node:os";

const HOME = "w-home";
/// A vault of security mode's (a grant of it is held in memory alone, as the plain library's is written down too).
const VAULT = "v_01HZZZZZZZZZZZZZZZZZZZZZZZ";
const WORK = "w-work";

function station(o: { projects?: Record<string, string[]>; roles?: Record<string, Record<string, string>>; jobs?: { id: string; session: string; name: string }[] } = {}) {
  const rig = new Rig({ link: true, place: { workspace: HOME, station: "st" }, workspaces: [HOME, WORK] });
  const held: string[] = [];
  /// What was ended of the workspace each chat left, and its workspace then (parts.ts `leftWorkspace`).
  const left: { key: string; from: string; wsThen: string | null | undefined }[] = [];
  const jobs = o.jobs ?? [];
  const stopped: string[] = [];
  const moves = new WorkspaceMoves({
    store: rig.store,
    hub: {
      holdChat: async (k, why) => {
        held.push(k);
        await rig.hub.holdChat(k, why);
      },
      releaseChat: (k) => rig.hub.releaseChat(k),
      busy: (k) => rig.hub.busy(k),
      turnEnded: (k) => rig.hub.turnEnded(k),
      chatHeld: (k) => rig.hub.chatHeld(k),
    },
    home: () => HOME,
    workspaces: () => [{ id: HOME, name: "Kevin's" }, { id: WORK, name: "Microsoft" }],
    together: (k) => [k],
    handing: () => false,
    profiles: () => rig.config.profiles,
    knownProject: async (ws, name) => (o.projects?.[ws] ?? []).includes(name),
    roleIn: (ws, sub) => o.roles?.[ws]?.[sub] ?? null,
    jobs: {
      up: (keys) => jobs.filter((j) => keys.includes(j.session) && !stopped.includes(j.id)),
      stop: async (id) => void stopped.push(id),
    },
    left: (key, from) => void left.push({ key, from, wsThen: rig.store.getSession(key)?.ws }),
  });
  return { rig, moves, held, left, stopped };
}

const chat = async (rig: Rig, ws: string, title = "a chat") => newSession(rig.hub, { runtime: "claude", createdBy: "kevin@x", ws, title });

const home = { workspace: HOME, home: true };
const work = { workspace: WORK, home: false };

test("a chat moves to another workspace of its station and back: who sees it, what is told, what its agent hears", async () => {
  const { rig, moves, held } = station({ projects: { [WORK]: [] } });
  const [key, thread] = await chat(rig, HOME);
  rig.store.setThreadClassification(thread.id, { project: "alpha", force: true });
  await settle();
  assert.ok(sessionSeen(rig.store, home, key) && !sessionSeen(rig.store, work, key));
  const told: StoreChange[] = [];
  const off = rig.store.subscribe((c) => void told.push(c));
  const out = await moves.move(key, HOME, WORK, "kevin@x");
  off();
  assert.deepEqual(out.keys, [key]);
  assert.deepEqual(out.projectsCleared, ["alpha"]);
  assert.deepEqual(held, [key], "held while it switched");
  assert.equal(rig.hub.chatHeld(key), null, "let go after");
  assert.equal(rig.store.getSession(key)?.ws, WORK);
  assert.equal(rig.hub.wsOf(key), WORK);
  assert.ok(!sessionSeen(rig.store, home, key) && sessionSeen(rig.store, work, key), "the other workspace's people see it, not the first's");
  // (its row and its thread told changed: devices of both workspaces read them again, events.ts tellShared)
  assert.ok(told.some((c) => c.type === "session" && c.key === key));
  assert.ok(told.some((c) => c.type === "thread" && c.id === thread.id));
  assert.equal(rig.store.getThread(thread.id)?.project ?? "", "", "a project the other workspace has not is left behind");
  const note = rig.store.untoldMovedNote(key);
  assert.match(note ?? "", /from workspace Kevin's to workspace Microsoft/);
  assert.match(note ?? "", /alpha/);
  assert.match(note ?? "", /ask for them again/);
  // Back: the home one's chats say no workspace.
  const back = await moves.move(key, WORK, HOME, "kevin@x");
  assert.deepEqual(back.keys, [key]);
  assert.equal(rig.store.getSession(key)?.ws, null);
  assert.ok(sessionSeen(rig.store, home, key) && !sessionSeen(rig.store, work, key));
  assert.match(rig.store.untoldMovedNote(key) ?? "", /from workspace Microsoft to workspace Kevin's/);
  await rig.close();
});

test("a project the other workspace has too stays with the chat", async () => {
  const { rig, moves } = station({ projects: { [WORK]: ["alpha"] } });
  const [key, thread] = await chat(rig, HOME);
  rig.store.setThreadClassification(thread.id, { project: "alpha", force: true });
  const out = await moves.move(key, HOME, WORK, "kevin@x");
  assert.deepEqual(out.projectsCleared, []);
  assert.equal(rig.store.getThread(thread.id)?.project, "alpha");
  await rig.close();
});

test("what cannot move to another workspace is refused, saying what to do", async () => {
  const { rig, moves } = station();
  const [key] = await chat(rig, HOME);
  assert.match(moves.check("chat:c-none", HOME, WORK) ?? "", /no chat chat:c-none.*chat_list/);
  assert.match(moves.check(key, HOME, HOME) ?? "", /in workspace Kevin's already/);
  assert.match(moves.check(key, WORK, HOME) ?? "", /is in workspace Kevin's, not Microsoft: ask from a chat in its workspace/);
  assert.match(moves.check(key, HOME, "w-else") ?? "", /not in workspace w-else/);
  assert.throws(() => moves.place("Contoso"), /in no workspace Contoso: it is in Kevin's \(w-home\), Microsoft \(w-work\)/);
  assert.equal(moves.place("microsoft").id, WORK, "named by its name too");
  // A Slack chat is its connect's workspace's.
  await rig.accept(say("hello"));
  await rig.quiet();
  const slack = (rig.store.db.prepare("SELECT key FROM sessions WHERE connect = 'cl' LIMIT 1").get() as { key: string }).key;
  assert.match(moves.check(slack, HOME, WORK) ?? "", /came through connect cl: its workspace is that connect's.*chat_create/);
  // One handed to another station.
  const [gone] = await chat(rig, HOME);
  rig.store.db.prepare("UPDATE sessions SET ws = ? WHERE key = ?").run(`handed:${HOME}`, gone);
  assert.match(moves.check(gone, HOME, WORK) ?? "", /not this station's own now.*from the station it is on/);
  // One held (moving to another station, or stopped).
  const [stopped] = await chat(rig, HOME);
  await rig.hub.holdChat(stopped, "moving to B");
  assert.match(moves.check(stopped, HOME, WORK) ?? "", /being moved to another station.*station_move status/);
  rig.hub.releaseChat(stopped);
  // One on an account the other workspace may not use.
  rig.edit((raw) => (raw.profiles[0].withheld = [WORK]));
  assert.match(moves.check(key, HOME, WORK) ?? "", /runs on account .*which workspace Microsoft may not use: switch .*chat_configure/);
  await assert.rejects(moves.move(key, HOME, WORK, "kevin@x"), /may not use/);
  assert.ok(sessionSeen(rig.store, home, key), "a refused move leaves it where it was");
  await rig.close();
});

test("station_move with workspace asks on a card in a chat of the workspace it leaves, confirmed there by an owner or admin who is one of the other too; confirmed, the chat moves and the asking chat is told; no back", async () => {
  const roles: Record<string, Record<string, string>> = { [WORK]: { "sub-kevin": "admin", "sub-member": "member" } };
  const { rig, moves } = station({ roles });
  const [key] = await chat(rig, HOME);
  const [asking] = await chat(rig, HOME, "the asking chat");
  const cards: { session: string; text: string; card: any }[] = [];
  const notified: [string, string][] = [];
  const asks = new MoveAsks({
    data: mkdtempSync(join(tmpdir(), "move-ws-")), scheduler: {} as never, here: () => "st", wsOf: (s) => rig.hub.wsOf(s), roster: () => [],
    cards: { post: async (session, text, card) => (cards.push({ session, text, card }), { thread: 7, ts: "1.1" }) },
    notify: (session, text) => void notified.push([session, text]),
    workspaces: moves,
  });
  // Refused before any card: no such workspace, a module other than chats, with to.
  await assert.rejects(asks.toolIn(HOME, asking, { action: "move", module: "chats", item: key, workspace: "Contoso" }), /in no workspace Contoso/);
  await assert.rejects(asks.toolIn(HOME, asking, { action: "move", module: "jobs", item: key, workspace: WORK }), /only a chat/);
  await assert.rejects(asks.toolIn(HOME, null, { action: "move", module: "chats", item: key, workspace: WORK }), /confirmed on a card/);
  assert.equal(cards.length, 0);
  const said = await asks.toolIn(HOME, asking, { action: "move", module: "chats", item: key, workspace: "Microsoft" });
  assert.equal(said.card, "posted");
  assert.equal(cards.length, 1);
  const { card } = cards[0]!;
  const at = { thread: 7, n: 1, ts: "1.1" };
  const confirm = tr(stationLang(), "station.move.ws.card.confirm");
  // Only an owner or admin of both: a member of the first, an admin of it unknown in the other, and one who is a member there.
  assert.equal(asks.may({ role: "member", workspace: HOME, email: "m@x", sub: "sub-kevin" }, card, at), tr(stationLang(), "station.move.ws.ownersOnly"));
  assert.equal(asks.may({ role: "owner", workspace: HOME, email: "o@x", sub: "sub-other" }, card, at), tr(stationLang(), "station.move.ws.adminThere", { ws: "Microsoft" }));
  assert.equal(asks.may({ role: "owner", workspace: HOME, email: "m@x", sub: "sub-member" }, card, at), tr(stationLang(), "station.move.ws.adminThere", { ws: "Microsoft" }));
  assert.equal(asks.may({ role: "owner", workspace: HOME, email: "kevin@x", sub: "sub-kevin" }, card, at), null);
  assert.equal(rig.store.getSession(key)?.ws ?? HOME, HOME, "nothing moved before the choice");
  asks.chosen({ email: "kevin@x" } as never, card, confirm, at);
  await asks.settle();
  assert.equal(rig.store.getSession(key)?.ws, WORK);
  assert.equal(notified.length, 1);
  assert.equal(notified[0]![0], asking);
  assert.match(notified[0]![1], /kevin@x confirmed moving chat .* from workspace Kevin's to Microsoft: moved/);
  // A card pressed from the workspace it goes to is not the one it leaves: refused.
  assert.equal(asks.may({ role: "owner", workspace: WORK, email: "kevin@x", sub: "sub-kevin" }, card, at), tr(stationLang(), "station.move.askGone"));
  // No back: a chat leaves a workspace only from a chat in it. From a chat of the first, refused, saying how.
  await assert.rejects(asks.toolIn(HOME, asking, { action: "back", module: "chats", item: key, workspace: WORK }), /back does not take workspace.*run move .*from a chat in the workspace it is in now/);
  await assert.rejects(asks.toolIn(HOME, asking, { action: "move", module: "chats", item: key, workspace: WORK }), /is in workspace Microsoft, not Kevin's: ask from a chat in its workspace/);
  // From a chat of the second: a card there, confirmed by a credential of the second and the role last seen in the first.
  const [there] = await chat(rig, WORK, "a chat of the second");
  const again = await asks.toolIn(WORK, there, { action: "move", module: "chats", item: key, workspace: HOME });
  assert.equal(again.card, "posted");
  const second = cards[1]!.card;
  assert.equal(cards[1]!.session, there);
  assert.equal(asks.may({ role: "owner", workspace: HOME, email: "kevin@x", sub: "sub-kevin" }, second, at), tr(stationLang(), "station.move.askGone"), "not from the workspace it goes to");
  assert.equal(asks.may({ role: "admin", workspace: WORK, email: "kevin@x", sub: "sub-kevin" }, second, at), tr(stationLang(), "station.move.ws.adminThere", { ws: "Kevin's" }), "its role in the first unknown here");
  roles[HOME] = { "sub-kevin": "owner" };
  assert.equal(asks.may({ role: "admin", workspace: WORK, email: "kevin@x", sub: "sub-kevin" }, second, at), null);
  // Declined: nothing moves.
  asks.chosen({ email: "kevin@x" } as never, second, tr(stationLang(), "station.move.card.decline"), at);
  await asks.settle();
  assert.equal(rig.store.getSession(key)?.ws, WORK);
  assert.match(notified[1]![1], /nothing was moved/);
  await rig.close();
});

test("a move stops the chat's jobs before the switch and ends what it held of the workspace it left once it is the other's", async () => {
  const jobs: { id: string; session: string; name: string }[] = [];
  const s = station({ jobs });
  const [mine] = await chat(s.rig, HOME);
  const [other] = await chat(s.rig, HOME);
  jobs.push({ id: "j1", session: mine, name: "dev" }, { id: "j2", session: mine, name: "watch" }, { id: "j3", session: other, name: "theirs" });
  const out = await s.moves.move(mine, HOME, WORK, "kevin@x");
  assert.deepEqual(s.stopped, ["j1", "j2"], "its own jobs, not another chat's");
  assert.deepEqual(out.jobsStopped, ["dev", "watch"]);
  assert.deepEqual(s.left, [{ key: mine, from: HOME, wsThen: WORK }], "what it held of the first ended once it is the second's");
  const note = s.rig.store.untoldMovedNote(mine) ?? "";
  assert.match(note, /jobs \(dev, watch\) were stopped as it left Kevin's: start again/);
  assert.match(note, /browser was closed with its sign-ins/);
  // A refused move stops nothing and ends nothing.
  jobs.push({ id: "j4", session: mine, name: "again" });
  await s.rig.hub.holdChat(mine, "moving to B");
  await assert.rejects(s.moves.move(mine, WORK, HOME, "kevin@x"), /being moved to another station/);
  s.rig.hub.releaseChat(mine);
  assert.deepEqual(s.stopped, ["j1", "j2"]);
  assert.equal(s.left.length, 1);
  await s.rig.close();
});

test("a chat moved to another workspace can use no grant given in the one it left, of any scope; its waiting requests there expire", async () => {
  const { rig, moves } = station();
  const [key] = await chat(rig, HOME);
  const db = rig.store.db;
  const secrets = new Secrets({ db, vaults: new VaultStore(db), plain: new PlainStore(db), home: () => HOME, hub: rig.hub, data: rig.dir, lock: () => null, now: () => 1_000_000 });
  const held = (id: string, scope: "hour" | "chat") => ({
    request: { id, ws: HOME, vault: VAULT, item: "i_1", session: key, chat: "CHAT/1.0", mode: "env", reason: "test", box: "", at: 1000, status: "granted" },
    grant: { v: 1, ws: HOME, request: id, vault: VAULT, item: "i_1", mode: "env", hosts: [], scope, exp: 1000 + 3600, secret: "", at: 1000 },
    secret: { kind: "token", name: "GitHub", fields: { value: "t0ken" } },
    uses: 0,
  }) as never;
  try {
    secrets.keeper.restore(held("r_hour", "hour"));
    secrets.keeper.restore(held("r_chat", "chat"));
    assert.equal(secrets.held(key).length, 2, "usable in the workspace they were given in");
    const pending = { id: "r_wait", ws: HOME, vault: VAULT, item: "i_1", session: key, chat: "CHAT/1.0", mode: "env", reason: "test", box: "", at: 1000, status: "pending" };
    db.prepare("INSERT INTO vault_requests(ws,id,session,status,body,thread,card_ts) VALUES(?,?,?,?,?,NULL,NULL)").run(HOME, pending.id, key, "pending", JSON.stringify(pending));
    await moves.move(key, HOME, WORK, "kevin@x");
    // Even before what it held there is ended (parts.ts leftWorkspace), a grant asked in the first is no longer its.
    assert.match(secrets.keeper.usable(key, "r_hour") as string, /another workspace, which it left: ask again/);
    secrets.leftWorkspace(key, HOME);
    assert.deepEqual(secrets.held(key), [], "none of either scope");
    assert.match(secrets.keeper.usable(key, "r_chat") as string, /no such grant/);
    assert.equal((db.prepare("SELECT status FROM vault_requests WHERE ws = ? AND id = ?").get(HOME, "r_wait") as { status: string }).status, "expired");
  } finally {
    await secrets.close();
    await rig.close();
  }
});

test("what a chat held of the workspace it left is ended by every part that holds some (the browser, the vault, tasks elsewhere), one failing not keeping the others from it", () => {
  const parts = new StationParts();
  const heard: string[] = [];
  parts.workspaceLeft((session, from) => void heard.push(`browser ${session} ${from}`));
  parts.workspaceLeft(() => {
    throw new Error("broken part");
  });
  parts.workspaceLeft((session, from) => void heard.push(`vault ${session} ${from}`));
  parts.leftWorkspace("chat:c-1", HOME);
  assert.deepEqual(heard, [`browser chat:c-1 ${HOME}`, `vault chat:c-1 ${HOME}`]);
});
