import assert from "node:assert/strict";
import { test } from "node:test";
import { archiveForPeer } from "../src/sessions/chat-archive.ts";
import { newSession, openChat } from "../src/sessions/lifecycle.ts";
import { MANUAL } from "../src/store/rows.ts";
import { Rig } from "./hub-fakes.ts";

const web = { runtime: "claude" as const, createdBy: "ada@example.com", ws: "w" };
const rig = (station: string) => new Rig({ link: true, place: { workspace: "w", station }, workspaces: ["w"] });
const denied = /host-isolated sessions can only archive still.fail chats they lead/;

test("isolated archive requires a home and a local leader", async () => {
  const r = rig("near");
  try {
    const [parent] = await newSession(r.hub, web);
    const [child] = await newSession(r.hub, web);
    r.hub.setHostIsolated(k => k === parent);
    const refuse = async (chat: string) => assert.match(await r.refused(parent, "chat_archive", { chat }), denied);
    await refuse(child);
    const extra = openChat(r.hub, child, web.createdBy, "extra");
    await refuse(`CHAT/${extra.threadTs}`);
    for (const [owner, parentStation, led] of [["other", "", true], [parent, "far", true], [parent, "", null]] as const) {
      const [target] = await newSession(r.hub, web);
      r.store.insertOpened({ parent: owner, parentStation, child: target, childStation: "", led, key: target, link: null, title: null });
      await refuse(target);
    }
    r.store.insertOpened({ parent, parentStation: "", child, childStation: "", led: false, key: child, link: null, title: null });
    await refuse(child);
    r.store.setOpenedLed("", child, true);
    await r.call(parent, "chat_archive", { chat: child });
    assert.equal(r.store.getSession(child)?.archivedBy, MANUAL);
  } finally {
    await r.close();
  }
});

test("isolated archive checks the mirror before sending and the peer checks the authenticated station and session", async () => {
  const near = rig("near"), far = rig("far");
  try {
    const [parent] = await newSession(near.hub, web);
    const [child] = await newSession(far.hub, web);
    const [other] = await newSession(far.hub, web);
    near.hub.setHostIsolated(k => k === parent);
    const chat = far.hub.link(child)!;
    const request = { method: "session.archive", workspace: "w", session: parent, chat, led_only: true };
    let sent = 0;
    near.hub.onPeer(async (_, message) => {
      sent++;
      assert.deepEqual(message, request);
      return archiveForPeer(far.hub, message, "w", "near");
    });
    const row = { parent, child, key: child, title: null, link: chat, led: true };
    near.store.insertOpened({ ...row, childStation: "far", parentStation: "", led: false });
    assert.match(await near.refused(parent, "chat_archive", { chat }), denied);
    near.store.setOpenedLed("far", child, true);
    assert.match(await near.refused(parent, "chat_archive", { chat: far.hub.link(other) + "?history=" + encodeURIComponent(child) }), denied);
    assert.match(await near.refused(parent, "chat_archive", { chat: chat.replace("/far/", "/wrong/") }), denied);
    assert.equal(sent, 0);
    assert.match(await near.refused(parent, "chat_archive", { chat }), denied);
    assert.equal(sent, 1);
    far.store.insertOpened({ ...row, childStation: "", parentStation: "near" });
    await assert.rejects(archiveForPeer(far.hub, request, "w", "wrong"), denied);
    await assert.rejects(archiveForPeer(far.hub, { ...request, session: "other" }, "w", "near"), denied);
    await near.call(parent, "chat_archive", { chat });
    assert.equal(far.store.getSession(child)?.archivedBy, MANUAL);
    const [moved] = await newSession(near.hub, web);
    const movedLink = near.hub.link(moved)!.replace("/near/", "/far/");
    near.store.insertOpened({ ...row, child: moved, key: moved, childStation: "", parentStation: "", link: null });
    near.store.goneTo([moved], "far", {});
    near.hub.onPeer(async () => ({ text: "Archived by old peer" }));
    assert.match(await near.call(parent, "chat_archive", { chat: movedLink }), /old peer/);
  } finally {
    await near.close();
    await far.close();
  }
});
