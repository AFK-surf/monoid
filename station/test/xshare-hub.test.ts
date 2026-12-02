// A chat shared with another workspace, as the agents there use it: two stations of different
// workspaces, their hubs and chat shares wired as agents.ts wires them, the transport between them a direct call.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Refused } from "../src/jobs/remote.ts";
import { newSession } from "../src/sessions/lifecycle.ts";
import { fromPeer, sender } from "../src/sessions/messages.ts";
import { chatsTouched, type DeliverySender, forPeer, type PeerSender, READ, sendDelivery, validateWirePeerRequest } from "../src/sessions/others.ts";
import { FILE, fileForPeer, PUT, putForPeer } from "../src/sessions/peer-files.ts";
import { withBytes } from "../src/mesh/bus.ts";
import { fileBytes } from "../src/mesh/files.ts";
import { ChatShares } from "../src/xshare/index.ts";
import { Cloud } from "../src/cloud/state.ts";
import { sessionKey } from "../src/sessions/hub.ts";
import type { Clock } from "effect";
import { XSHARE_IDLE_MS } from "../src/store/rows.ts";
import { Rig, say, settle, testClock } from "./hub-fakes.ts";

type Side = { rig: Rig; xshare: ChatShares };

function side(workspace: string, station: string, name: string, other: () => Side, clock?: Clock.Clock): Side {
  const rig = new Rig({ link: true, place: { workspace, station }, workspaces: [workspace], clock });
  const hub = rig.hub;
  const inbox = async (peer: string, request: any, targetWs?: string | null) => {
    switch (request?.method) {
      case READ:
        return forPeer(hub, peer, request);
      case FILE:
        return fileForPeer(hub, request);
      case PUT:
        return putForPeer(hub, peer, request, null, targetWs ?? null);
      default:
        return fromPeer(hub, peer, request, null, targetWs ?? null);
    }
  };
  const cloud: any = Object.assign(Object.create(Cloud.prototype), {
    peersCurrent: true,
    lock: null,
    state: { station, workspace, workspace_name: name, peers: [{ id: station, name }], revocations: [] },
    listen: () => () => {},
  });
  const me: Side = { rig, xshare: null as any };
  // The transport: only the other station, of another workspace, and only when this one reaches it (peer.ts).
  const ask = async (to: string, request: any) => {
    const there = other();
    if (to !== there.rig.place.station || !me.xshare.reaches(to, request?.workspace)) throw new Error("that station is of another workspace that shares no chat with this one");
    try {
      return await there.xshare.outside(station, request, request?.workspace);
    } catch (e) {
      throw new Refused((e as Error).message);
    }
  };
  me.xshare = new ChatShares({
    data: mkdtempSync(join(tmpdir(), "xshare-hub-")),
    store: rig.store,
    cloud,
    ask,
    link: (chat) => hub.link(chat) ?? null,
    title: (chat) => sender(hub, chat)[0],
    touches: (request) => chatsTouched(hub, request),
    inbox,
    clock,
  });
  hub.onPeer((to, request) => me.xshare.send(to, request, (r) => ask(to, r)));
  hub.onOutsideChats(() => me.xshare.borrowed());
  return me;
}

test("an agent of another workspace finds, reads and (when allowed) writes to a chat shared with it, and is answered", async () => {
  let near: Side;
  const far: Side = side("W1", "far", "Team", () => near);
  near = side("W2", "near", "Home", () => far);
  const a = say("<@UBOT> the release plan");
  await far.rig.accept(a);
  const b = say("<@UBOT> something private");
  await far.rig.accept(b);
  const n = say("<@UBOT> what is the plan over there?");
  await near.rig.accept(n);
  await settle();
  const keyA = sessionKey("cl", "C1", a.threadTs);
  const keyB = sessionKey("cl", "C1", b.threadTs);
  const keyN = sessionKey("cl", "C1", n.threadTs);
  const linkA = far.rig.hub.link(keyA)!;
  const linkB = far.rig.hub.link(keyB)!;

  // Nothing shared: a chat of the other workspace cannot be read.
  assert.match(await near.rig.refused(keyN, "chat_read", { chat: linkA }), /shares no chat/);

  // Shared read-only with W2, whose member said to take chats from "far".
  await far.xshare.share(keyA, [{ workspace: "W2", name: "Home", stations: [{ id: "near", name: "laptop" }] }], false, "a@example.com");
  await near.xshare.trust("W1", "Team", "far", "studio");
  await Promise.all([far.xshare.reconcile(), near.xshare.reconcile()]);
  await Promise.all([far.xshare.reconcile(), near.xshare.reconcile()]);
  const list = await near.rig.call(keyN, "chat_list", {});
  assert.ok(list.includes(`${linkA} (shared from workspace "Team", read only)`), list);
  const read = await near.rig.call(keyN, "chat_read", { chat: linkA });
  assert.ok(read.includes("the release plan"), read);
  await near.rig.call(keyN, "session_history", { chat: linkA });
  // Another chat of that station is not shared.
  assert.match(await near.rig.refused(keyN, "chat_read", { chat: linkB }), /not shared with your workspace/);
  assert.match(await near.rig.refused(keyN, "session_send", { to: linkA, text: "hello" }), /read only/);
  assert.match(await near.rig.refused(keyN, "chat_create", { for: "me", key: "x", station: "far", text: "x" }), /./);

  // Writable: the message is posted there, and its agent can answer the session that wrote.
  await far.xshare.share(keyA, [{ workspace: "W2", name: "Home", stations: [{ id: "near", name: "laptop" }] }], true, "a@example.com");
  await Promise.all([far.xshare.reconcile(), near.xshare.reconcile()]);
  assert.ok((await near.rig.call(keyN, "chat_list", {})).includes("you may send to it"));
  await near.rig.call(keyN, "session_send", { to: linkA, text: "send me the plan" });
  const thread = far.rig.thread("C1", a.threadTs);
  const got = far.rig.letters(thread.id).at(-1)!;
  assert.ok(got.author === `near/${keyN}` && got.text.endsWith("send me the plan"), got.text);
  // Its agent is told who wrote by that chat's name, as the letter was marked: no session of this station's is the writer.
  await far.rig.quiet();
  const told = far.rig.claude.sessions.flatMap((s) => [...s.prompts, ...s.steers]).find((p) => p.includes("send me the plan"))!;
  assert.ok(got.letter?.title && told.includes(`from="${got.letter.title}" bot`), told);
  await far.rig.call(keyA, "session_send", { to: near.rig.hub.link(keyN)!, text: "here it is" });
  const answered = near.rig.letters(near.rig.thread("C1", n.threadTs).id).at(-1)!;
  assert.ok(answered.author === `far/${keyA}` && answered.text.endsWith("here it is"), answered.text);
  // It cannot write to another session there.
  const other = say("<@UBOT> unrelated");
  await near.rig.accept(other);
  await settle();
  assert.match(await far.rig.refused(keyA, "session_send", { to: near.rig.hub.link(sessionKey("cl", "C1", other.threadTs))!, text: "hi" }), /shares no chat/);

  // No longer shared: gone from the list, and refused.
  await far.xshare.share(keyA, [], false, "a@example.com");
  await Promise.all([far.xshare.reconcile(), near.xshare.reconcile()]);
  assert.ok(!(await near.rig.call(keyN, "chat_list", {})).includes("Shared with this workspace"));
  assert.match(await near.rig.refused(keyN, "chat_read", { chat: linkA }), /not shared|shares no chat/);
  await Promise.all([far.xshare.close(), near.xshare.close()]);
  await far.rig.close();
  await near.rig.close();
});

test("a share lapses once its agents have not read or written for six hours, until a person shares it again", async () => {
  const time = testClock();
  const HOUR = 60 * 60_000;
  let near: Side;
  const far: Side = side("W1", "far", "Team", () => near, time.clock);
  near = side("W2", "near", "Home", () => far, time.clock);
  far.xshare.start();
  near.xshare.start();
  const a = say("<@UBOT> the release plan");
  await far.rig.accept(a);
  const n = say("<@UBOT> what is the plan over there?");
  await near.rig.accept(n);
  await settle();
  const keyA = sessionKey("cl", "C1", a.threadTs);
  const keyN = sessionKey("cl", "C1", n.threadTs);
  const linkA = far.rig.hub.link(keyA)!;
  const linkN = near.rig.hub.link(keyN)!;
  const both = async () => {
    await settle();
    await Promise.all([far.xshare.reconcile(), near.xshare.reconcile()]);
    await Promise.all([far.xshare.reconcile(), near.xshare.reconcile()]);
  };
  const to = [{ workspace: "W2", name: "Home", stations: [{ id: "near", name: "laptop" }] }];
  await far.xshare.share(keyA, to, true, "a@example.com");
  await near.xshare.trust("W1", "Team", "far", "studio");
  await both();

  // Each use goes on from then: read at 5 hours, written to at 10 (answered at 14), read at 15, each inside six hours of
  // the one before.
  await time.adjust(5 * HOUR);
  assert.ok((await near.rig.call(keyN, "chat_read", { chat: linkA })).includes("the release plan"));
  await time.adjust(5 * HOUR);
  await near.rig.call(keyN, "session_send", { to: linkA, text: "send me the plan" });
  await time.adjust(4 * HOUR);
  await far.rig.call(keyA, "session_send", { to: linkN, text: "here it is" });
  await time.adjust(HOUR);
  await near.rig.call(keyN, "session_history", { chat: linkA });
  assert.ok((await near.rig.call(keyN, "chat_list", {})).includes(`${linkA} (shared from`));

  // Six hours without: the chat is no longer shared with W2 (its row says so, its list no longer has it), its agents
  // are told why, and its agent no longer answers the session that wrote.
  await time.adjust(XSHARE_IDLE_MS);
  await both();
  assert.equal(far.rig.store.chatShare(keyA), null);
  assert.ok(!(await near.rig.call(keyN, "chat_list", {})).includes(`${linkA} (shared from`));
  assert.match(await near.rig.refused(keyN, "chat_read", { chat: linkA }), /lapsed, unused for 6 hours/);
  assert.match(await near.rig.refused(keyN, "session_send", { to: linkA, text: "still there?" }), /lapsed/);
  assert.match(await far.rig.refused(keyA, "session_send", { to: linkN, text: "one more thing" }), /./);

  // Shared again by a person: on for another six hours.
  await far.xshare.share(keyA, to, true, "a@example.com");
  await both();
  assert.ok((await near.rig.call(keyN, "chat_read", { chat: linkA })).includes("the release plan"));
  assert.ok((await near.rig.call(keyN, "chat_list", {})).includes(`${linkA} (shared from`));
  await Promise.all([far.xshare.close(), near.xshare.close()]);
  await far.rig.close();
  await near.rig.close();
});

function listDirSafe(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir) : [];
}

test("real receiving host enforces target workspace on session.message and session.put (outside and same-workspace shortcut)", async () => {
  const scenarios = [
    { name: "outside trust order [W1, W3]", hostInW2: false, order: ["W1", "W3"] as const },
    { name: "outside trust order [W3, W1]", hostInW2: false, order: ["W3", "W1"] as const },
    { name: "same-workspace-peer shortcut (host also in W2)", hostInW2: true, order: ["W1", "W3"] as const },
  ];

  for (const sc of scenarios) {
    const farWorkspaces = sc.hostInW2 ? ["W1", "W3", "W2"] : ["W1", "W3"];
    const farRig = new Rig({ link: true, place: { workspace: "W1", station: "far" }, workspaces: farWorkspaces });
    const nearRig = new Rig({ link: true, place: { workspace: "W2", station: "near" }, workspaces: ["W2"] });
    const w2Peers = sc.hostInW2
      ? [{ id: "near", name: "laptop" }, { id: "far", name: "studio" }]
      : [{ id: "near", name: "laptop" }];

    const makeCloud = (station: string, homeWs: string, homeName: string, homePeers: { id: string; name: string }[], joined: { workspace: string; workspace_name: string; peers: { id: string; name: string }[] }[]) =>
      Object.assign(Object.create(Cloud.prototype), {
        peersCurrent: true,
        lock: null,
        state: {
          station,
          workspace: homeWs,
          workspace_name: homeName,
          peers: homePeers,
          revocations: [],
          joined: joined.map((j) => ({ ...j, revocations: [] })),
        },
        listen: () => () => {},
      });

    const farCloud: any = makeCloud(
      "far",
      "W1",
      "One",
      [{ id: "far", name: "studio" }],
      [
        { workspace: "W3", workspace_name: "Three", peers: [{ id: "far", name: "studio" }] },
        ...(sc.hostInW2 ? [{ workspace: "W2", workspace_name: "Home", peers: w2Peers }] : []),
      ],
    );
    const nearCloud: any = makeCloud("near", "W2", "Home", w2Peers, []);

    const makeLocal = (rig: Rig) => async (peer: string, request: any, ws: string | null = null, targetWs: string | null = null) => {
      switch (request?.method) {
        case READ:
          return forPeer(rig.hub, peer, request, ws);
        case FILE:
          return fileForPeer(rig.hub, request, ws);
        case PUT:
          return putForPeer(rig.hub, peer, request, ws, targetWs);
        default:
          return fromPeer(rig.hub, peer, request, ws, targetWs);
      }
    };
    const farLocal = makeLocal(farRig);
    const nearLocal = makeLocal(nearRig);

    let farXshare!: ChatShares;
    let nearXshare!: ChatShares;

    // Mirror real mesh/peer.ts + agents.ts:586-587 routing between near and far.
    const dispatch = (fromId: string, fromCloud: any, fromXshare: () => ChatShares, toId: string, toCloud: any, toXshare: () => ChatShares, toLocal: ReturnType<typeof makeLocal>) =>
      async (target: string, request: any) => {
        if (target !== toId) throw new Error(`unexpected station ${target}`);
        const ws: string = typeof request?.workspace === "string" ? request.workspace : fromCloud.home();
        const own = fromCloud.membership(ws);
        const sameWsPeer = own !== null && own.peers.some((p: any) => p.id === toId);
        if (!sameWsPeer) {
          if (!fromXshare().reaches(toId, ws)) throw new Error("that station is of another workspace that shares no chat with this one");
          if (toCloud.membership(ws) === null) throw new Error("station is outside this workspace");
          try {
            return await toXshare().outside(fromId, request, ws);
          } catch (e) {
            throw new Refused((e as Error).message);
          }
        }
        try {
          if (String(request?.method ?? "").startsWith("xshare.")) return await toXshare().inside(fromId, request, ws);
          if (typeof request?.as === "string" && request.as !== ws) return await toXshare().outside(fromId, request, ws);
          return await toLocal(fromId, request, ws);
        } catch (e) {
          throw new Refused((e as Error).message);
        }
      };

    const farAsk = dispatch("far", farCloud, () => farXshare, "near", nearCloud, () => nearXshare, nearLocal);
    const nearAsk = dispatch("near", nearCloud, () => nearXshare, "far", farCloud, () => farXshare, farLocal);

    farXshare = new ChatShares({
      data: farRig.dir,
      store: farRig.store,
      cloud: farCloud,
      ask: farAsk,
      link: (chat) => farRig.hub.link(chat) ?? null,
      title: (chat) => sender(farRig.hub, chat)[0],
      touches: (request) => chatsTouched(farRig.hub, request),
      inbox: (peer, request, targetWs) => farLocal(peer, request, null, targetWs ?? null),
      chatWs: (chat) => {
        const ws = farRig.store.sessionWs(chat);
        return ws === undefined ? null : (ws ?? farRig.hub.wsOf(null));
      },
    });
    nearXshare = new ChatShares({
      data: nearRig.dir,
      store: nearRig.store,
      cloud: nearCloud,
      ask: nearAsk,
      link: (chat) => nearRig.hub.link(chat) ?? null,
      title: (chat) => sender(nearRig.hub, chat)[0],
      touches: (request) => chatsTouched(nearRig.hub, request),
      inbox: (peer, request, targetWs) => nearLocal(peer, request, null, targetWs ?? null),
      chatWs: (chat) => {
        const ws = nearRig.store.sessionWs(chat);
        return ws === undefined ? null : (ws ?? nearRig.hub.wsOf(null));
      },
    });

    farRig.hub.onPeer((to, request) => farXshare.send(to, request, (r) => farAsk(to, r)));
    nearRig.hub.onPeer((to, request) => nearXshare.send(to, request, (r) => nearAsk(to, r)));
    farRig.hub.onOutsideChats((ws) => farXshare.borrowed(ws));
    nearRig.hub.onOutsideChats((ws) => nearXshare.borrowed(ws));

    // Create real W3 chat on far (shared writable with W2) and real W2 sender chat on near.
    const [chatKey] = await newSession(farRig.hub, { runtime: "claude", createdBy: "a@x", ws: "W3", title: "W3 Chat" });
    const [senderKey] = await newSession(nearRig.hub, { runtime: "claude", createdBy: "b@x", ws: "W2", title: "W2 Sender" });
    await farXshare.share(chatKey, [{ workspace: "W2", name: "Home", stations: w2Peers }], true, "a@x");
    for (const ws of sc.order) await nearXshare.trust(ws, ws, "far", "studio", "W2");
    await Promise.all([farXshare.reconcile(), nearXshare.reconcile()]);
    await Promise.all([farXshare.reconcile(), nearXshare.reconcile()]);

    const senderRow = nearRig.store.getSession(senderKey)!;
    const chatRow = farRig.store.getSession(chatKey)!;
    const chatThread = farRig.store.homeChat(chatKey)!;
    const uploadsDir = join(chatRow.workspace, "uploads");
    const stagedDir = join(farRig.dir, "remote", "staged");

    writeFileSync(join(senderRow.workspace, "for-w3.txt"), "payload-for-w3");
    writeFileSync(join(senderRow.workspace, "for-w1.txt"), "payload-for-w1");
    writeFileSync(join(senderRow.workspace, "stale-w3.txt"), "must-not-deliver");

    const linkW3 = `https://app.still.fail/o/W3/far/${encodeURIComponent(chatKey)}`;
    const linkW1 = `https://app.still.fail/o/W1/far/${encodeURIComponent(chatKey)}`;
    const linkW2 = `https://app.still.fail/o/W2/far/${encodeURIComponent(chatKey)}`;
    const linkW9 = `https://app.still.fail/o/W9/far/${encodeURIComponent(chatKey)}`;

    // 1. Matching W3-addressed message + attachment delivers to the actual W3 conversation and file destination.
    await nearRig.call(senderKey, "session_send", { to: linkW3, text: "hello w3", files: ["for-w3.txt"] });
    const lettersAfterW3 = farRig.letters(chatThread.id);
    assert.equal(lettersAfterW3.length, 1, `${sc.name}: W3 letter must arrive`);
    assert.ok(lettersAfterW3[0]!.text.endsWith("hello w3"), lettersAfterW3[0]!.text);
    const uploadsAfterW3 = listDirSafe(uploadsDir);
    assert.equal(uploadsAfterW3.length, 1, `${sc.name}: W3 attachment must land in uploads`);
    assert.equal(readFileSync(join(uploadsDir, uploadsAfterW3[0]!), "utf8"), "payload-for-w3");
    assert.deepEqual(listDirSafe(stagedDir), [], `${sc.name}: staged dir must be drained after claim`);

    // 2. Chat moves from W3 to W1 keeping its session key, and W1 shares it writable with W2.
    //    Sending a W3-addressed message OR attachment MUST be rejected, with NOTHING reaching W1's conversation or file store!
    farRig.store.setSessionsWs("W3", "W1");
    assert.equal(farRig.hub.wsOf(chatKey), "W1");
    assert.equal(farRig.store.sessionWs(chatKey), "W1");
    assert.equal(farRig.store.chatShare(chatKey)?.write, true);

    await assert.rejects(
      nearRig.call(senderKey, "session_send", { to: linkW3, text: "stale w3 with file", files: ["stale-w3.txt"] }),
      /not shared|not in the workspace|no session/,
      `${sc.name}: W3-addressed attachment+message after move to W1 must be rejected`,
    );
    assert.equal(farRig.letters(chatThread.id).length, 1, `${sc.name}: no letter may reach moved W1 conversation`);
    assert.deepEqual(listDirSafe(uploadsDir), uploadsAfterW3, `${sc.name}: no file may reach moved W1 uploads`);
    assert.deepEqual(listDirSafe(stagedDir), [], `${sc.name}: rejected session.put must not stage any file`);

    await assert.rejects(
      nearRig.call(senderKey, "session_send", { to: linkW3, text: "stale w3 text only" }),
      /not shared|not in the workspace|no session/,
      `${sc.name}: W3-addressed text-only message after move to W1 must be rejected`,
    );
    assert.equal(farRig.letters(chatThread.id).length, 1, `${sc.name}: no text-only letter may reach moved W1 conversation`);

    // 3. Untrusted W9 link is also rejected without delivering or staging anything.
    await assert.rejects(
      nearRig.call(senderKey, "session_send", { to: linkW9, text: "evil w9", files: ["stale-w3.txt"] }),
      /./,
      `${sc.name}: untrusted W9 link must be rejected`,
    );
    assert.equal(farRig.letters(chatThread.id).length, 1);
    assert.deepEqual(listDirSafe(stagedDir), []);

    // 4. Addressing the actual new workspace W1 delivers to W1 conversation and uploads.
    await nearRig.call(senderKey, "session_send", { to: linkW1, text: "hello w1", files: ["for-w1.txt"] });
    const lettersAfterW1 = farRig.letters(chatThread.id);
    assert.equal(lettersAfterW1.length, 2, `${sc.name}: matching W1 letter must arrive`);
    assert.ok(lettersAfterW1[1]!.text.endsWith("hello w1"));
    const uploadsAfterW1 = listDirSafe(uploadsDir);
    assert.equal(uploadsAfterW1.length, 2, `${sc.name}: matching W1 attachment must land in uploads`);
    assert.ok(uploadsAfterW1.some((f) => readFileSync(join(uploadsDir, f), "utf8") === "payload-for-w1"));

    // 5. On the same-workspace-peer shortcut, if the chat moves into W2 itself, an old W3 link is STILL rejected,
    //    while the W2 link succeeds.
    if (sc.hostInW2) {
      farRig.store.setSessionsWs("W1", "W2");
      await assert.rejects(
        nearRig.call(senderKey, "session_send", { to: linkW3, text: "stale w3 into w2", files: ["stale-w3.txt"] }),
        /no session/,
        `${sc.name}: W3 link must not deliver into W2 chat via same-workspace shortcut`,
      );
      assert.equal(farRig.letters(chatThread.id).length, 2);
      assert.deepEqual(listDirSafe(stagedDir), []);

      await nearRig.call(senderKey, "session_send", { to: linkW2, text: "hello w2" });
      assert.equal(farRig.letters(chatThread.id).length, 3);
      assert.ok(farRig.letters(chatThread.id)[2]!.text.endsWith("hello w2"));
    }

    await Promise.all([farXshare.close(), nearXshare.close()]);
    await Promise.all([farRig.close(), nearRig.close()]);
  }
});

test("handover preserves link target workspace for both session.put and session.message (rejecting stale W3 after move to W1, delivering when still in W3)", async () => {
  const scenarios = [
    { name: "handover outside trust order [W1, W3]", stationBInW2: false, order: ["W1", "W3"] as const },
    { name: "handover outside trust order [W3, W1]", stationBInW2: false, order: ["W3", "W1"] as const },
    { name: "handover same-workspace-peer shortcut (station B also in W2)", stationBInW2: true, order: ["W1", "W3"] as const },
  ];

  for (const sc of scenarios) {
    // Station A (in W2 + W3) handed a W3 chat over to Station B (in W1 + W3, and W2 in the shortcut scenario).
    const aRig = new Rig({ link: true, place: { workspace: "W2", station: "stationA" }, workspaces: ["W2", "W3"] });
    const bWorkspaces = sc.stationBInW2 ? ["W1", "W3", "W2"] : ["W1", "W3"];
    const bRig = new Rig({ link: true, place: { workspace: "W1", station: "stationB" }, workspaces: bWorkspaces });
    const w2Peers = sc.stationBInW2
      ? [{ id: "stationA", name: "alpha" }, { id: "stationB", name: "beta" }]
      : [{ id: "stationA", name: "alpha" }];
    const w3Peers = [{ id: "stationA", name: "alpha" }, { id: "stationB", name: "beta" }];

    const makeCloud = (station: string, homeWs: string, homeName: string, homePeers: { id: string; name: string }[], joined: { workspace: string; workspace_name: string; peers: { id: string; name: string }[] }[]) =>
      Object.assign(Object.create(Cloud.prototype), {
        peersCurrent: true,
        lock: null,
        state: {
          station,
          workspace: homeWs,
          workspace_name: homeName,
          peers: homePeers,
          revocations: [],
          joined: joined.map((j) => ({ ...j, revocations: [] })),
        },
        listen: () => () => {},
      });

    const aCloud: any = makeCloud(
      "stationA",
      "W2",
      "Home",
      w2Peers,
      [{ workspace: "W3", workspace_name: "Three", peers: w3Peers }],
    );
    const bCloud: any = makeCloud(
      "stationB",
      "W1",
      "One",
      [{ id: "stationB", name: "beta" }],
      [
        { workspace: "W3", workspace_name: "Three", peers: w3Peers },
        ...(sc.stationBInW2 ? [{ workspace: "W2", workspace_name: "Home", peers: w2Peers }] : []),
      ],
    );

    const makeLocal = (rig: Rig) => async (peer: string, request: any, ws: string | null = null, targetWs: string | null = null) => {
      switch (request?.method) {
        case READ:
          return forPeer(rig.hub, peer, request, ws);
        case FILE:
          return fileForPeer(rig.hub, request, ws);
        case PUT:
          return putForPeer(rig.hub, peer, request, ws, targetWs);
        default:
          return fromPeer(rig.hub, peer, request, ws, targetWs);
      }
    };
    const aLocal = makeLocal(aRig);
    const bLocal = makeLocal(bRig);

    let aXshare!: ChatShares;
    let bXshare!: ChatShares;
    const observedToWs: { method: string; toWorkspace: unknown }[] = [];

    const dispatch = (fromId: string, fromCloud: any, fromXshare: () => ChatShares, toId: string, toCloud: any, toXshare: () => ChatShares, toLocal: ReturnType<typeof makeLocal>, record: boolean) =>
      async (target: string, request: any) => {
        if (target !== toId) throw new Error(`unexpected station ${target}`);
        if (record && (request?.method === "session.put" || request?.method === "session.message")) {
          observedToWs.push({ method: request.method, toWorkspace: request.toWorkspace });
        }
        const ws: string = typeof request?.workspace === "string" ? request.workspace : fromCloud.home();
        const own = fromCloud.membership(ws);
        const sameWsPeer = own !== null && own.peers.some((p: any) => p.id === toId);
        if (!sameWsPeer) {
          if (!fromXshare().reaches(toId, ws)) throw new Error("that station is of another workspace that shares no chat with this one");
          if (toCloud.membership(ws) === null) throw new Error("station is outside this workspace");
          try {
            return await toXshare().outside(fromId, request, ws);
          } catch (e) {
            throw new Refused((e as Error).message);
          }
        }
        try {
          if (String(request?.method ?? "").startsWith("xshare.")) return await toXshare().inside(fromId, request, ws);
          if (typeof request?.as === "string" && request.as !== ws) return await toXshare().outside(fromId, request, ws);
          return await toLocal(fromId, request, ws);
        } catch (e) {
          throw new Refused((e as Error).message);
        }
      };

    const aAsk = dispatch("stationA", aCloud, () => aXshare, "stationB", bCloud, () => bXshare, bLocal, true);
    const bAsk = dispatch("stationB", bCloud, () => bXshare, "stationA", aCloud, () => aXshare, aLocal, false);

    aXshare = new ChatShares({
      data: aRig.dir,
      store: aRig.store,
      cloud: aCloud,
      ask: aAsk,
      link: (chat) => aRig.hub.link(chat) ?? null,
      title: (chat) => sender(aRig.hub, chat)[0],
      touches: (request) => chatsTouched(aRig.hub, request),
      inbox: (peer, request, targetWs) => aLocal(peer, request, null, targetWs ?? null),
      chatWs: (chat) => {
        const ws = aRig.store.sessionWs(chat);
        return ws === undefined ? null : (ws ?? aRig.hub.wsOf(null));
      },
    });
    bXshare = new ChatShares({
      data: bRig.dir,
      store: bRig.store,
      cloud: bCloud,
      ask: bAsk,
      link: (chat) => bRig.hub.link(chat) ?? null,
      title: (chat) => sender(bRig.hub, chat)[0],
      touches: (request) => chatsTouched(bRig.hub, request),
      inbox: (peer, request, targetWs) => bLocal(peer, request, null, targetWs ?? null),
      chatWs: (chat) => {
        const ws = bRig.store.sessionWs(chat);
        return ws === undefined ? null : (ws ?? bRig.hub.wsOf(null));
      },
    });

    aRig.hub.onPeer((to, request) => aXshare.send(to, request, (r) => aAsk(to, r)));
    bRig.hub.onPeer((to, request) => bXshare.send(to, request, (r) => bAsk(to, r)));
    aRig.hub.onOutsideChats((ws) => aXshare.borrowed(ws));
    bRig.hub.onOutsideChats((ws) => bXshare.borrowed(ws));

    // Create chat on stationB (initially in W3, shared writable with W2) and record its handover from stationA -> stationB.
    const [chatKey] = await newSession(bRig.hub, { runtime: "claude", createdBy: "a@x", ws: "W3", title: "Handed W3 Chat" });
    const [senderKey] = await newSession(aRig.hub, { runtime: "claude", createdBy: "b@x", ws: "W2", title: "W2 Sender On A" });
    aRig.store.insertSession({
      key: chatKey,
      connect: "stillfail",
      runtime: "claude",
      profile: "cc",
      workspace: join(aRig.dir, "handed-placeholder"),
      token: "tok-handed",
      ws: "W3",
      createdAt: 1,
      lastActiveAt: 1,
    });
    aRig.store.goneTo([chatKey], "stationB", {});
    aRig.store.shownThere([chatKey], "W2");
    assert.equal(aRig.store.handedTo(chatKey)?.station, "stationB");

    await bXshare.share(chatKey, [{ workspace: "W2", name: "Home", stations: w2Peers }], true, "a@x");
    for (const ws of sc.order) await aXshare.trust(ws, ws, "stationB", "beta", "W2");
    await Promise.all([aXshare.reconcile(), bXshare.reconcile()]);
    await Promise.all([aXshare.reconcile(), bXshare.reconcile()]);

    const senderRow = aRig.store.getSession(senderKey)!;
    const chatRow = bRig.store.getSession(chatKey)!;
    const chatThread = bRig.store.homeChat(chatKey)!;
    const uploadsDir = join(chatRow.workspace, "uploads");
    const stagedDir = join(bRig.dir, "remote", "staged");

    writeFileSync(join(senderRow.workspace, "ok-w3.txt"), "handed-w3-ok");
    writeFileSync(join(senderRow.workspace, "blocked-w3.txt"), "must-not-land-in-w1");

    // Old W3 link pointing at stationA (the station that handed the chat away to stationB).
    const oldW3LinkOnA = `https://app.still.fail/o/W3/stationA/${encodeURIComponent(chatKey)}`;
    const newW1LinkOnB = `https://app.still.fail/o/W1/stationB/${encodeURIComponent(chatKey)}`;

    // 1. Matching handover: chat is still in W3 on stationB -> old W3 link on stationA follows handover,
    //    preserves toWorkspace="W3" for BOTH session.put and session.message, and delivers cleanly.
    observedToWs.length = 0;
    await aRig.call(senderKey, "session_send", { to: oldW3LinkOnA, text: "handed w3 ok", files: ["ok-w3.txt"] });
    assert.deepEqual(
      observedToWs,
      [
        { method: "session.put", toWorkspace: "W3" },
        { method: "session.message", toWorkspace: "W3" },
      ],
      `${sc.name}: handover must preserve toWorkspace="W3" on both session.put and session.message`,
    );
    assert.equal(bRig.letters(chatThread.id).length, 1);
    assert.ok(bRig.letters(chatThread.id)[0]!.text.endsWith("handed w3 ok"));
    const uploadsAfterW3 = listDirSafe(uploadsDir);
    assert.equal(uploadsAfterW3.length, 1);
    assert.equal(readFileSync(join(uploadsDir, uploadsAfterW3[0]!), "utf8"), "handed-w3-ok");
    assert.deepEqual(listDirSafe(stagedDir), []);

    // 2. Chat on stationB now belongs to W1 (still shared writable with W2).
    //    W2 sender on stationA uses the old W3 link on stationA -> handover preserves toWorkspace="W3" and
    //    stationB rejects BOTH attachment and message; W1 conversation, uploads, and staged dir stay untouched!
    bRig.store.setSessionsWs("W3", "W1");
    assert.equal(bRig.store.sessionWs(chatKey), "W1");
    assert.equal(bRig.store.chatShare(chatKey)?.write, true);

    observedToWs.length = 0;
    await assert.rejects(
      aRig.call(senderKey, "session_send", { to: oldW3LinkOnA, text: "stale w3 with file", files: ["blocked-w3.txt"] }),
      /not shared|not in the workspace|no session/,
      `${sc.name}: old W3 link via handover must reject attachment+message once chat moved to W1`,
    );
    assert.deepEqual(
      observedToWs,
      [{ method: "session.put", toWorkspace: "W3" }],
      `${sc.name}: rejected handover upload must carry toWorkspace="W3" and stop before session.message`,
    );
    assert.equal(bRig.letters(chatThread.id).length, 1, `${sc.name}: W1 conversation must remain untouched`);
    assert.deepEqual(listDirSafe(uploadsDir), uploadsAfterW3, `${sc.name}: W1 uploads must remain untouched`);
    assert.deepEqual(listDirSafe(stagedDir), [], `${sc.name}: stationB staged dir must remain empty`);

    observedToWs.length = 0;
    await assert.rejects(
      aRig.call(senderKey, "session_send", { to: oldW3LinkOnA, text: "stale w3 text only" }),
      /not shared|not in the workspace|no session/,
      `${sc.name}: old W3 link via handover must reject text-only message once chat moved to W1`,
    );
    assert.deepEqual(
      observedToWs,
      [{ method: "session.message", toWorkspace: "W3" }],
      `${sc.name}: rejected handover message must carry toWorkspace="W3"`,
    );
    assert.equal(bRig.letters(chatThread.id).length, 1, `${sc.name}: W1 conversation must remain untouched after text-only attempt`);

    // 3. Addressing W1 explicitly on stationB succeeds.
    await aRig.call(senderKey, "session_send", { to: newW1LinkOnB, text: "hello w1 on B" });
    assert.equal(bRig.letters(chatThread.id).length, 2);
    assert.ok(bRig.letters(chatThread.id)[1]!.text.endsWith("hello w1 on B"));

    await Promise.all([aXshare.close(), bXshare.close()]);
    await Promise.all([aRig.close(), bRig.close()]);
  }
});

test("round-5 P1-1: missing or empty toWorkspace is refused on both outside and same-workspace shortcut paths for session.message and session.put", async () => {
  const scenarios = [
    { name: "outside ingress", hostInW2: false },
    { name: "same-workspace shortcut", hostInW2: true },
  ];

  for (const sc of scenarios) {
    const farWorkspaces = sc.hostInW2 ? ["W1", "W3", "W2"] : ["W1", "W3"];
    const farRig = new Rig({ link: true, place: { workspace: "W1", station: "far" }, workspaces: farWorkspaces });
    const w2Peers = sc.hostInW2
      ? [{ id: "near", name: "laptop" }, { id: "far", name: "studio" }]
      : [{ id: "near", name: "laptop" }];
    const farCloud: any = Object.assign(Object.create(Cloud.prototype), {
      peersCurrent: true,
      lock: null,
      state: {
        station: "far",
        workspace: "W1",
        workspace_name: "One",
        peers: [{ id: "far", name: "studio" }],
        revocations: [],
        joined: [
          { workspace: "W3", workspace_name: "Three", peers: [{ id: "far", name: "studio" }], revocations: [] },
          ...(sc.hostInW2 ? [{ workspace: "W2", workspace_name: "Home", peers: w2Peers, revocations: [] }] : []),
        ],
      },
      listen: () => () => {},
    });

    const farLocal = async (peer: string, rawRequest: unknown, ws: string | null = null, targetWs: string | null = null) => {
      const request = validateWirePeerRequest(rawRequest);
      if (request.method === PUT) return putForPeer(farRig.hub, peer, request, ws, targetWs);
      return fromPeer(farRig.hub, peer, request, ws, targetWs);
    };

    const farXshare = new ChatShares({
      data: farRig.dir,
      store: farRig.store,
      cloud: farCloud,
      ask: async () => ({ ok: true }),
      link: (chat) => farRig.hub.link(chat) ?? null,
      title: (chat) => sender(farRig.hub, chat)[0],
      touches: (request) => chatsTouched(farRig.hub, request),
      inbox: (peer, request, targetWs) => farLocal(peer, request, null, targetWs ?? null),
      chatWs: (chat) => {
        const ws = farRig.store.sessionWs(chat);
        return ws === undefined ? null : (ws ?? farRig.hub.wsOf(null));
      },
    });

    const [chatKey] = await newSession(farRig.hub, { runtime: "claude", createdBy: "a@x", ws: "W3", title: "W3 Chat" });
    await farXshare.share(chatKey, [{ workspace: "W2", name: "Home", stations: w2Peers }], true, "a@x");
    // Move chat from W3 -> W1 while keeping writable W2 share (simulating the older-sender misdelivery hazard).
    farRig.store.setSessionsWs("W3", "W1");

    const chatRow = farRig.store.getSession(chatKey)!;
    const chatThread = farRig.store.homeChat(chatKey)!;
    const uploadsDir = join(chatRow.workspace, "uploads");
    const stagedDir = join(farRig.dir, "remote", "staged");
    const sampleFile = join(farRig.dir, "sample.txt");
    writeFileSync(sampleFile, "must-not-stage");

    const sendRaw = async (req: Record<string, unknown>) => {
      if (!sc.hostInW2) return farXshare.outside("near", req, "W1");
      // Same-workspace shortcut over W2 (no `as`, as an older station in W2 sends to a W2+W1+W3 host).
      if (typeof req.as === "string" && req.as !== "" && req.as !== "W2") return farXshare.outside("near", req, "W2");
      return farLocal("near", req, "W2");
    };

    const badPayloads: Record<string, unknown>[] = [
      { method: "session.message", session: "s-old", to: chatKey, text: "missing toWorkspace", from: { title: "old", link: null } },
      { method: "session.message", session: "s-old", to: chatKey, toWorkspace: "", text: "empty toWorkspace", from: { title: "old", link: null } },
      { method: "session.put", session: "s-old", to: chatKey, id: "f-chunk-1", name: "a.txt", offset: 0, data: Buffer.from("x").toString("base64"), final: true },
      { method: "session.put", session: "s-old", to: chatKey, toWorkspace: "", id: "f-chunk-2", name: "a.txt", offset: 0, data: Buffer.from("x").toString("base64"), final: true },
      withBytes({ method: "session.put", session: "s-old", to: chatKey, id: "f-stream-1", name: "a.txt", size: 14 }, fileBytes(sampleFile, 0, 14)),
      withBytes({ method: "session.put", session: "s-old", to: chatKey, toWorkspace: "", id: "f-stream-2", name: "a.txt", size: 14 }, fileBytes(sampleFile, 0, 14)),
    ];

    for (const payload of badPayloads) {
      await assert.rejects(
        sendRaw(payload),
        /update this station/,
        `${sc.name}: ${String(payload.method)} without non-empty toWorkspace must refuse with update-this-station error`,
      );
    }
    assert.equal(farRig.letters(chatThread.id).length, 0, `${sc.name}: zero letters written`);
    assert.deepEqual(listDirSafe(uploadsDir), [], `${sc.name}: zero files in uploads`);
    assert.deepEqual(listDirSafe(stagedDir), [], `${sc.name}: zero files in remote/staged`);

    // Explicit non-empty matching toWorkspace="W1" succeeds on both paths.
    await sendRaw({ method: "session.put", session: "s-new", to: chatKey, toWorkspace: "W1", id: "f-ok", name: "ok.txt", offset: 0, data: Buffer.from("ok").toString("base64"), final: true });
    await sendRaw({ method: "session.message", session: "s-new", to: chatKey, toWorkspace: "W1", text: "explicit w1 ok", from: { title: "new", link: null }, files: [{ id: "f-ok", name: "ok.txt" }] });
    assert.equal(farRig.letters(chatThread.id).length, 1);
    assert.equal(listDirSafe(uploadsDir).length, 1);
    assert.deepEqual(listDirSafe(stagedDir), []);

    await farXshare.close();
    await farRig.close();
  }
});

test("round-5 P2-1: PeerSender/DeliverySender enforce compile-time delivery types and runtime wire validation", async () => {
  const seen: { station: string; request: unknown }[] = [];
  const senderFn: PeerSender = async (station, request) => {
    seen.push({ station, request });
    return { ok: true };
  };
  const deliverFn: DeliverySender = (station, request) => sendDelivery(senderFn, station, request);

  // Compile-time checks: widened `string` method and missing `toWorkspace` MUST fail typechecking.
  const compileOnly = (call: PeerSender, deliver: DeliverySender) => {
    const widened: string = "session.message";
    // @ts-expect-error widened string method must not bypass toWorkspace enforcement on PeerSender
    void call("st", { method: widened, session: "s1", to: "c1", text: "hi" });
    // @ts-expect-error session.message without toWorkspace must fail on PeerSender
    void call("st", { method: "session.message", session: "s1", to: "c1", text: "hi" });
    // @ts-expect-error session.put without toWorkspace must fail on PeerSender
    void call("st", { method: "session.put", session: "s1", to: "c1", id: "f1", name: "a.txt", offset: 0, data: "", final: true });
    // @ts-expect-error non-delivery method must fail on DeliverySender
    void deliver("st", { method: "session.read", session: "s1", tool: "chat_read", args: { chat: "c1" } });
    // @ts-expect-error session.message without toWorkspace must fail on DeliverySender
    void deliver("st", { method: "session.message", session: "s1", to: "c1", text: "hi", from: { title: "t", link: null } });
  };
  assert.equal(typeof compileOnly, "function");

  // Runtime guard on sendDelivery rejects empty toWorkspace.
  assert.throws(
    () => deliverFn("st", { method: "session.message", session: "s1", to: "c1", toWorkspace: "", text: "hi", from: { title: "t", link: null } }),
    /target workspace is required/,
  );
  await deliverFn("st", { method: "session.message", session: "s1", to: "c1", toWorkspace: "W1", text: "hi", from: { title: "t", link: null } });
  assert.equal(seen.length, 1);

  // Runtime wire validation rejects non-object and malformed workspace fields.
  assert.throws(() => validateWirePeerRequest(null), /invalid peer request/);
  assert.throws(() => validateWirePeerRequest([]), /invalid peer request/);
  assert.throws(() => validateWirePeerRequest({ method: 42 }), /invalid peer request method/);
  assert.throws(() => validateWirePeerRequest({ method: "session.message", as: 42 }), /invalid caller workspace/);
  assert.throws(() => validateWirePeerRequest({ method: "session.message", toWorkspace: {} }), /invalid target workspace/);
  assert.throws(() => validateWirePeerRequest({ method: "session.message", workspace: true }), /invalid workspace/);
});

test("round-5 P2-3: third station uploading to handed-over old owner forwards both streamed and chunked session.put with session.message without local staging", async () => {
  // Station C (third station in W3) follows an old link to Station A (which handed the W3 chat over to Station B).
  const aRig = new Rig({ link: true, place: { workspace: "W3", station: "stationA" }, workspaces: ["W3", "W1"] });
  const bRig = new Rig({ link: true, place: { workspace: "W3", station: "stationB" }, workspaces: ["W3", "W1"] });
  const cRig = new Rig({ link: true, place: { workspace: "W3", station: "stationC" }, workspaces: ["W3"] });

  const dispatchLocal = (rig: Rig) => async (peer: string, request: any, ws: string | null = null) => {
    if (request.method === PUT) return putForPeer(rig.hub, peer, request, ws);
    return fromPeer(rig.hub, peer, request, ws);
  };
  const aLocal = dispatchLocal(aRig);
  const bLocal = dispatchLocal(bRig);

  aRig.hub.onPeer(async (station, request) => {
    if (station !== "stationB") throw new Error(`unexpected target from A: ${station}`);
    return bLocal("stationA", request, request.workspace ?? "W3");
  });
  cRig.hub.onPeer(async (station, request) => {
    if (station !== "stationA") throw new Error(`unexpected target from C: ${station}`);
    return aLocal("stationC", request, request.workspace ?? "W3");
  });

  const [chatKey] = await newSession(bRig.hub, { runtime: "claude", createdBy: "a@x", ws: "W3", title: "Handed Chat" });
  const [senderKey] = await newSession(cRig.hub, { runtime: "claude", createdBy: "c@x", ws: "W3", title: "Third Station Sender" });

  // Record handover on stationA BEFORE shownThere (local row still has ws="W3") to verify A never stages locally.
  aRig.store.insertSession({
    key: chatKey,
    connect: "stillfail",
    runtime: "claude",
    profile: "cc",
    workspace: join(aRig.dir, "handed-placeholder"),
    token: "tok-handed",
    ws: "W3",
    createdAt: 1,
    lastActiveAt: 1,
  });
  aRig.store.goneTo([chatKey], "stationB", {});

  const senderRow = cRig.store.getSession(senderKey)!;
  const chatRow = bRig.store.getSession(chatKey)!;
  const chatThread = bRig.store.homeChat(chatKey)!;
  const bUploads = join(chatRow.workspace, "uploads");
  const aStaged = join(aRig.dir, "remote", "staged");
  const bStaged = join(bRig.dir, "remote", "staged");

  const oldLinkOnA = `https://app.still.fail/o/W3/stationA/${encodeURIComponent(chatKey)}`;
  writeFileSync(join(senderRow.workspace, "streamed.txt"), "streamed-via-handover");

  // 1. Streamed session.put + session.message from third station C -> A -> B delivers cleanly, nothing staged on A.
  await cRig.call(senderKey, "session_send", { to: oldLinkOnA, text: "hello streamed", files: ["streamed.txt"] });
  assert.equal(bRig.letters(chatThread.id).length, 1);
  assert.ok(bRig.letters(chatThread.id)[0]!.text.endsWith("hello streamed"));
  const bFiles1 = listDirSafe(bUploads);
  assert.equal(bFiles1.length, 1);
  assert.equal(readFileSync(join(bUploads, bFiles1[0]!), "utf8"), "streamed-via-handover");
  assert.deepEqual(listDirSafe(aStaged), [], "old owner A must never stage files locally for handed-over chat");
  assert.deepEqual(listDirSafe(bStaged), [], "new owner B staged dir drained after claim");

  // 2. Chunked session.put + session.message from C -> A -> B also forwards cleanly.
  await aLocal("stationC", {
    method: PUT,
    session: senderKey,
    to: chatKey,
    toWorkspace: "W3",
    id: "chunk-id-1",
    name: "chunked.txt",
    offset: 0,
    data: Buffer.from("chunked-via-handover").toString("base64"),
    final: true,
  }, "W3");
  assert.deepEqual(listDirSafe(aStaged), [], "old owner A must not stage chunked upload locally");
  await aLocal("stationC", {
    method: "session.message",
    session: senderKey,
    to: chatKey,
    toWorkspace: "W3",
    text: "hello chunked",
    from: { title: "Third Station Sender", link: null },
    files: [{ id: "chunk-id-1", name: "chunked.txt" }],
  }, "W3");
  assert.equal(bRig.letters(chatThread.id).length, 2);
  const bFiles2 = listDirSafe(bUploads);
  assert.equal(bFiles2.length, 2);
  assert.ok(bFiles2.some((f) => readFileSync(join(bUploads, f), "utf8") === "chunked-via-handover"));
  assert.deepEqual(listDirSafe(bStaged), []);

  // 3. Once the chat on B moves to W1, old W3 link from C -> A -> B is rejected with zero staging on A or B.
  bRig.store.setSessionsWs("W3", "W1");
  await assert.rejects(
    cRig.call(senderKey, "session_send", { to: oldLinkOnA, text: "stale w3 after move", files: ["streamed.txt"] }),
    /no session/,
  );
  assert.equal(bRig.letters(chatThread.id).length, 2);
  assert.deepEqual(listDirSafe(aStaged), []);
  assert.deepEqual(listDirSafe(bStaged), []);

  // 4. Loop guard: if stationB itself sends to A for the chat A handed to B, A rejects without staging locally.
  await assert.rejects(
    aLocal("stationB", {
      method: PUT,
      session: "s-loop",
      to: chatKey,
      toWorkspace: "W3",
      id: "loop-id",
      name: "loop.txt",
      offset: 0,
      data: Buffer.from("x").toString("base64"),
      final: true,
    }, "W3"),
    /no session/,
  );
  assert.deepEqual(listDirSafe(aStaged), []);

  await Promise.all([aRig.close(), bRig.close(), cRig.close()]);
});
