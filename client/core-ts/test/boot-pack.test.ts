// The boot pack (src/core/boot.ts): said before any database is opened, a UI's first answers counted from it, and
// never said to accounts other than those it was written for.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { STORAGE_KEY } from "../src/accounts.ts";
import { Core } from "../src/core.ts";
import { BOOT_KEY, BOOT_MOST, BOOT_MOST_AGE_MS, bootDecode, bootEncode, bootSelect, bootShapes } from "../src/core/boot.ts";
import type { HostError, Sql } from "../src/host.ts";
import type { CoreMessage } from "../src/protocol.ts";
import { FakeHost, jsonResponse } from "../src/testing.ts";
import { parseJson } from "../src/util.ts";
import { account, nowS } from "./helpers.ts";
import { run } from "./run.ts";

// deno-lint-ignore no-explicit-any
type J = any;

const CHATS = { topic: "chats", scope: "ws1", mine: false };

function bootHost(): FakeHost {
  const host = new FakeHost();
  host.store(STORAGE_KEY, [account("s1", "a@x.com", "A", "tok", "r0", nowS(host) + 3600)]);
  host.store("device/prefs", { device: { workspace: "ws1" } });
  host.onFetch((req) => {
    if (req.url.endsWith("/v1/me")) return jsonResponse(200, { user: { sub: "s1" }, workspaces: [{ id: "ws1", name: "W" }], invitations: [], relay_url: "https://relay.test" });
    if (req.url.includes("/v1/workspaces/ws1")) return jsonResponse(200, { id: "ws1", name: "W", members: [], stations: [{ id: "st1", name: "S", online: false }] });
    return jsonResponse(200, {});
  });
  return host;
}

/// A first start: the account's database holds a chat; a UI holds the first page's topics; the pack written.
async function written(host: FakeHost): Promise<void> {
  const core = await Core.create(host, { clock: host.time.clock, bootSaid: () => {} });
  core.inner.data.put("me", "s1", { user: { sub: "s1" }, workspaces: [{ id: "ws1", name: "W" }] });
  core.inner.cloudSync.recomputeOwners();
  core.inner.data.set({ topic: "workspace", workspace: "ws1" }, { id: "ws1", name: "W", members: [], stations: [{ id: "st1", name: "S", online: false }] });
  core.inner.data.db("s1")!.setChats("ws1/st1", false, [{ id: "c1", session: "c1", title: "Kept", agents: [], unread: false, lastActiveAt: 1000, thread: 1 }], 1000);
  await run(core.inner.data.written);
  const ui = core.connect({ authHandshake: true, requireCallAuth: true });
  core.receiveRaw(ui, { id: 1, subscribe: { topic: "workspaces" }, keyed: true });
  core.receiveRaw(ui, { id: 2, subscribe: { topic: "prefs" }, keyed: true });
  core.receiveRaw(ui, { id: 3, subscribe: CHATS, keyed: true });
  await host.settle();
  await run(core.inner.bootKeep!.write());
  await host.settle();
  await core.close();
}

test("the pack is said before any database is opened; a UI said it is answered what changed from it", async () => {
  const host = bootHost();
  await written(host);
  const kept = parseJson(host.storage.get(BOOT_KEY)) as J;
  assert.ok(kept !== undefined, "the pack is written");
  assert.deepEqual(kept.subs, ["s1"]);
  assert.deepEqual(kept.entries.map((e: J) => e.topic.topic), ["workspaces", "prefs", "chats"], "in rank order");

  // A start again: the pack is said before the device's or the account's database is opened.
  const order: string[] = [];
  const open = host.openDb.bind(host);
  host.openDb = (name: string): Effect.Effect<Sql, HostError> => Effect.suspend(() => {
    order.push(`open ${name}`);
    return open(name);
  });
  let said: J = null;
  const core = await Core.create(host, { clock: host.time.clock, bootSaid: (boot) => {
    order.push("boot");
    said = boot;
  } });
  assert.equal(order[0], "boot", `said first: ${order.join(", ")}`);
  assert.ok(order.length > 1, "databases opened after");
  assert.equal(said.signedIn, true);
  assert.deepEqual(said.entries.map((e: J) => e.topic), kept.entries.map((e: J) => e.topic), "each topic as the UI asked it");
  // A UI said it: its first answer of a topic nothing changed of is `same`.
  host.emitted.length = 0;
  const ui = core.connect({ authHandshake: true, requireCallAuth: true });
  core.receiveRaw(ui, { id: 3, subscribe: CHATS, keyed: true, have: "boot" });
  await host.settle();
  const first = host.emitted.find(([c, m]) => c === ui && (m as { id?: number }).id === 3)?.[1] as CoreMessage & J;
  assert.ok(!host.emitted.some(([c, m]) => c === ui && "boot" in (m as object)), "nothing taken back");
  assert.ok(first !== undefined, "answered");
  assert.equal(first.same, true, `answered from what was said: ${JSON.stringify(first)}`);
  // One saying it shows what was said of a topic the pack did not say: taken back.
  const mine = { topic: "chats", scope: "ws1", mine: true };
  core.receiveRaw(ui, { id: 4, subscribe: mine, keyed: true, have: "boot" });
  await host.settle();
  assert.ok(host.emitted.some(([c, m]) => c === ui && JSON.stringify((m as J).boot?.drop) === JSON.stringify([mine])), "taken back");
  // One not showing what was said (no `have`) is answered whole, though the pack was said.
  const other = core.connect({ authHandshake: true, requireCallAuth: true });
  core.receiveRaw(other, { id: 3, subscribe: CHATS, keyed: true });
  await host.settle();
  const whole = host.emitted.find(([c, m]) => c === other && (m as { id?: number }).id === 3)?.[1] as J;
  assert.ok(whole?.value !== undefined, "whole to a UI not said it");
  await core.close();
});

test("a pack is said only to the accounts it was written for, and never past its bounds", async () => {
  const host = bootHost();
  await written(host);
  const bytes = host.storage.get(BOOT_KEY)!;
  assert.ok("pack" in bootDecode(bytes, bootShapes(), ["s1"], host.nowMs()));
  assert.deepEqual(bootDecode(bytes, bootShapes(), ["s1", "s2"], host.nowMs()), { refused: "subs" });
  assert.deepEqual(bootDecode(bytes, bootShapes(), [], host.nowMs()), { refused: "subs" });
  assert.deepEqual(bootDecode(bytes, "0000", ["s1"], host.nowMs()), { refused: "shapes" });
  assert.deepEqual(bootDecode(new Uint8Array([123]), bootShapes(), ["s1"], host.nowMs()), { refused: "corrupt" });
  assert.deepEqual(bootDecode(bytes, bootShapes(), ["s1"], host.nowMs() + BOOT_MOST_AGE_MS + 1), { refused: "stale" });
  assert.deepEqual(bootDecode(bootEncode({ ...(parseJson(bytes) as J), f: 2 }), bootShapes(), ["s1"], host.nowMs()), { refused: "format" });
  // Another account signed in since: nothing said.
  host.store(STORAGE_KEY, [account("s1", "a@x.com", "A", "tok", "r0", nowS(host) + 3600), account("s2", "b@x.com", "B", "tok2", "r2", nowS(host) + 3600)]);
  let said = false;
  const core = await Core.create(host, { clock: host.time.clock, bootSaid: () => { said = true; } });
  assert.equal(said, false);
  await core.close();
  // Bounds: an entry over its own bound and what goes past the whole are left out, the first page's own first.
  const big = "x".repeat(40 * 1024);
  const mid = "y".repeat(30 * 1024);
  const held = [
    { raw: { topic: "stations", scope: "w" }, topic: { topic: "stations", scope: "w" }, ok: [mid] },
    { raw: { topic: "chats", scope: "w", mine: false }, topic: { topic: "chats", scope: "w", mine: false }, ok: [big] },
    { raw: { topic: "workspaces" }, topic: { topic: "workspaces" }, ok: [mid] },
    ...Array.from({ length: 6 }, (_, i) => ({ raw: { topic: "longJobs", scope: `w${i}` }, topic: { topic: "longJobs", scope: `w${i}` }, ok: [mid] })),
  ];
  const entries = bootSelect(held);
  assert.equal(entries[0]!.topic.topic, "workspaces");
  assert.ok(!entries.some((e) => e.topic.topic === "chats"), "over its own bound");
  assert.ok(JSON.stringify(entries).length <= BOOT_MOST, "within the whole");
  assert.ok(entries.length < held.length - 1, "some left out for the whole");
});
