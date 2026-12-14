// The core's own inbox.keep and inbox.clearRead (views/inbox-state.ts): a device of no id keeps under an actor made
// once at random and kept, and a chat kept by its thread is taken out by the key 待处理 lists it by.
import { test } from "node:test";
import assert from "node:assert/strict";
import { base, started } from "./station-fixture.ts";
import { mergeInboxState } from "../src/inbox-state.ts";

test("a device of no id keeps under an actor of its own, made once and kept; a chat kept by its thread is taken out by its listed key", async () => {
  const { core } = await started(base());
  const inner = core.inner;
  const views = inner.inboxState;
  views.keep("ws", { key: "chat:ws/st/thread:7" });
  const st = views.shown("ws");
  assert.deepEqual(Object.keys(st.kept ?? {}), ["chat:ws/st/thread:7"]);
  const actors = Object.keys(st.keptCtx ?? {});
  assert.equal(actors.length, 1);
  assert.match(actors[0]!, /^[0-9a-f]{16}$/, "made at random, never a fixed name");
  // (the same actor at the next keep: its counter moves on)
  views.keep("ws", { key: "chat:ws/st/other" });
  assert.deepEqual(views.shown("ws").keptCtx, { [actors[0]!]: 2 });
  // (thread 7 is the row k1: taken out by `chat:ws/st/k1`, as 待处理 lists it)
  views.keep("ws", { key: "chat:ws/st/k1", remove: true });
  assert.deepEqual(Object.keys(views.shown("ws").kept ?? {}), ["chat:ws/st/other"]);
  views.clearRead("ws", { keys: ["chat:ws/st/other"] });
  assert.deepEqual(views.shown("ws").kept, undefined);
  core.close();
});

test("two devices of no id each keep under their own actor, and their keepings merge both", async () => {
  const one = await started(base());
  const two = await started(base());
  // (each test host draws from the same fixed seed: the second is moved on, as two devices' randomness differs)
  two.host.randomBytes(new Uint8Array(32));
  one.core.inner.inboxState.keep("ws", { key: "chat:ws/st/X" });
  two.core.inner.inboxState.keep("ws", { key: "chat:ws/st/Y" });
  const merged = mergeInboxState(one.core.inner.inboxState.shown("ws"), two.core.inner.inboxState.shown("ws"), 0);
  assert.deepEqual(Object.keys(merged.kept ?? {}).sort(), ["chat:ws/st/X", "chat:ws/st/Y"]);
  assert.equal(Object.keys(merged.keptCtx ?? {}).length, 2);
  one.core.close();
  two.core.close();
});
