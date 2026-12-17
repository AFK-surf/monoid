import assert from "node:assert/strict";
import test from "node:test";
import { parseUiConfig, uiConfigOf, validateUiConfigPatch } from "../src/directory/types.ts";
import { harness } from "./harness.ts";

type Harness = Awaited<ReturnType<typeof harness>>;

const upgrade = (protocols: string) => ({ upgrade: "websocket", "sec-websocket-protocol": protocols });

/** A device's events socket; `take` returns what arrived since the last take (the console's own events left out). */
async function listen(h: Harness, token: string) {
  const response = await h.fetch("/v1/events", { headers: upgrade(`stillfail-events, stillfail-token.${token}`) });
  assert.equal(response.status, 101);
  const ws = response.webSocket!;
  ws.accept();
  const got: any[] = [];
  ws.addEventListener("message", (event) => {
    if (event.data === "pong") return;
    const e = JSON.parse(event.data as string);
    if (e.type !== "admin") got.push(e);
  });
  return {
    async take(): Promise<any[]> {
      await h.heard(ws);
      return got.splice(0);
    },
  };
}

test("ui_config: the patch is checked whole, merged into what is kept, and none on is none kept", () => {
  assert.deepEqual(validateUiConfigPatch({ chats_mine_only: true }, null), { chats_mine_only: true });
  assert.deepEqual(validateUiConfigPatch({ chats_mine_only: true }, { chats_mine_only: true }), { chats_mine_only: true });
  assert.equal(validateUiConfigPatch({ chats_mine_only: false }, { chats_mine_only: true }), null);
  assert.equal(validateUiConfigPatch({ chats_mine_only: null }, { chats_mine_only: true }), null);
  assert.equal(validateUiConfigPatch({ chats_mine_only: false }, null), null);
  for (const bad of [null, undefined, [], [{ chats_mine_only: true }], "on", 1, {}, { chats_mine_only: "true" }, { chats_mine_only: 1 }, { other: true }, { chats_mine_only: true, other: false }]) {
    assert.throws(() => validateUiConfigPatch(bad, null), (e: any) => e.status === 400 && e.code === "invalid_request", JSON.stringify(bad));
  }
  assert.equal(parseUiConfig(null), null);
  assert.equal(parseUiConfig(""), null);
  assert.equal(parseUiConfig("not json"), null);
  assert.equal(parseUiConfig("[]"), null);
  assert.equal(parseUiConfig('{"chats_mine_only":false}'), null);
  assert.deepEqual(parseUiConfig('{"chats_mine_only":true,"later":true}'), { chats_mine_only: true }, "a switch this cloud does not know is not said");
  assert.deepEqual(uiConfigOf(null), {});
  assert.deepEqual(uiConfigOf('{"chats_mine_only":true}'), { ui_config: { chats_mine_only: true } });
});

test("ui_config: the operator turns a workspace's switch on and off; its members are told at once, other workspaces say nothing of it", async () => {
  const h = await harness();
  try {
    const aliceTokens = await h.login("alice");
    const bobTokens = await h.login("bob");
    const admin = h.as(aliceTokens, "admin");
    const alice = h.as(aliceTokens);
    const bob = h.as(bobTokens);
    const ws = ((await (await alice("POST", "/v1/workspaces", { name: "Fleet" })).json()) as { id: string }).id;
    const other = ((await (await alice("POST", "/v1/workspaces", { name: "Home" })).json()) as { id: string }).id;
    await alice("POST", `/v1/workspaces/${ws}/members`, { role: "member", emails: ["bob@example.test"] });
    await h.settled();
    const listed = async (who: typeof alice, id: string) => ((await (await who("GET", "/v1/me")).json()) as any).workspaces.find((x: any) => x.id === id);
    const view = async (who: typeof alice, id: string) => (await (await who("GET", `/v1/workspaces/${id}`)).json()) as any;
    const adminRow = async (id: string) => ((await (await admin("GET", "/v1/admin/workspaces")).json()) as any).workspaces.find((x: any) => x.id === id);

    // Nothing turned on: no field at all, in every place it could be said.
    assert.equal("ui_config" in (await listed(bob, ws)), false);
    assert.equal("ui_config" in (await view(bob, ws)), false);
    assert.equal("ui_config" in (await adminRow(ws)), false);
    const before = await view(bob, ws);

    const on = await listen(h, bobTokens.access_token);
    await on.take();
    const turned = await admin("POST", `/v1/admin/workspaces/${ws}/ui-config`, { chats_mine_only: true });
    assert.equal(turned.status, 200);
    assert.deepEqual(await turned.json(), { id: ws, ui_config: { chats_mine_only: true } });
    await h.settled();
    const told = await on.take();
    const entry = told.find((e) => e.type === "workspaces")?.entry;
    assert.deepEqual(entry?.ui_config, { chats_mine_only: true }, "the member's list entry carries it");
    assert.deepEqual(entry, await listed(bob, ws), "the entry told is the one read");
    const patch = told.find((e) => e.type === "workspace" && e.id === ws);
    assert.deepEqual(patch?.set, { ui_config: { chats_mine_only: true } }, "the view is told only what changed");
    assert.equal(patch?.rev[0], before.rev);

    assert.deepEqual((await listed(bob, ws)).ui_config, { chats_mine_only: true });
    assert.deepEqual((await view(bob, ws)).ui_config, { chats_mine_only: true });
    assert.deepEqual((await adminRow(ws)).ui_config, { chats_mine_only: true });
    assert.equal("ui_config" in (await listed(alice, other)), false, "another workspace stays as it was");

    // Turned on again: nothing changed of the view.
    assert.equal((await admin("POST", `/v1/admin/workspaces/${ws}/ui-config`, { chats_mine_only: true })).status, 200);
    await h.settled();
    const again = (await on.take()).find((e) => e.type === "workspace" && e.id === ws);
    assert.equal(again?.set, undefined);

    // Off: the field goes, and the view is told so.
    const off = await admin("POST", `/v1/admin/workspaces/${ws}/ui-config`, { chats_mine_only: false });
    assert.deepEqual(await off.json(), { id: ws, ui_config: null });
    await h.settled();
    const gone = await on.take();
    assert.equal("ui_config" in (gone.find((e) => e.type === "workspaces")?.entry ?? {}), false);
    assert.deepEqual(gone.find((e) => e.type === "workspace" && e.id === ws)?.unset, ["ui_config"]);
    assert.equal("ui_config" in (await listed(bob, ws)), false);
    assert.equal("ui_config" in (await view(bob, ws)), false);

    // Refused: what is not a known switch, a body of none, a workspace not there, anyone but the operator.
    for (const bad of [{}, { chats_mine_only: "yes" }, { other: true }]) {
      const res = await admin("POST", `/v1/admin/workspaces/${ws}/ui-config`, bad);
      assert.equal(res.status, 400, JSON.stringify(bad));
      assert.deepEqual(await res.json(), { error: "invalid_request" });
    }
    const missing = await admin("POST", "/v1/admin/workspaces/nope/ui-config", { chats_mine_only: true });
    assert.equal(missing.status, 404);
    assert.equal((await bob("POST", `/v1/admin/workspaces/${ws}/ui-config`, { chats_mine_only: true })).status, 404);

    // Each change the operator made is in the console's audit log.
    const audit = ((await (await admin("GET", "/v1/admin/audit")).json()) as any).audit;
    const said = (audit as any[]).filter((e) => e.action === "workspace.ui_config").map((e) => e.detail);
    assert.deepEqual(said.sort(), ["chats_mine_only=off", "chats_mine_only=on", "chats_mine_only=on"]);
  } finally {
    await h.close();
  }
});
