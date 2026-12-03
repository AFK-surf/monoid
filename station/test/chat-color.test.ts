import assert from "node:assert/strict";
import { test } from "node:test";
import { Admin } from "../src/api/admin.ts";
import { Readers } from "../src/read/pool.ts";
import { sessionInstructions } from "../src/agents/instructions.ts";
import { untold as untoldNotes } from "../src/agents/migrations.ts";
import { hubConfig } from "../src/sessions/config.ts";
import { newSession } from "../src/sessions/lifecycle.ts";
import { classifyForPeer, THREAD_CLASSIFY } from "../src/sessions/projects.ts";
import * as handover from "../src/store/handover.ts";
import { Rig, settle } from "./hub-fakes.ts";

const withModels = (r: Rig) => {
  r.raw.profiles = [
    { id: "cc", runtime: "claude", home: "homes/cc", models: ["claude-opus-4-6", "claude-sonnet-4-6"] },
  ];
  r.config = hubConfig(r.raw, r.dir);
  return r;
};

function makeReq(
  method: string,
  path: string,
  body: unknown,
  viewer: { email: string; sub: string; workspace: string; role?: string },
  headers: Record<string, string> = {},
): any {
  const raw = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body), "utf8");
  return {
    method,
    path,
    query: [],
    headers,
    body: raw,
    viewer: { email: viewer.email, sub: viewer.sub, workspace: viewer.workspace, role: viewer.role ?? "member" },
    lang: "en",
  };
}

const fakeReaders = (data: string): any => ({
  data,
  names: new Map<string, string>(),
  read: async () => "{}",
  readBytes: async () => Buffer.from("{}"),
});

test("PUT /threads/:id/color sets, clears, validates, and enforces roles even with projects disabled", async () => {
  const r = withModels(new Rig({ link: true, workspaces: ["ws-1"], projectsOn: () => false }));
  try {
    const [, thread] = await newSession(r.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "ada@example.com", ws: "ws-1" });
    await settle();

    const admin = new Admin(fakeReaders(r.dir), { store: r.store, data: r.dir, agents: { hub: r.hub, cloud: { home: () => "ws-1" } } as any });
    const member = { email: "ada@example.com", sub: "u1", workspace: "ws-1", role: "member" };

    // Set color to red
    const setRes = await admin.handle(makeReq("PUT", `/threads/${thread.id}/color`, { color: "red" }, member));
    assert.equal(setRes.status, 200);
    const setJson = JSON.parse(setRes.body.toString("utf8"));
    assert.equal(setJson.thread.color, "red");
    assert.equal(setJson.changed, true);
    assert.equal(r.store.getThread(thread.id)?.color, "red");
    assert.equal(r.store.getThread(thread.id)?.projectLocked, undefined);

    // Invalid color rejected with 400
    const badRes = await admin.handle(makeReq("PUT", `/threads/${thread.id}/color`, { color: "magenta" }, member));
    assert.equal(badRes.status, 400);
    assert.equal(r.store.getThread(thread.id)?.color, "red");

    // Viewer role forbidden
    const viewerRes = await admin.handle(makeReq("PUT", `/threads/${thread.id}/color`, { color: "blue" }, { ...member, role: "viewer" }));
    assert.equal(viewerRes.status, 403);
    assert.equal(r.store.getThread(thread.id)?.color, "red");

    // Clear with null
    const clrRes = await admin.handle(makeReq("PUT", `/threads/${thread.id}/color`, { color: null }, member));
    assert.equal(clrRes.status, 200);
    assert.equal(r.store.getThread(thread.id)?.color, undefined);

    // Set orange then clear with empty string
    const set2 = await admin.handle(makeReq("PUT", `/threads/${thread.id}/color`, { color: "orange" }, member));
    assert.equal(set2.status, 200);
    assert.equal(r.store.getThread(thread.id)?.color, "orange");
    const clr2 = await admin.handle(makeReq("PUT", `/threads/${thread.id}/color`, { color: "" }, member));
    assert.equal(clr2.status, 200);
    assert.equal(r.store.getThread(thread.id)?.color, undefined);
  } finally {
    r.close();
  }
});

test("chat_configure single & batch color labeling and chat_list color filter work with projects OFF and on locked threads", async () => {
  const r = withModels(new Rig({ link: true, workspaces: ["ws-1"], projectsOn: () => false }));
  try {
    const [s0] = await newSession(r.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "ada@example.com", ws: "ws-1" });
    const [s1, t1] = await newSession(r.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "ada@example.com", ws: "ws-1" });
    const [s2, t2] = await newSession(r.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "ada@example.com", ws: "ws-1" });
    const [s3, t3] = await newSession(r.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "ada@example.com", ws: "ws-1" });
    await settle();

    // Lock project on t1 manually to prove color is orthogonal to projectLocked
    r.store.setThreadClassification(t1.id, { project: "core", lock: true });

    // Single chat_configure sets color even when projects is off & project is locked
    const single = JSON.parse(await r.call(s0, "chat_configure", { chat: s1, color: "red" }));
    assert.equal(single.color, "red");
    assert.equal(r.store.getThread(t1.id)?.color, "red");
    assert.equal(r.store.getThread(t1.id)?.project, "core");
    assert.equal(r.store.getThread(t1.id)?.projectLocked, true);

    // Batch chat_configure labels s2 and s3 together in one call
    const batch = JSON.parse(await r.call(s0, "chat_configure", { chats: [s2, s3], color: "blue" }));
    assert.equal(batch.updated, 2);
    assert.equal(batch.failed, 0);
    assert.equal(r.store.getThread(t2.id)?.color, "blue");
    assert.equal(r.store.getThread(t3.id)?.color, "blue");

    // chat_list filters by exact color and by "none"
    const blues = await r.call(s0, "chat_list", { color: "blue", compact: true });
    assert.equal(blues.split("\n").filter((l) => l.startsWith("- ")).length, 2);
    assert.match(blues, /color:blue/);

    const reds = await r.call(s0, "chat_list", { color: "red", compact: true });
    assert.equal(reds.split("\n").filter((l) => l.startsWith("- ")).length, 1);
    assert.match(reds, /color:red/);

    const uncolored = await r.call(s0, "chat_list", { color: "", compact: true });
    assert.equal(uncolored.split("\n").filter((l) => l.startsWith("- ")).length, 1);
    assert.doesNotMatch(uncolored, /color:/);

    // Batch clear with color: ""
    const cleared = JSON.parse(await r.call(s0, "chat_configure", { chats: [s2, s3], color: "" }));
    assert.equal(cleared.updated, 2);
    assert.equal(cleared.failed, 0);
    assert.equal(r.store.getThread(t2.id)?.color, undefined);
    assert.equal(r.store.getThread(t3.id)?.color, undefined);

    // Validation: mixing chat + chats or invalid color rejects cleanly
    await assert.rejects(() => r.call(s0, "chat_configure", { chat: s1, chats: [s2], color: "green" }), /cannot combine/);
    await assert.rejects(() => r.call(s0, "chat_configure", { chats: [s2], color: "pink" }), /color/i);
  } finally {
    r.close();
  }
});

test("project_manage reclassify supports per-item color and handover preserves color", async () => {
  const r = withModels(new Rig({ link: true, workspaces: ["ws-1"], projectsOn: () => true }));
  try {
    const [s0] = await newSession(r.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "ada@example.com", ws: "ws-1" });
    const [s1, t1] = await newSession(r.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "ada@example.com", ws: "ws-1" });
    const [s2, t2] = await newSession(r.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "ada@example.com", ws: "ws-1" });
    await settle();

    // Seed project "alpha" via direct classification on s1
    r.store.setThreadClassification(t1.id, { project: "alpha", lock: true });

    // Reclassify: s1 (locked) still accepts color-only update; s2 sets project + tags + color
    const res = JSON.parse(await r.call(s0, "project_manage", {
      action: "reclassify",
      args: {
        items: [
          { chat: s1, color: "purple" },
          { chat: s2, project: "alpha", tags: ["triage"], color: "yellow" },
        ],
      },
    }));
    assert.equal(res.updated, 2);
    assert.equal(r.store.getThread(t1.id)?.color, "purple");
    assert.equal(r.store.getThread(t1.id)?.project, "alpha");
    assert.equal(r.store.getThread(t2.id)?.color, "yellow");
    assert.equal(r.store.getThread(t2.id)?.project, "alpha");
    assert.deepEqual(r.store.getThread(t2.id)?.tags, ["triage"]);

    // Peer RPC THREAD_CLASSIFY supports color-only update
    const peerRes = await classifyForPeer(r.hub, { chat: s1, color: "green" }, "ws-1");
    assert.equal(peerRes.color, "green");
    assert.equal(r.store.getThread(t1.id)?.color, "green");
    assert.equal(THREAD_CLASSIFY, "thread.classify");

    // Handover export -> import preserves color
    const r2 = new Rig();
    try {
      const rows = handover.chatPage(r.store.db, "threads", t2.id, null);
      const ctx = handover.newCtx({ from: "st1", fromData: r.dir, toData: r2.dir, connects: {}, profiles: {}, ws: "ws-1" });
      handover.importRows(r2.store.db, ctx, "threads", rows, { sessions: new Set(), threads: new Set() });
      const imported = (r2.store.db.prepare("SELECT color FROM threads WHERE color IS NOT NULL").all() as { color: string }[]).map((row) => row.color);
      assert.deepEqual(imported, ["yellow"]);
    } finally {
      r2.close();
    }
  } finally {
    r.close();
  }
});

test("always-on instructions and migration note 204 cover color labels without leaking project_manage when projects is off", () => {
  const instrOff = sessionInstructions({ projects: false } as any);
  assert.match(instrOff, /color/i);
  assert.doesNotMatch(instrOff, /project_manage/);

  const notesOff = untoldNotes(203, "/full", { projectsOn: false });
  assert.match(notesOff, /color/i);
  assert.doesNotMatch(notesOff, /project_manage/);
});

test("stillfail-pion SQLite reader returns color on thread and chats views", async () => {
  const r = withModels(new Rig({ link: true, workspaces: ["ws-1"], projectsOn: () => true }));
  let readers: Readers | undefined;
  try {
    const [s1, t1] = await newSession(r.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "ada@example.com", ws: "ws-1" });
    const [s2, t2] = await newSession(r.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "ada@example.com", ws: "ws-1" });
    await settle();

    r.store.setThreadColor(t1.id, "red");
    r.store.setThreadColor(t2.id, null);

    readers = new Readers(r.dir);
    const viewer = { email: "ada@example.com", sub: "u1", name: "Ada", role: "member", workspace: "ws-1", device: "d1" };
    const view1 = JSON.parse(await readers.read("thread", { viewer, id: t1.id }, "en"));
    assert.equal(view1.color, "red");

    const view2 = JSON.parse(await readers.read("thread", { viewer, id: t2.id }, "en"));
    assert.equal(view2.color, undefined);

    const chats = JSON.parse(await readers.read("chats", { viewer, archived: false }, "en")) as any[];
    const row1 = chats.find((c) => c.id === s1);
    const row2 = chats.find((c) => c.id === s2);
    assert.equal(row1?.color, "red");
    assert.equal(row2?.color, undefined);
  } finally {
    await readers?.close();
    r.close();
  }
});
