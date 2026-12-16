// Folders of the Arc sidebar: an empty folder made with a name alone, a folder's prompt (projects/folder.ts) said to its
// chats' agents as their process opens and, once changed or moved, in the head of the next message, and a chat opened
// in a folder kept there from agents. The Pion twins are host_sessions/src/projects_folder_test.pion.
import assert from "node:assert/strict";
import { test } from "node:test";
import { routes as projectRoutes } from "../src/api/routes/projects.ts";
import type { Request } from "../src/api/request.ts";
import { folderAttr, folderContextDelta, folderHash, folderInstructions } from "../src/projects/folder.ts";
import { MAX_PROJECT_NOTE, readProjectsInfo, updateProjectInfo } from "../src/projects/info.ts";
import { handedWithChoices, openOptions } from "../src/sessions/actor.ts";
import { hubConfig } from "../src/sessions/config.ts";
import { newSession } from "../src/sessions/lifecycle.ts";
import { formatFolderContextDelta, type ProjectsToldState, sessionFolderInstructions } from "../src/sessions/projects.ts";
import { Rig, settle } from "./hub-fakes.ts";

const ws = "ws-1";

const withModels = (r: Rig) => {
  r.raw.profiles = [{ id: "cc", runtime: "claude", home: "homes/cc", models: ["claude-opus-4-6"] }];
  r.config = hubConfig(r.raw, r.dir);
  return r;
};

function makeReq(method: string, path: string, body: unknown): Request {
  const raw = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body), "utf8");
  return {
    method,
    path,
    query: [],
    headers: {},
    body: raw,
    viewer: { sub: "u1", email: "a@example.com", name: "Alice", role: "member", workspace: ws, device: "d1", home: true },
    lang: "en",
  } as unknown as Request;
}

type Reply = { status: number; body: Buffer | string };

async function rig() {
  const f = withModels(new Rig({ link: true, workspaces: [ws], projectsOn: () => true }));
  const told: (string | null)[] = [];
  const routes = projectRoutes({ store: f.hub.store, agents: { hub: f.hub } as any, data: f.dir, events: { projectsChanged: (w: string | null) => told.push(w) } } as any);
  const call = async (method: string, path: string, body: unknown): Promise<Reply> => {
    const req = makeReq(method, path, body);
    for (const r of routes) {
      if (r.method !== method) continue;
      const m = r.pattern.exec(path);
      if (m) return (await r.handle(req, m.slice(1))) as Reply;
    }
    throw new Error(`no route for ${method} ${path}`);
  };
  return { f, call, told };
}

// One vector both stations hold byte for byte (projects_folder_test.pion).
const VECTOR = [
  'This chat belongs to the folder "A & <b> "q"". Follow its context and instructions below (priority: current user turn > preset instructions > folder instructions > global MEMORY.md):',
  '<folder-instructions name="A &amp; &lt;b&gt; &quot;q&quot;">',
  "Use pnpm.\nNever push.",
  "References:",
  "- https://example.com/spec",
  "- AFK-surf/monoid",
  "</folder-instructions>",
].join("\n");

test("folderInstructions: nothing for a folder with no note and no refs, the same bytes as the Pion station's otherwise", () => {
  assert.equal(folderInstructions("p", undefined, undefined), "");
  assert.equal(folderInstructions("p", "", []), "");
  assert.equal(folderInstructions("", "note", ["r"]), "");
  assert.equal(folderAttr('a&"<>'), "a&amp;&quot;&lt;&gt;");
  assert.equal(folderInstructions('A & <b> "q"', "Use pnpm.\nNever push.", ["https://example.com/spec", "AFK-surf/monoid"]), VECTOR);
  assert.equal(
    folderInstructions("Ops", undefined, ["r1"]),
    'This chat belongs to the folder "Ops". Follow its context and instructions below (priority: current user turn > preset instructions > folder instructions > global MEMORY.md):\n<folder-instructions name="Ops">\nReferences:\n- r1\n</folder-instructions>',
  );
  assert.equal(folderHash(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
});

test("folderContextDelta: first look is taken as told, a change said once, leaving a prompted folder said as none", () => {
  const first = folderContextDelta(undefined, "A", "PA");
  assert.deepEqual(first, { text: "", now: { name: "A", hash: folderHash("PA") } });
  assert.equal(folderContextDelta(first!.now, "A", "PA"), null);
  const moved = folderContextDelta(first!.now, "B", "PB");
  assert.equal(moved!.text, '<folder-context-changed folder="B">\nPB\n</folder-context-changed>');
  const edited = folderContextDelta(moved!.now, "B", "PB2");
  assert.equal(edited!.text, '<folder-context-changed folder="B">\nPB2\n</folder-context-changed>');
  const out = folderContextDelta(edited!.now, "", "");
  assert.equal(out!.text, '<folder-context-changed folder="" />');
  // (from no prompt to another folder with none: nothing said, what is now remembered)
  const quiet = folderContextDelta(out!.now, "C", "");
  assert.deepEqual(quiet, { text: "", now: { name: "C", hash: folderHash("") } });
});

test("PUT /projects/info with a name alone makes an empty folder and tells projects; a note may hold 4000 characters", async () => {
  const { f, call, told } = await rig();
  try {
    assert.equal(MAX_PROJECT_NOTE, 4000);
    const made = await call("PUT", "/projects/info", { name: "Empty" });
    assert.equal(made.status, 200);
    assert.deepEqual(Object.keys(JSON.parse(String(made.body)).projects.Empty), ["updatedAt"]);
    assert.deepEqual(told, [ws]);
    const doc = await readProjectsInfo(f.hub.config().agentHome, ws, ws);
    assert.ok("Empty" in doc.projects);
    assert.equal(f.hub.store.workspaceProjectNames(ws, ws, 200).projects.length, 0);
    const long = await call("PUT", "/projects/info", { name: "Long", note: "n".repeat(4000) });
    assert.equal(long.status, 200);
    assert.equal(JSON.parse(String(long.body)).projects.Long.note.length, 4000);
    const over = await call("PUT", "/projects/info", { name: "Long", note: "n".repeat(4001) });
    assert.equal(over.status, 400);
  } finally {
    await f.close();
  }
});

test("POST /sessions with a project keeps the chat there from agents; with none it stays open to them", async () => {
  const { f } = await rig();
  try {
    const [, named] = await newSession(f.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "a@example.com", ws, project: "Ops" });
    assert.equal(named.project, "Ops");
    assert.equal(named.projectLocked, true);
    assert.throws(() => f.hub.store.setThreadClassification(named.id, { project: "Elsewhere" }), /locked by a member/);
    const [, none] = await newSession(f.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "a@example.com", ws });
    assert.notEqual(none.projectLocked, true);
    const [, cleared] = await newSession(f.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "a@example.com", ws, project: null });
    assert.notEqual(cleared.projectLocked, true);
  } finally {
    await f.close();
  }
});

test("a chat's folder prompt: read for its process, then told once as the chat moves or the prompt changes", async () => {
  const { f } = await rig();
  try {
    const home = f.hub.config().agentHome;
    await updateProjectInfo(home, ws, ws, { name: "Ops", note: "Deploy with care.", now: 1000 });
    await updateProjectInfo(home, ws, ws, { name: "Docs", refs: ["https://example.com/style"], now: 1001 });
    await updateProjectInfo(home, ws, ws, { name: "Bare", now: 1002 });
    const [session, thread] = await newSession(f.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "a@example.com", ws, project: "Ops" });
    await settle();
    const opened = await sessionFolderInstructions(f.hub, session);
    assert.deepEqual(opened, { name: "Ops", text: folderInstructions("Ops", "Deploy with care.", undefined) });

    const toldMap = new Map<string, ProjectsToldState>();
    const deps: any = { store: f.store, chat: () => undefined, projectsOn: () => true, untoldFolder: (key: string) => formatFolderContextDelta(f.hub, key, toldMap) };
    // Its first message: the process opened with the prompt, nothing more said.
    const [first, mark1] = await handedWithChoices(deps, session, 1000, "hello");
    assert.equal(first, "hello");
    mark1();
    const [same] = await handedWithChoices(deps, session, 1100, "again");
    assert.equal(same, "again");

    f.store.setThreadClassification(thread.id, { project: "Docs", lock: true, force: true });
    const [moved, markMoved] = await handedWithChoices(deps, session, 1200, "moved");
    assert.equal(moved, `<folder-context-changed folder="Docs">\n${folderInstructions("Docs", undefined, ["https://example.com/style"])}\n</folder-context-changed>\n\nmoved`);
    // (not marked told, as a delivery that failed: said again)
    const [retry, markRetry] = await handedWithChoices(deps, session, 1300, "retry");
    assert.match(retry, /^<folder-context-changed folder="Docs">/);
    markRetry();
    const [quiet, markQuiet] = await handedWithChoices(deps, session, 1400, "quiet");
    assert.equal(quiet, "quiet");
    markQuiet();

    await updateProjectInfo(home, ws, ws, { name: "Docs", note: "Write plainly.", now: 2000 });
    const [edited, markEdited] = await handedWithChoices(deps, session, 1500, "edited");
    assert.match(edited, /^<folder-context-changed folder="Docs">\n.*\n<folder-instructions name="Docs">\nWrite plainly\.\nReferences:/);
    markEdited();

    f.store.setThreadClassification(thread.id, { project: "Bare", force: true });
    const [bare, markBare] = await handedWithChoices(deps, session, 1600, "bare");
    assert.equal(bare, '<folder-context-changed folder="" />\n\nbare');
    markBare();
    f.store.setThreadClassification(thread.id, { project: null, force: true });
    const [out] = await handedWithChoices(deps, session, 1700, "out");
    assert.equal(out, "out");
  } finally {
    await f.close();
  }
});

test("a chat continued in a folder of its own (`cwd`) keeps its system prompt but is told its folder's; a host-isolated one never", async () => {
  const row = { key: "chat:c-cwd", workspace: "/tmp/sf-arc-room", cwd: "/tmp/sf-arc-own", runtime: "claude", model: "claude-opus-4-6", token: "t" };
  const profile: any = { id: "cc", runtime: "claude", home: "homes/cc", models: ["claude-opus-4-6"] };
  const deps: any = {
    mcpUrl: () => "http://127.0.0.1:1/mcp",
    reposDir: () => "/tmp/sf-arc-repos",
    memoryPath: () => "/tmp/sf-arc-agent/MEMORY.md",
    folderInstructions: async () => folderInstructions("Ops", "Deploy with care.", undefined),
    hostIsolated: () => false,
  };
  assert.equal((await openOptions(row, profile, deps, "")).instructions, folderInstructions("Ops", "Deploy with care.", undefined));
  assert.equal((await openOptions(row, profile, { ...deps, extraInstructions: () => "extra" }, "")).instructions, `${folderInstructions("Ops", "Deploy with care.", undefined)}\n\nextra`);
  assert.equal((await openOptions(row, profile, { ...deps, folderInstructions: async () => "" }, "")).instructions, "", "no folder of a prompt: the prompt it began with alone");
  const isolated = (await openOptions(row, profile, { ...deps, hostIsolated: () => true }, "")).instructions;
  assert.ok(!isolated.includes("folder-instructions"), "a host-isolated chat is told no folder");
});

test("a chat's project_rev: one more each time its project is written, by one chat or many, none for the same again; said as projectRev", async () => {
  const { f, call } = await rig();
  try {
    const [, thread] = await newSession(f.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "a@example.com", ws });
    assert.equal(thread.projectRev, undefined, "never written: none said");
    const put = async (project: string) => {
      const reply = await call("PUT", `/threads/${thread.id}/classification`, { project });
      assert.equal(reply.status, 200);
      return JSON.parse(String(reply.body)) as { thread: { project?: string; projectRev?: number }; changed: boolean };
    };
    const a = await put("A");
    assert.deepEqual([a.thread.project, a.thread.projectRev, a.changed], ["A", 1, true]);
    const b = await put("B");
    assert.deepEqual([b.thread.project, b.thread.projectRev, b.changed], ["B", 2, true]);
    const same = await put("B");
    assert.deepEqual([same.thread.projectRev, same.changed], [2, false], "the same again: as it was");
    const batch = await call("POST", "/threads/batch-classify", { items: [{ thread: thread.id, project: "C" }] });
    assert.equal(batch.status, 200);
    assert.deepEqual(JSON.parse(String(batch.body)).results, [{ thread: thread.id, ok: true, changed: true, projectRev: 3 }]);
    const again = await call("POST", "/threads/batch-classify", { items: [{ thread: thread.id, project: "C" }] });
    assert.deepEqual(JSON.parse(String(again.body)).results, [{ thread: thread.id, ok: true, changed: false, projectRev: 3 }], "the same again: as it was");
    const after = f.hub.store.setThreadClassification(thread.id, {});
    assert.deepEqual([after.thread.project, after.thread.projectRev, after.changed], ["C", 3, false]);
    const c = await put("A");
    assert.deepEqual([c.thread.projectRev, c.changed], [4, true]);
  } finally {
    await f.close();
  }
});
