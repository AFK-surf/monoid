// Whom a chat an agent opens (chat_create) goes to: the person its turn works for, so a chat opened in a chat of
// several people is the asker's; a turn no one's message started goes on with the one before's, and an agent whose
// turns never worked for anyone opens it for its chat's starter.
import assert from "node:assert/strict";
import { test } from "node:test";
import { sessionKey } from "../src/sessions/hub.ts";
import { Rig, reply, say, settle } from "./hub-fakes.ts";

test("a chat opened in a chat of several people goes to the one whose message the turn answers, not the chat's starter", async () => {
  const r = new Rig({ link: true });
  try {
    // U1 starts the thread; U2 then asks the agent there.
    const a = say("<@UBOT> ship it", { user: "U1" });
    await r.accept(a);
    await settle();
    const key = sessionKey("cl", "C1", a.threadTs);
    const starter = r.thread("C1", a.threadTs).createdBy;
    // U1's turn ends; U2's message starts the next one (one said during a turn goes into it, still U1's).
    await r.call(key, "chat_post", { to: `C1/${a.threadTs}`, text: "shipped", kind: "all_done", done: "shipped" });
    r.claude.sessions.filter((s) => s.options.key === key).at(-1)!.complete();
    await settle();
    await r.accept(reply(a, `${Number(a.threadTs) + 1}.000100`, "<@UBOT> and build android", { user: "U2", addressed: true }));
    await settle();
    const asker = r.store.latestTurnPerson(key);
    assert.ok(asker !== null && asker !== starter && asker.endsWith("U2"), `the turn works for U2: ${asker} (starter ${starter})`);
    // (a runtime named: the asker never ran one here for the station to take theirs)
    await r.call(key, "chat_create", { for: "me", key: "android", text: "build the android app", runtime: "claude" });
    const child = r.store.openedBy(key)[0]!.child;
    assert.equal(r.store.homeChat(child)!.createdBy, asker, "the asker's chat, not the starter's");
    assert.equal(r.session(child).createdBy, asker);
    // A turn no one's message started (a background one) goes on with the one before's: still the asker's.
    r.store.startTurn("background-1", key, "background");
    await r.call(key, "chat_create", { for: "me", key: "ios", text: "build the ios app", runtime: "claude" });
    const ios = r.store.openedBy(key).find((o) => o.child !== child)!.child;
    assert.equal(r.store.homeChat(ios)!.createdBy, asker);
  } finally {
    await r.close();
  }
});

test("an agent whose turns never worked for anyone opens a chat for its chat's starter", async () => {
  const r = new Rig({ link: true });
  try {
    const a = say("<@UBOT> ship it", { user: "U1" });
    await r.accept(a);
    await settle();
    const key = sessionKey("cl", "C1", a.threadTs);
    const starter = r.thread("C1", a.threadTs).createdBy;
    // As a session from before turns said whom they worked for.
    r.store.db.prepare("UPDATE turns SET person = NULL WHERE session_key = ?").run(key);
    assert.equal(r.store.latestTurnPerson(key), null);
    await r.call(key, "chat_create", { for: "me", key: "android", text: "build the android app" });
    const child = r.store.openedBy(key)[0]!.child;
    assert.equal(r.store.homeChat(child)!.createdBy, starter);
  } finally {
    await r.close();
  }
});
