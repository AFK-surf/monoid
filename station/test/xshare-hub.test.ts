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
import { chatsTouched, forPeer, READ } from "../src/sessions/others.ts";
import { FILE, fileForPeer, PUT, putForPeer } from "../src/sessions/peer-files.ts";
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
