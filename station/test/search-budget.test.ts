// What a search may take (`budgetMs`): a person's search 1.2 s, an agent's a second less than it is waited for (fan-out
// 5 s, one station 15 s), a peer's as it asks within 500 ms..15 s (5 s from a station that names none), told to the
// reader on the wire, which answers newest first within it (builders_search, its own tests on a scripted clock).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { INTERACTIVE_SEARCH_BUDGET_MS, routes as searchRoutes } from "../src/api/routes/search.ts";
import type { Request } from "../src/api/request.ts";
import { pionBinary } from "../src/read/mb-reader.ts";
import { type Looker, Search, type Told } from "../src/search/search.ts";
import { FileSearch } from "../src/search/files.ts";
import { PEER_BUDGET_MS, searchBudgetMs, searchForPeer, searchTools, type SearchDeps } from "../src/search/tool.ts";
import { Store } from "../src/store/store.ts";
import { readerSkip } from "./prereq.ts";

const member = { sub: "u", email: "lin@example.com", name: "Lin", role: "member", workspace: "W", device: "d" };

/// A search that keeps what each query was asked with.
function recording() {
  const asked: { query: string; options: Record<string, unknown> }[] = [];
  const search = { query: async (query: string, _asker: unknown, options: Record<string, unknown> = {}) => { asked.push({ query, options }); return { groups: [], building: false }; } };
  return { asked, search: search as unknown as Search };
}

test("a person's search is asked with the interactive budget", async () => {
  const { asked, search } = recording();
  const route = searchRoutes({ search, config: {} as never }).find((r) => r.method === "GET")!;
  const answer = await (route.handle as unknown as (r: Request) => Promise<{ status: number }>)({ method: "GET", path: "/search", query: [["q", "needle"]], headers: {}, body: Buffer.from(""), viewer: member, lang: "en" } as unknown as Request);
  assert.equal(answer.status, 200);
  assert.equal(INTERACTIVE_SEARCH_BUDGET_MS, 1_200);
  assert.deepEqual(asked.map((a) => a.options.budgetMs), [1_200]);
});

test("a peer's search takes the budget it asks within 500 ms..15 s, 5 s when it names none", async () => {
  const { asked, search } = recording();
  for (const budgetMs of [undefined, 1_200, 100, 99_999, 0, -3, "9", Number.NaN]) {
    await searchForPeer({ search, link: () => undefined }, { query: "needle", ...(budgetMs === undefined ? {} : { budgetMs }) }, "W", "W");
  }
  assert.deepEqual(asked.map((a) => a.options.budgetMs), [PEER_BUDGET_MS, 1_200, 500, 15_000, 5_000, 5_000, 5_000, 5_000]);
});

test("an agent's search gives each station a second less than it waits: 5 s fanned out, 15 s to one", async () => {
  assert.deepEqual([searchBudgetMs(6_000), searchBudgetMs(20_000), searchBudgetMs(1_500), searchBudgetMs(60_000)], [5_000, 15_000, 1_000, 15_000]);
  const { asked, search } = recording();
  const requests: Record<string, unknown>[] = [];
  const deps: SearchDeps = {
    search,
    readSkill: () => "",
    workspaceOf: () => ({ workspace: "W", home: true }),
    link: () => undefined,
    stations: async () => [{ id: "here", name: "orchard", here: true }, { id: "far", name: "cedar", here: false }],
    ask: async (_station, request) => { requests.push(request); return { groups: [] }; },
  };
  const tool = searchTools(deps).find((t) => t.name === "search")!;
  await tool.run("session", { query: "needle", kinds: ["chat"] });
  await tool.run("session", { query: "needle", kinds: ["chat"], station: "cedar" });
  await tool.run("session", { query: "needle", kinds: ["chat"], station: "orchard" });
  assert.deepEqual(requests.map((r) => r.budgetMs), [5_000, 15_000]);
  assert.deepEqual(asked.map((a) => a.options.budgetMs), [5_000, 15_000]);
});

test("the budget is told to the reader with the query", async () => {
  const told: Told[] = [];
  const looker: Looker = {
    on() { return this; },
    postMessage(t) { if (t.type === "query") told.push(t); },
    terminate: async () => 0,
  };
  const data = mkdtempSync(join(tmpdir(), "search-budget-"));
  const search = new Search({ data, reference: () => looker });
  void search.query("needle", { workspace: "W", home: true, scopes: ["write"] }, { kinds: ["chat"], budgetMs: 1_200 }).catch(() => {});
  void search.query("needle", { workspace: "W", home: true, scopes: ["write"] }, { kinds: ["chat"] }).catch(() => {});
  assert.deepEqual(told.map((t) => t.budgetMs), [1_200, undefined]);
  await search.stop();
  rmSync(data, { recursive: true, force: true });
});

const binary = pionBinary();
test("the reader given time enough answers with a budget what it answers without", { skip: readerSkip(binary, "the reader is not built here"), timeout: 60_000 }, async () => {
  const data = mkdtempSync(join(tmpdir(), "search-budget-reader-"));
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  // Each chat its own time: chats made in the same millisecond tie, and the order of a tie is the order read.
  for (const [i, key] of ["a", "b", "c"].entries()) {
    store.insertSession({ key, connect: "ember", runtime: "claude", profile: "cc", workspace: `/w/${key}`, token: key, createdAt: 1, lastActiveAt: 1, ws: "W" } as Parameters<Store["insertSession"]>[0]);
    const thread = store.openThreadOf("ember", "ember", key, null, "lin@example.com", key).id;
    store.joinThread(thread, key, "ember");
    store.db.prepare("UPDATE threads SET title = ?, created_at = ? WHERE id = ?").run(`needle ${key}`, (i + 1) * 1_000, thread);
  }
  const search = new Search({ data });
  try {
    const asker = { workspace: "W", home: false, scopes: ["write"] };
    for (const options of [{ kinds: ["chat"] }, { kinds: ["chat", "message", "job"], limit: 1 }]) {
      const plain = await search.query("needle", asker, options);
      const timed = await search.query("needle", asker, { ...options, budgetMs: 60_000 });
      assert.deepEqual(timed, plain);
      assert.ok(plain.groups.length > 0);
    }
  } finally {
    await search.stop();
    store.close();
    rmSync(data, { recursive: true, force: true });
  }
});

test("the machine's files are looked for within the search's budget", async () => {
  let at = 0;
  const asked: (number | undefined)[] = [];
  const files = new FileSearch({
    protect: () => [], roots: () => [], personal: () => false, home: "/home/lin", now: () => at,
    spotlight: async (_q, _within, _most, _signal, ms) => { asked.push(ms); return []; },
  });
  const asker = { workspace: "W", home: true, scopes: ["write"] };
  await files.query(["needle"], asker, 5, 1_200);
  assert.deepEqual([...new Set(asked)], [1_200], "Spotlight within the budget");
  asked.length = 0;
  await files.query(["other"], asker, 5);
  assert.deepEqual([...new Set(asked)], [3_000], "no budget: Spotlight's own 3 s");
  asked.length = 0;
  // Its budget spent before its turn came: nothing looked for.
  const late = files.query(["late"], asker, 5, 1_200);
  at = 5_000;
  assert.equal(await late, null);
  assert.deepEqual(asked, []);
});

test("a caller's budget cuts its own wait on a shared file search, the Helper's and the files' looked at", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "search-budget-files-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(home, "needle.md"), "x");
  mkdirSync(join(home, "Documents"));
  let at = 0;
  let release: (paths: string[]) => void = () => {};
  const slow = new Promise<string[]>((resolve) => { release = resolve; });
  const asker = { workspace: "W", home: true, scopes: ["write"] };
  // One asked with 5 s, the same asked again with 1 ms: the second answers on its own budget, the first still gets its files.
  const shared = new FileSearch({ protect: () => [], roots: () => [], personal: () => false, home, now: () => at, spotlight: (q) => (q.includes("needle") && !q.includes("kMDItemTextContent") ? slow : Promise.resolve([])) });
  const first = shared.query(["needle"], asker, 5, 5_000);
  assert.equal(await shared.query(["needle"], asker, 5, 1), null);
  release([join(home, "needle.md")]);
  assert.deepEqual((await first)?.hits.map((h) => h.title), ["needle.md"]);
  // The Helper never answering is waited for only what is left of the budget.
  const helper = { granted: (tops: string[]) => tops.filter((d) => d.endsWith("Documents")), search: () => new Promise<string[]>(() => {}) };
  const withHelper = new FileSearch({ protect: () => [], roots: () => [], personal: () => false, home, now: () => at, helper, spotlight: async (q) => (q.includes("kMDItemTextContent") ? [] : [join(home, "needle.md")]) });
  at = 0;
  const helped = withHelper.query(["needle"], asker, 5, 5_000);
  at = 4_999;
  assert.deepEqual((await helped)?.hits.map((h) => h.title), ["needle.md"]);
  // Spotlight answering as the budget is spent: its files are not looked at.
  at = 0;
  const late = new FileSearch({ protect: () => [], roots: () => [], personal: () => false, home, now: () => at, spotlight: async () => { at = 6_000; return [join(home, "needle.md")]; } });
  assert.equal(await late.query(["needle"], asker, 5, 5_000), null);
});
