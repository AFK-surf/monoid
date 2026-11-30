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
import { stationLang, tr } from "../src/ops/i18n.ts";
import { Rig, say, settle } from "./hub-fakes.ts";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const HOME = "w-home";
const WORK = "w-work";

function station(o: { projects?: Record<string, string[]>; roles?: Record<string, Record<string, string>> } = {}) {
  const rig = new Rig({ link: true, place: { workspace: HOME, station: "st" }, workspaces: [HOME, WORK] });
  const held: string[] = [];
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
  });
  return { rig, moves, held };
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

test("station_move with workspace asks on a card that only an owner or admin of both workspaces confirms; confirmed, the chat moves and the asking chat is told", async () => {
  const { rig, moves } = station({ roles: { [WORK]: { "sub-kevin": "admin", "sub-member": "member" } } });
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
  // Back, from a chat of the first workspace: a card again; declined, nothing moves.
  const again = await asks.toolIn(HOME, asking, { action: "back", module: "chats", item: key, workspace: WORK });
  assert.equal(again.card, "posted");
  const second = cards[1]!.card;
  asks.chosen({ email: "kevin@x" } as never, second, tr(stationLang(), "station.move.card.decline"), at);
  await asks.settle();
  assert.equal(rig.store.getSession(key)?.ws, WORK);
  assert.match(notified[1]![1], /nothing was moved/);
  await rig.close();
});
