// Verifies stale peer and double-`@` residue pruning plus empty Hub connectId refusal.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HubConnectSurface } from "../src/connects/hub.ts";
import { type Described, RemoteConnects } from "../src/connects/remote.ts";
import { HUB_PEER } from "../src/mesh/hub-protocol.ts";

function desc(workspace: string, kind: "slack" | "feishu" = "slack"): Described {
  return {
    kind,
    workspace,
    mode: "multi-session",
    requireMention: true,
    bind: { runtime: "claude" },
    botUserId: "U1",
    botName: "Bot",
    identity: null,
    platform: kind,
    team: "T1",
    cards: true,
    loginCards: true,
    mention: ["<@", ">"],
    link: null,
    has: ["api"],
  } as unknown as Described;
}

test("RemoteConnects.pruneRemoved drops stale peer and double-@ residue while preserving Hub aliases and other workspaces", async () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-residue-"));
  try {
    const rc = new RemoteConnects(dir, () => "st-here", async () => ({ result: null }), () => null);
    await rc.ready();

    // 1) Dead peer entry in ws_a: pruned.
    rc.learn("dead@st-orig", "st-b", desc("ws_a"));
    // 2) Hub alias in ws_a + its double-@ residue on st-b: Hub kept, residue pruned.
    rc.learn("claude@st-orig", HUB_PEER, desc("ws_a"), "claude-wire");
    rc.learn("claude@st-orig@st-b", "st-b", desc("ws_a"));
    // 3) Cross-workspace entry with same local id: preserved.
    rc.learn("other@st-orig", "st-b", desc("ws_b"));
    // 4) Single-@ entry when local id has no @ (e.g. origin == here): never mistaken for double-@ residue.
    rc.learn("foo", "st-b", desc("ws_a"));
    rc.learn("foo@st-c", "st-c", desc("ws_a"));
    // 5) Moved claim on an `@` id also prunes double-@ residue while updating the peer holder.
    rc.learn("mv@st-orig", "st-old", desc("ws_a"));
    rc.learn("mv@st-orig@st-old", "st-old", desc("ws_a"));
    // 6) Orphan double-@ residue (without its single-@ key) is pruned on moved() too.
    rc.learn("orphan@st-orig@st-old", "st-old", desc("ws_a"));
    await rc.written();

    rc.pruneRemoved("dead@st-orig", "ws_a");
    rc.pruneRemoved("claude@st-orig", "ws_a");
    rc.pruneRemoved("other@st-orig", "ws_a");
    rc.pruneRemoved("foo", "ws_a");
    rc.moved("mv@st-orig", "st-new", undefined, "ws_a");
    rc.moved("orphan@st-orig", "st-new", undefined, "ws_a");
    await rc.written();

    const saved = JSON.parse(readFileSync(join(dir, "remote-connects.json"), "utf8")) as Record<string, { station: string; connectId?: string }>;
    assert.equal(saved["dead@st-orig"], undefined, "dead peer entry must be pruned");
    assert.equal(saved["claude@st-orig"]?.station, HUB_PEER, "Hub alias must be preserved");
    assert.equal(saved["claude@st-orig"]?.connectId, "claude-wire", "Hub connectId must be preserved");
    assert.equal(saved["claude@st-orig@st-b"], undefined, "double-@ residue must be pruned");
    assert.equal(saved["other@st-orig"]?.station, "st-b", "cross-workspace entry must be preserved");
    assert.equal(saved["foo"], undefined, "local-origin dead peer entry must be pruned");
    assert.equal(saved["foo@st-c"]?.station, "st-c", "unrelated single-@ peer entry must be preserved");
    assert.equal(saved["mv@st-orig"]?.station, "st-new", "moved entry updated to new holder");
    assert.equal(saved["mv@st-orig@st-old"], undefined, "double-@ residue pruned on peer move");
    assert.equal(saved["orphan@st-orig@st-old"], undefined, "orphan double-@ residue pruned on peer move");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("HubConnectSurface refuses an empty connectId instead of sending it over the wire", async () => {
  let called = false;
  const surface = new HubConnectSurface(
    "bad@hub.ws_a",
    { id: "", origin: "hub" },
    desc("ws_a"),
    () => {
      called = true;
      throw new Error("should not call link()");
    },
    null,
  );
  await assert.rejects(() => surface.api("auth.test", {}), /Hub connector id is missing/);
  assert.equal(called, false);
});
