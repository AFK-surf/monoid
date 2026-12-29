import assert from "node:assert/strict";
import test from "node:test";
import { parseUiConfig, uiConfigForRole, uiConfigOf, validateOrgUiPatch, validateUiConfigPatch, viewTold, type AlikeView } from "../src/directory/types.ts";
import { CLIENT_FEATURE_KEYS, ORG_MANAGED_FEATURES } from "../src/types.ts";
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
  assert.deepEqual(parseUiConfig('{"chats_mine_only":false}'), { chats_mine_only: false }, "an org's workspace keeps it off apart from its default");
  assert.deepEqual(uiConfigOf('{"chats_mine_only":false}'), {});
  assert.deepEqual(parseUiConfig('{"chats_mine_only":true,"later":true}'), { chats_mine_only: true }, "a switch this cloud does not know is not said");
  assert.deepEqual(uiConfigOf(null), {});
  assert.deepEqual(uiConfigOf('{"chats_mine_only":true}'), { ui_config: { chats_mine_only: true } });
});

test("ui_config: chats_mine_only holds members only, never owners and admins", () => {
  assert.equal(uiConfigForRole(null, false), null);
  assert.equal(uiConfigForRole(undefined, true), null);
  assert.equal(uiConfigForRole({}, false), null);
  assert.deepEqual(uiConfigForRole({ chats_mine_only: true }, false), { chats_mine_only: true });
  assert.equal(uiConfigForRole({ chats_mine_only: true }, true), null);
  assert.deepEqual(uiConfigOf('{"chats_mine_only":true}', false), { ui_config: { chats_mine_only: true } });
  assert.deepEqual(uiConfigOf('{"chats_mine_only":true}', true), {});
  assert.deepEqual(uiConfigOf(null, true), {});

  const view = (ui?: { chats_mine_only: true }) => ({ id: "w", name: "W", created_at: 1, members: [], stations: [], rigs: [], invitations: [], added: [], ...(ui ? { ui_config: ui } : {}) }) as unknown as AlikeView;
  const off = view();
  const on = view({ chats_mine_only: true });
  assert.deepEqual(viewTold(off, on, false), { set: { ui_config: { chats_mine_only: true } } });
  assert.deepEqual(viewTold(on, off, false), { unset: ["ui_config"] });
  assert.deepEqual(viewTold(on, on, false), {});
  assert.deepEqual(viewTold(off, on, true), {}, "a manager is told nothing of it turned on");
  assert.deepEqual(viewTold(on, off, true), {}, "nor of it turned off");
  assert.deepEqual(viewTold(on, { ...on, name: "V" } as AlikeView, true), { set: { name: "V" } });
});

test("ui_config: an org's workspace shows what runs and manages it to its owners and admins by default, and to no one once turned off", () => {
  assert.equal(uiConfigForRole(null, true, true), null, "a manager sets up the first account and station with nothing opened before");
  assert.deepEqual(uiConfigForRole(null, false, true), { chats_mine_only: true, hidden: CLIENT_FEATURE_KEYS.filter((k) => (ORG_MANAGED_FEATURES as readonly string[]).includes(k)) });
  const { next } = validateOrgUiPatch({ features: { profiles: "off", stations: "managers" } }, null);
  assert.deepEqual(next, { features: { profiles: "off" } }, "off is kept apart from the default");
  assert.deepEqual(uiConfigForRole(next, true, true), { hidden: ["profiles"] });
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

test("ui_config: chats_mine_only is said to members alone, and follows a role as it changes", async () => {
  const h = await harness();
  try {
    const aliceTokens = await h.login("alice");
    const bobTokens = await h.login("bob");
    const carolTokens = await h.login("carol");
    const admin = h.as(aliceTokens, "admin");
    const alice = h.as(aliceTokens);
    const bob = h.as(bobTokens);
    const carol = h.as(carolTokens);
    const ws = ((await (await alice("POST", "/v1/workspaces", { name: "Fleet" })).json()) as { id: string }).id;
    await alice("POST", `/v1/workspaces/${ws}/members`, { role: "member", emails: ["bob@example.test"] });
    await alice("POST", `/v1/workspaces/${ws}/members`, { role: "admin", emails: ["carol@example.test"] });
    await h.settled();
    const listed = async (who: typeof alice) => ((await (await who("GET", "/v1/me")).json()) as any).workspaces.find((x: any) => x.id === ws);
    const view = async (who: typeof alice) => (await (await who("GET", `/v1/workspaces/${ws}`)).json()) as any;
    const adminRow = async () => ((await (await admin("GET", "/v1/admin/workspaces")).json()) as any).workspaces.find((x: any) => x.id === ws);
    assert.equal((await listed(alice)).role, "owner");
    assert.equal((await listed(carol)).role, "admin");
    assert.equal((await listed(bob)).role, "member");

    const heard = { alice: await listen(h, aliceTokens.access_token), bob: await listen(h, bobTokens.access_token), carol: await listen(h, carolTokens.access_token) };
    for (const l of Object.values(heard)) await l.take();
    assert.equal((await admin("POST", `/v1/admin/workspaces/${ws}/ui-config`, { chats_mine_only: true })).status, 200);
    await h.settled();

    const bobTold = await heard.bob.take();
    assert.deepEqual(bobTold.find((e) => e.type === "workspaces")?.entry?.ui_config, { chats_mine_only: true });
    assert.deepEqual(bobTold.find((e) => e.type === "workspace" && e.id === ws)?.set, { ui_config: { chats_mine_only: true } });
    assert.deepEqual((await listed(bob)).ui_config, { chats_mine_only: true });
    assert.deepEqual((await view(bob)).ui_config, { chats_mine_only: true });
    for (const [name, who] of [["alice", alice], ["carol", carol]] as const) {
      const told = await heard[name].take();
      const entry = told.find((e) => e.type === "workspaces")?.entry;
      assert.ok(entry, `${name} is told the list entry`);
      assert.equal("ui_config" in entry, false, `${name}'s entry says nothing of it`);
      const patch = told.find((e) => e.type === "workspace" && e.id === ws);
      assert.ok(patch, `${name} is told the view`);
      assert.equal(patch.set?.ui_config, undefined, `${name}'s view is not set it`);
      assert.equal((patch.unset ?? []).includes("ui_config"), false, `${name}'s view is not unset it`);
      assert.equal("ui_config" in (await listed(who)), false, `${name}'s /v1/me says nothing of it`);
      assert.equal("ui_config" in (await view(who)), false, `${name}'s view says nothing of it`);
    }
    assert.deepEqual((await adminRow()).ui_config, { chats_mine_only: true }, "the operator's console still has it");

    // While it is on: bob made an admin no longer has it, carol made a member has it at once.
    assert.equal((await alice("PATCH", `/v1/workspaces/${ws}/members/${bobTokens.subject}`, { role: "admin" })).status, 200);
    assert.equal((await alice("PATCH", `/v1/workspaces/${ws}/members/${carolTokens.subject}`, { role: "member" })).status, 200);
    await h.settled();
    assert.equal("ui_config" in (await listed(bob)), false);
    assert.equal("ui_config" in (await view(bob)), false);
    assert.deepEqual((await listed(carol)).ui_config, { chats_mine_only: true });
    assert.deepEqual((await view(carol)).ui_config, { chats_mine_only: true });
  } finally {
    await h.close();
  }
});
