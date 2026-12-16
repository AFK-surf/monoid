import assert from "node:assert/strict";
import test from "node:test";
import { agentsRoutes } from "../src/api/admin.ts";
import { Store } from "../src/store/store.ts";

function setup(t: test.TestContext) {
  const store = Store.open(":memory:");
  t.after(() => store.close());
  const events: unknown[][] = [];
  const routes = agentsRoutes({ hub: { store } } as never, { events: { tell: (...args: unknown[]) => events.push(args) } as never });
  async function ask(body?: unknown, workspace = "w", sub = "u") {
    const method = body === undefined ? "GET" : "PUT";
    const path = "/sidebar-order";
    const route = routes.find(r => r.method === method && r.pattern.test(path));
    assert.ok(route, "missing sidebar-order route");
    const answer = await route.handle({ method, path, query: [], headers: {}, lang: "en", viewer: { workspace, sub, role: "member" },
      body: Buffer.from(typeof body === "string" ? body : JSON.stringify(body) ?? "") } as never, []);
    return { status: answer.status, json: JSON.parse((answer.body as Buffer).toString()) };
  }
  return { ask, events, store };
}

const order = (keys: string[], rev = 1, at = 2) => ({ keys, rev, at });
const a = { "folder:a": order(["s/1"]) };
test("sidebar order: only this workspace and member read and hear the change, even across devices", async t => {
  const { ask, events } = setup(t);
  assert.deepEqual((await ask()).json, { orders: {} });
  assert.equal((await ask({ orders: a })).status, 200);
  await ask({ orders: a });
  assert.deepEqual(events, [["sidebarOrder", { workspace: "w" }, "sidebarOrder\0w\0u", { workspace: "w", subs: ["u"] }]]);
  assert.deepEqual((await ask(undefined, "other")).json, { orders: {} });
  assert.deepEqual((await ask(undefined, "w", "other")).json, { orders: {} });
  assert.equal((await ask(undefined, "w", "")).status, 403);
  const top = { top: order(["pin:s/2", "project:a"]) };
  const moved = { "folder:a": order(["s/3"], 2, 0) };
  await Promise.all([ask({ orders: top }), ask({ orders: moved })]);
  assert.deepEqual((await ask({ orders: a })).json, { orders: { ...top, ...moved } });
  const clear = { "folder:a": order([], 2, 0) };
  await ask({ orders: clear });
  assert.deepEqual((await ask({ orders: moved })).json, { orders: { ...top, ...clear } });
  assert.equal(events.length, 4);
});

test("sidebar order: refuse a bad batch or unreadable stored data without replacing anything", async t => {
  const { ask, events, store } = setup(t);
  await ask({ orders: a });
  for (const bad of ["{", {}, null, { owner: "v", orders: a }, { orders: { top: { ...order([]), prompt: "x" } } },
    ...[order(["pin:"]), order(["project:"]), order(["x"]), order(["pin:a","pin:a"]), order([],0), order([],1,-1),
      order([],1.5), order([],2**53), order([],1,2**53)].map(top => ({ orders: { "folder:a": order([], 9), top } }))]) {
    assert.equal((await ask(bad)).status, 400);
  }
  assert.equal((await ask(" ".repeat(1048577))).status, 413);
  assert.deepEqual((await ask()).json, { orders: a });
  for (const raw of ["{", "null", '{"top":{}}']) {
    store.db.prepare("UPDATE sidebar_orders SET orders=?").run(raw);
    assert.equal((await ask()).status, 500);
    assert.equal((await ask({ orders: a })).status, 500);
    assert.equal(store.db.prepare("SELECT orders FROM sidebar_orders").get()?.orders, raw);
  }
  assert.equal(events.length, 1);
});

test("sidebar order: version, time, clearing and UTF-16 key ties agree in both directions", async t => {
  const { ask } = setup(t);
  const cases = [
    [order(["s/z"], 1, 9), order(["s/a"], 2, 0)],
    [order([], 2, 1), order(["s/a"], 2, 2)],
    [order(["s/a"]), order([])],
    [order(["s/a"]), order(["s/a", "s/b"])],
    [order(["s/😀"]), order(["s/\ue000"])],
  ] as const;
  for (const [i, [lose, win]] of cases.entries()) {
    for (const [j, first] of [lose, win].entries()) {
      const ws = i + "-" + j;
      await ask({ orders: { "folder:a": first, "folder:b": order(["s/c"]) } }, ws);
      const result = await ask({ orders: { "folder:a": j ? lose : win } }, ws);
      assert.deepEqual(result.json.orders, { "folder:a": win, "folder:b": order(["s/c"]) });
    }
  }
});

test("sidebar order: separate live and deletion limits, no partial writes on overflow", async t => {
  const { ask } = setup(t);
  const groups = (prefix: string, keys: string[]) => Object.fromEntries(Array.from({ length: 200 }, (_, i) => ["folder:" + prefix + i, order(keys)]));
  const full: Record<string, ReturnType<typeof order>> = { ...groups("a", ["s/1"]), ...groups("b", []), top: order([]) };
  assert.equal((await ask({ orders: full })).status, 200);
  assert.equal((await ask({ orders: { "folder:x": order(["s/2"]) } })).status, 400);
  assert.deepEqual((await ask()).json.orders, full);
  const trimmed = await ask({ orders: { "folder:z": order([]) } });
  delete full["folder:b0"];
  assert.deepEqual(trimmed.json.orders, { ...full, "folder:z": order([]) });
  const large = Array.from({ length: 200 }, (_, i) => "s/" + i + "界".repeat(150));
  assert.equal((await ask({ orders: { "folder:a0": order(large, 2) } })).status, 400);
  assert.equal((await ask({ orders: { top: order(large.map(k => "pin:" + k), 2) } })).status, 400);
});
