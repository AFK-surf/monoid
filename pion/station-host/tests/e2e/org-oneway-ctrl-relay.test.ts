// Org one-way control as production's first dial has it: the control plane tells A no address of B, nothing was kept, and
// the two meet at a relay both use. Control granted to stations already up is used at once, and again after it was taken
// back and given anew.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setupRetireHarness, relaySkip, relayUp, skip } from "./fault-replica-retire-harness.ts";
import { assertWrapped, mcpCall, oneWayStations, toolText } from "./org-oneway-harness.ts";

setupRetireHarness();

test("org one-way control: the first dial goes over a shared relay with no address told", { skip: skip || relaySkip, timeout: 20_000 }, async () => {
  const { a, b, owner, ownerA, sessionOf, grant } = await oneWayStations({ relay: await relayUp(), granted: false });
  try {
    const chat = await sessionOf(ownerA, a.data, "Alpha-Control-Chat");
    const call = (id: number, args: Record<string, unknown>) =>
      mcpCall(chat.port, chat.token, id, "tools/call", { name: "org_control", arguments: { workspace: "ws_b", station: b.id, ...args } });
    assert.equal((await call(1, { action: "list" }))?.error?.code, -32602, "no tool before the control is granted");

    await grant(true);
    const made = assertWrapped(toolText(await call(2, { action: "chat_create", for: "person", runtime: "claude", title: "Over-The-Relay", text: "hello" })), "chat_create");
    assert.match(made, /its agent is /);
    assert.ok(assertWrapped(toolText(await call(3, { action: "chat_list" })), "chat_list").includes("Over-The-Relay"));

    await grant(false);
    assert.equal((await call(4, { action: "chat_list" }))?.error?.code, -32602, "no tool once it is taken back");
    await grant(true);
    assert.ok(assertWrapped(toolText(await call(5, { action: "chat_list" })), "chat_list").includes("Over-The-Relay"));
  } finally {
    owner.close();
  }
});
