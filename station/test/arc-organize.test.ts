// The one-step tidy's routes (api/routes/projects.ts): many chats classified at once (`POST /threads/batch-classify`)
// and a model's folder plan (`POST /projects/organize-plan`), kept only as far as it names what it was asked
// (projects/organize.ts `sanitizePlan`). The Pion twins are host_sessions/src/projects_organize_test.pion.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { readOnlyMay } from "../src/api/admin.ts";
import { routes as projectRoutes } from "../src/api/routes/projects.ts";
import type { Request } from "../src/api/request.ts";
import { readProjectsInfo, updateProjectInfo } from "../src/projects/info.ts";
import { ORGANIZE_INSTRUCTIONS, organizeInputOf, organizeModelInput, sanitizePlan, type OrganizeInput } from "../src/projects/organize.ts";
import { hubConfig } from "../src/sessions/config.ts";
import { archiveBy, newSession } from "../src/sessions/lifecycle.ts";
import { OrganizeError, orderOrganizeCandidates, organizeMembers, planOrganize } from "../src/sessions/organize.ts";
import { Rig, settle } from "./hub-fakes.ts";

const ws = "ws-1";
const other = "ws-2";

const withModels = (r: Rig) => {
  r.raw.profiles = [{ id: "cc", runtime: "claude", home: "homes/cc", models: ["claude-opus-4-6"] }];
  r.config = hubConfig(r.raw, r.dir);
  return r;
};

function makeReq(method: string, path: string, body: unknown): Request {
  const raw = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body), "utf8");
  return {
    method, path, query: [], headers: {}, body: raw,
    viewer: { sub: "u1", email: "a@example.com", name: "Alice", role: "member", workspace: ws, device: "d1", home: true },
    lang: "en",
  } as unknown as Request;
}

async function rig() {
  const f = withModels(new Rig({ link: true, workspaces: [ws, other], projectsOn: () => true }));
  const told: (string | null)[] = [];
  const routes = projectRoutes({ store: f.hub.store, agents: { hub: f.hub } as any, data: f.dir, events: { projectsChanged: (w: string | null) => told.push(w) } } as any, { home: () => ws } as any);
  const call = async (method: string, path: string, body: unknown): Promise<{ status: number; body: any }> => {
    const [bare, query] = path.split("?");
    for (const r of routes) {
      if (r.method !== method) continue;
      const m = r.pattern.exec(bare!);
      if (m) {
        const req = makeReq(method, bare!, body);
        (req as any).query = query === undefined ? [] : query.split("&").map((kv) => kv.split("=") as [string, string]);
        const a = (await r.handle(req, m.slice(1))) as { status: number; body: Buffer | string };
        return { status: a.status, body: JSON.parse(String(a.body)) };
      }
    }
    throw new Error(`no route for ${method} ${path}`);
  };
  return { f, call, told };
}

const INPUT: OrganizeInput = {
  folders: [{ name: "Ops", note: "Deploys" }, { name: "Docs" }],
  chats: [
    { station: "s1", thread: 1, title: "Fix deploy script" },
    { station: "s1", thread: 2, title: "Write the API guide", snippet: "the guide" },
    { station: "s2", thread: 1, title: "Billing bug", tags: ["bug"] },
    { station: "s2", thread: 2, title: "Billing refund flow" },
    { station: "s2", thread: 3, title: "hi" },
  ],
};

test("sanitizePlan: groups into folders given and new, a model's made-up chats, names and empty folders dropped", () => {
  const raw = "```json\n" + JSON.stringify({
    newFolders: [
      { name: " Billing ", note: "x".repeat(600) },
      { name: "Empty", note: "nobody goes here" },
      { name: "Ops", note: "already there" },
      { name: "a,b" },
      { name: "Billing" },
    ],
    moves: [
      { station: "s1", thread: 1, project: "Ops" },
      { station: "s1", thread: 2, project: "Docs" },
      { station: "s2", thread: 1, project: "Billing" },
      { station: "s2", thread: 2, project: " Billing" },
      { station: "s2", thread: 2, project: "Ops" },
      { station: "s9", thread: 1, project: "Ops" },
      { station: "s2", thread: 3, project: "Nowhere" },
      { station: "s2", thread: "3", project: "Ops" },
    ],
  }) + "\n```";
  const plan = sanitizePlan(raw, INPUT)!;
  assert.deepEqual(plan.newFolders, [{ name: "Billing", note: "x".repeat(500) }]);
  assert.deepEqual(plan.moves, [
    { station: "s1", thread: 1, project: "Ops" },
    { station: "s1", thread: 2, project: "Docs" },
    { station: "s2", thread: 1, project: "Billing" },
    { station: "s2", thread: 2, project: "Billing" },
  ]);
  assert.equal(sanitizePlan("no plan here", INPUT), null);
  assert.deepEqual(sanitizePlan('Here: {"moves":[{"station":"s1","thread":1,"project":"Ops"}]} done', INPUT), { newFolders: [], moves: [{ station: "s1", thread: 1, project: "Ops" }] });
  const many = sanitizePlan(JSON.stringify({ newFolders: Array.from({ length: 20 }, (_, i) => ({ name: `F${i}` })), moves: Array.from({ length: 20 }, (_, i) => ({ station: "s1", thread: 1, project: `F${i}` })) }), INPUT)!;
  assert.deepEqual(many, { newFolders: [{ name: "F0" }], moves: [{ station: "s1", thread: 1, project: "F0" }] });
  assert.equal(organizeModelInput({ folders: [{ name: "A" }], chats: [{ station: "s", thread: 1, title: "t".repeat(250) }] }), `{"folders":[{"name":"A"}],"chats":[{"station":"s","thread":1,"title":"${"t".repeat(200)}"}]}`);
});

test("planOrganize: the decision model's chat completions asked first, its plan kept as sanitized", async () => {
  let asked: any = null;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      asked = JSON.parse(body);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ newFolders: [{ name: "Billing", note: "Money matters." }], moves: [{ station: "s2", thread: 1, project: "Billing" }, { station: "s2", thread: 2, project: "Billing" }, { station: "s1", thread: 1, project: "Ops" }, { station: "x", thread: 7, project: "Ops" }] }) } }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as any).port;
  try {
    const hub: any = {
      station: () => "s1",
      homeWorkspace: () => ws,
      store: { threadSessions: () => [], getSession: () => null, latestLiveSessions: () => [] },
      firstDecisionModel: () => "qwen-flash",
      decisionTransport: () => ({ provider: "chat_logprobs", endpoint: `http://127.0.0.1:${port}/v1/chat/completions`, apiKey: "k", model: "qwen-flash", sessionHeader: false, threshold: 0.85 }),
    };
    const plan = await planOrganize(hub, ws, { workspace: ws, home: true }, INPUT);
    assert.deepEqual(plan, {
      newFolders: [{ name: "Billing", note: "Money matters." }],
      moves: [{ station: "s2", thread: 1, project: "Billing" }, { station: "s2", thread: 2, project: "Billing" }, { station: "s1", thread: 1, project: "Ops" }],
    });
    assert.equal(asked.model, "qwen-flash");
    assert.equal(asked.max_tokens, 8192);
    assert.equal(asked.thinking, undefined);
    assert.equal(asked.messages[0].content, ORGANIZE_INSTRUCTIONS);
    assert.equal(asked.messages[1].content, organizeModelInput(INPUT));
    // DeepSeek reasoning models disable thinking so JSON answers are not starved inside max_tokens.
    const deepseekHub: any = {
      ...hub,
      firstDecisionModel: () => "deepseek-flash",
      decisionTransport: () => ({ provider: "chat_logprobs", endpoint: `http://127.0.0.1:${port}/v1/chat/completions`, apiKey: "k", model: "deepseek-flash", sessionHeader: false, threshold: 0.85 }),
    };
    const dsPlan = await planOrganize(deepseekHub, ws, { workspace: ws, home: true }, INPUT);
    assert.equal(dsPlan.moves.length, 3);
    assert.equal(asked.model, "deepseek-flash");
    assert.equal(asked.max_tokens, 8192);
    assert.deepEqual(asked.thinking, { type: "disabled" });
    // (a decision model of Jev's speaks no chat completions, and no helper: none to ask)
    const none: any = { ...hub, decisionTransport: () => ({ provider: "jev", endpoint: "https://example.com/v1/systemone", apiKey: "k", model: "jev", sessionHeader: false, threshold: 0.85 }) };
    await assert.rejects(planOrganize(none, ws, { workspace: ws, home: true }, INPUT), (e: unknown) => e instanceof OrganizeError && e.status === 503);
  } finally {
    server.close();
  }
});

test("POST /projects/organize-plan: refused 503 with its code where no model can plan; bad bodies 400; members alone", async () => {
  const { f, call } = await rig();
  try {
    const none = await call("POST", "/projects/organize-plan", { folders: [], chats: [{ station: "s1", thread: 1, title: "t" }] });
    assert.equal(none.status, 503);
    assert.deepEqual(none.body.errorCode, { key: "station.refused.project.noOrganizeModel" });
    assert.equal((await call("POST", "/projects/organize-plan", { chats: "x" })).status, 400);
    assert.equal((await call("POST", "/projects/organize-plan", { chats: Array.from({ length: 121 }, (_, i) => ({ station: "s", thread: i + 1, title: "t" })) })).status, 400);
    assert.equal(readOnlyMay({ method: "POST", path: "/projects/organize-plan" }), false);
    assert.equal(readOnlyMay({ method: "POST", path: "/threads/batch-classify" }), false);
  } finally {
    await f.close();
  }
});

test("POST /threads/batch-classify: one transaction, each chat locked as a person set it, folders registered once", async () => {
  const { f, call, told } = await rig();
  try {
    const [, a] = await newSession(f.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "a@example.com", ws });
    const [, b] = await newSession(f.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "a@example.com", ws });
    await settle();
    const res = await call("POST", "/threads/batch-classify", {
      items: [
        { thread: a.id, project: "Billing" },
        { thread: b.id, project: "Billing", tags: ["bug"] },
        { thread: 999999, project: "Billing" },
        { thread: a.id + b.id + 1000, project: "a,b" },
      ],
    });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.results, [
      { thread: a.id, ok: true, changed: true, projectRev: 1 },
      { thread: b.id, ok: true, changed: true, projectRev: 1 },
      { thread: 999999, ok: false, error: "unknown thread 999999" },
      { thread: a.id + b.id + 1000, ok: false, error: "project name must not contain control characters or commas" },
    ]);
    assert.equal(f.store.getThread(a.id)!.project, "Billing");
    assert.equal(f.store.getThread(a.id)!.projectLocked, true);
    assert.deepEqual(f.store.getThread(b.id)!.tags, ["bug"]);
    assert.ok("Billing" in (await readProjectsInfo(f.hub.config().agentHome, ws, ws)).projects);
    assert.deepEqual(told, [ws]);
    const again = await call("POST", "/threads/batch-classify", { items: [{ thread: a.id, project: "Billing" }, { thread: b.id, project: null }] });
    assert.deepEqual(again.body.results, [{ thread: a.id, ok: true, changed: false, projectRev: 1 }, { thread: b.id, ok: true, changed: true, projectRev: 2 }]);
    assert.equal(f.store.getThread(b.id)!.project, undefined);
    assert.deepEqual(told, [ws]);
    assert.equal((await call("POST", "/threads/batch-classify", { items: Array.from({ length: 501 }, () => ({ thread: 1 })) })).status, 400);
    assert.equal((await call("POST", "/threads/batch-classify", { items: [{ thread: "1" }] })).status, 400);
  } finally {
    await f.close();
  }
});

test("POST /threads/batch-classify: a chat of another workspace is none here, never written; `locked` kept as given", async () => {
  const { f, call } = await rig();
  try {
    const [, mine] = await newSession(f.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "a@example.com", ws });
    const [, theirs] = await newSession(f.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "b@example.com", ws: other });
    await settle();
    const res = await call("POST", "/threads/batch-classify", {
      items: [
        { thread: mine.id, project: "Billing", locked: false },
        { thread: theirs.id, project: "Billing" },
        { thread: mine.id + theirs.id + 1000, project: "Billing", locked: "no" },
      ],
    });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.results, [
      { thread: mine.id, ok: true, changed: true, projectRev: 1 },
      { thread: theirs.id, ok: false, error: `unknown thread ${theirs.id}` },
      { thread: mine.id + theirs.id + 1000, ok: false, error: "locked must be a boolean" },
    ]);
    assert.deepEqual(res.body.appliedItems, [{ thread: mine.id, project: "Billing", locked: false, prevProject: "", prevLocked: false }]);
    assert.equal(f.store.getThread(theirs.id)!.project, undefined, "another workspace's chat is not written");
    assert.notEqual(f.store.getThread(mine.id)!.projectLocked, true, "kept unlocked as asked");
    const back = await call("POST", "/threads/batch-classify", { items: [{ thread: mine.id, project: "" }, { thread: mine.id, project: "Ops" }] });
    assert.deepEqual(back.body.appliedItems, [{ thread: mine.id, project: "", locked: false, prevProject: "Billing", prevLocked: false }, { thread: mine.id, project: "Ops", locked: true, prevProject: "", prevLocked: false }]);
    // (asked only where it still is: one moved since by another is left as it is)
    const raced = await call("POST", "/threads/batch-classify", { items: [{ thread: mine.id, project: "Docs", expectProject: "" }, { thread: mine.id, project: "", locked: false, expectProject: "Ops" }, { thread: mine.id, expectProject: 3 }] });
    assert.deepEqual(raced.body.results, [
      { thread: mine.id, ok: false, error: `thread ${mine.id} is in another project now`, skipped: true },
      { thread: mine.id, ok: true, changed: true, projectRev: 4 },
      { thread: mine.id, ok: false, error: "expectProject must be a string" },
    ]);
    assert.deepEqual(raced.body.appliedItems, [{ thread: mine.id, project: "", locked: false, prevProject: "Ops", prevLocked: true }]);
    assert.notEqual(f.store.getThread(mine.id)!.projectLocked, true, "back in none, unlocked as before");
  } finally {
    await f.close();
  }
});

test("organizeMembers: the chats' sessions and the latest ones of the viewer's workspace alone", async () => {
  const { f } = await rig();
  try {
    const [, mine] = await newSession(f.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "a@example.com", ws });
    const [, theirs] = await newSession(f.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "b@example.com", ws: other });
    await settle();
    const me = f.hub.station() ?? "";
    const viewer = { workspace: ws, home: true };
    const theirsOnly = { folders: [], chats: [{ station: me, thread: theirs.id, title: "t" }] };
    const keys = organizeMembers(f.hub, ws, viewer, theirsOnly).map((r) => r.ws ?? ws);
    assert.ok(keys.length > 0 && keys.every((w) => w === ws), "another workspace's chat lends none of its sessions");
    const both = organizeMembers(f.hub, ws, viewer, { folders: [], chats: [{ station: me, thread: theirs.id, title: "t" }, { station: me, thread: mine.id, title: "m" }] });
    assert.deepEqual(both.map((r) => r.ws ?? ws), both.map(() => ws));
    assert.deepEqual(organizeMembers(f.hub, other, { workspace: other, home: false }, theirsOnly).map((r) => r.ws), [other]);
  } finally {
    await f.close();
  }
});

test("POST /projects/info: a folder kept is never written over (409); one not there made (200); PUT edits as ever", async () => {
  const { f, call } = await rig();
  try {
    assert.equal((await call("PUT", "/projects/info", { name: "Ops", note: "Deploy with care." })).status, 200);
    const again = await call("POST", "/projects/info", { name: "Ops", note: "something else" });
    assert.equal(again.status, 409);
    assert.deepEqual(again.body, { error: "project Ops already exists", code: "project_already_exists", alreadyExists: true });
    assert.equal((await readProjectsInfo(f.hub.config().agentHome, ws, ws)).projects.Ops!.note, "Deploy with care.");
    const made = await call("POST", "/projects/info", { name: "Billing", note: "Money." });
    assert.equal(made.status, 200);
    assert.equal(made.body.ok, true);
    assert.equal(made.body.created, true);
    assert.equal(made.body.projects.Billing.note, "Money.");
    assert.equal(typeof made.body.updatedAt, "number");
    assert.equal(made.body.updatedAt, made.body.projects.Billing.updatedAt);
    // (let go of only as it was made: once edited since, by another device, it is kept)
    const edited = await call("PUT", "/projects/info", { name: "Billing", note: "Edited by another." });
    const editedAt = edited.body.projects.Billing.updatedAt;
    assert.notEqual(editedAt, made.body.updatedAt);
    const stale = await call("DELETE", `/projects/Billing?onlyIfEmpty=true&ifUpdatedAt=${made.body.updatedAt}`, undefined);
    assert.equal(stale.status, 409);
    assert.deepEqual(stale.body, { error: "project Billing was modified", code: "project_modified", modified: true });
    assert.equal((await readProjectsInfo(f.hub.config().agentHome, ws, ws)).projects.Billing!.note, "Edited by another.");
    assert.equal((await call("DELETE", "/projects/Billing?ifUpdatedAt=x", undefined)).status, 400);
    assert.equal((await call("DELETE", "/projects/Billing", { ifUpdatedAt: "1" })).status, 400);
    assert.equal((await call("DELETE", `/projects/Billing?onlyIfEmpty=true&ifUpdatedAt=${editedAt}`, undefined)).status, 200);
    assert.equal((await call("DELETE", `/projects/Gone?ifUpdatedAt=${editedAt}`, undefined)).status, 200, "one not there: as ever");
    assert.equal((await call("POST", "/projects/info", { note: "x" })).status, 400);
    assert.equal((await call("POST", "/projects/info", { name: "Ops", delete: true })).status, 409, "POST never lets one go");
    assert.equal((await call("PUT", "/projects/info", { name: "Ops", note: "Edited." })).status, 200);
    assert.equal((await readProjectsInfo(f.hub.config().agentHome, ws, ws)).projects.Ops!.note, "Edited.");
    assert.equal(readOnlyMay({ method: "POST", path: "/projects/info" }), false);
  } finally {
    await f.close();
  }
});

test("DELETE /projects/:name `onlyIfEmpty`: refused 409 while a chat of the workspace, archived too, is in it; taken out once none is", async () => {
  const { f, call } = await rig();
  try {
    const [s, a] = await newSession(f.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "a@example.com", ws });
    await settle();
    await call("POST", "/threads/batch-classify", { items: [{ thread: a.id, project: "Ops" }] });
    await settle();
    const full = await call("DELETE", "/projects/Ops?onlyIfEmpty=true", undefined);
    assert.equal(full.status, 409);
    assert.deepEqual(full.body, { error: "project Ops still has chats", code: "project_not_empty", notEmpty: true });
    assert.ok("Ops" in (await readProjectsInfo(f.hub.config().agentHome, ws, ws)).projects);
    assert.equal((await call("DELETE", "/projects/Ops", { onlyIfEmpty: true })).status, 409, "the body's asks so too");
    // (an archived chat in it keeps it too: unarchived, it would come back to none)
    archiveBy(f.hub, s, true, "manual");
    await settle();
    assert.equal((await call("DELETE", "/projects/Ops?onlyIfEmpty=true", undefined)).status, 409, "an archived chat keeps it");
    await call("POST", "/threads/batch-classify", { items: [{ thread: a.id, project: null }] });
    await settle();
    const gone = await call("DELETE", "/projects/Ops?onlyIfEmpty=true", undefined);
    assert.equal(gone.status, 200);
    assert.ok(!("Ops" in gone.body.projects));
    assert.equal(readOnlyMay({ method: "DELETE", path: "/projects/Ops" }), false);
  } finally {
    await f.close();
  }
});

test("DELETE /projects/:name `ifUpdatedAt` is judged under the file's lock: an edit written first, as by another device, keeps it", async () => {
  const { f, call } = await rig();
  try {
    const made = await call("POST", "/projects/info", { name: "Billing", note: "Money." });
    const madeAt = made.body.updatedAt as number;
    // (the edit asks the lock first; the delete, asked meanwhile, reads what the edit wrote)
    const editing = updateProjectInfo(f.hub.config().agentHome, ws, ws, { name: "Billing", note: "Edited meanwhile.", now: madeAt + 500 });
    const deleting = call("DELETE", `/projects/Billing?onlyIfEmpty=true&ifUpdatedAt=${madeAt}`, undefined);
    const [, gone] = await Promise.all([editing, deleting]);
    assert.equal(gone.status, 409);
    assert.equal(gone.body.code, "project_modified");
    assert.equal((await readProjectsInfo(f.hub.config().agentHome, ws, ws)).projects.Billing!.note, "Edited meanwhile.");
  } finally {
    await f.close();
  }
});

test("DELETE /projects/:name `onlyIfEmpty`: a thread of the home workspace with no session in it keeps it; another workspace sees none of it", async () => {
  const { f, call } = await rig();
  try {
    f.store.db.exec("INSERT INTO threads(id,surface,channel,thread_ts,created_at,project) VALUES(9001,'chat','CHAT','9001',1,'Lone')");
    assert.equal((await call("POST", "/projects/info", { name: "Lone", note: "Keep." })).status, 200);
    const kept = await call("DELETE", "/projects/Lone?onlyIfEmpty=true", undefined);
    assert.equal(kept.status, 409);
    assert.equal(kept.body.code, "project_not_empty");
    assert.equal((await readProjectsInfo(f.hub.config().agentHome, ws, ws)).projects.Lone!.note, "Keep.");
    assert.equal(f.store.hasLocalProject(other, "Lone", ws), false, "another workspace sees none of it");
    assert.equal(f.store.hasLocalProject(ws, "Lone", ws), true);
  } finally {
    await f.close();
  }
});

test("DELETE /projects/:name `onlyIfEmpty` asks again as its file is put in place: a chat a batch puts in it while it waits for the file keeps it", async () => {
  const { f, call } = await rig();
  try {
    const [, a] = await newSession(f.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "a@example.com", ws });
    await settle();
    const made = await call("POST", "/projects/info", { name: "F", note: "Prompt." });
    const home = f.hub.config().agentHome;
    // (the file held by a write first; the delete, asked meanwhile while F is empty, waits for it)
    const holding = updateProjectInfo(home, ws, ws, { name: "Other", note: "x", now: (made.body.updatedAt as number) + 1 });
    const deleting = call("DELETE", `/projects/F?onlyIfEmpty=true&ifUpdatedAt=${made.body.updatedAt}`, undefined);
    // (a batch puts a chat in F before the delete has the file)
    const moving = call("POST", "/threads/batch-classify", { items: [{ thread: a.id, project: "F" }] });
    const [, gone, moved] = await Promise.all([holding, deleting, moving]);
    assert.equal(moved.status, 200);
    assert.equal(gone.status, 409);
    assert.equal(gone.body.code, "project_not_empty");
    assert.equal((await readProjectsInfo(home, ws, ws)).projects.F!.note, "Prompt.");
  } finally {
    await f.close();
  }
});

test("personal organize input keeps tags but excludes folder context", () => {
  const chat = { station: "s", thread: 3, title: "Guide", snippet: "Draft" };
  const input = organizeInputOf({ folders: [{ name: "Docs", note: "private", prompt: "private", refs: ["private"] }], chats: [{ ...chat, tags: ["ui"] }] }, true);
  assert.deepEqual(input, { folders: [{ name: "Docs" }], chats: [{ ...chat, tags: ["ui"] }] });
});

test("orderOrganizeCandidates: api completions stay first and CLI runtimes interleave across profiles", () => {
  const mk = (id: string, runtime: "claude" | "codex" | "agy" | "api") => ({ profile: { id }, runtime }) as any;
  const ordered = orderOrganizeCandidates([
    mk("c1", "claude"),
    mk("x1", "codex"),
    mk("x2", "codex"),
    mk("a1", "agy"),
    mk("api1", "api"),
  ]);
  assert.deepEqual(ordered.map((c) => `${c.profile.id}:${c.runtime}`), [
    "api1:api",
    "c1:claude",
    "x1:codex",
    "a1:agy",
    "x2:codex",
  ]);
});
