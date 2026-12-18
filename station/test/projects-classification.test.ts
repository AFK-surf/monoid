import { CHAT_CONFIGURE, CHAT_LIST } from "../src/tools/chat.ts";
import { projectManage } from "../src/sessions/projects.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Admin } from "../src/api/admin.ts";
import { Readers } from "../src/read/pool.ts";
import { Refused } from "../src/jobs/remote.ts";
import { readProjectsInfo, updateProjectInfo } from "../src/projects/info.ts";
import { sessionInstructions } from "../src/agents/instructions.ts";
import { hasUntold, latest as latestNote, nextTold, untold as untoldNotes } from "../src/agents/migrations.ts";
import { handedWithChoices } from "../src/sessions/actor.ts";
import { NOTICE_MARK } from "../src/sessions/chat.ts";
import { hubConfig } from "../src/sessions/config.ts";
import { newSession } from "../src/sessions/lifecycle.ts";
import { workspaceTagsDelta, PROJECTS_NAMES, THREAD_CLASSIFY, classifyForPeer, projectNamesForPeer } from "../src/sessions/projects.ts";
import { commaSurface, feishuSurface, groupSurface, slackSurface } from "../src/store/rows.ts";
import * as handover from "../src/store/handover.ts";
import * as refViews from "./reference/views.ts";
import * as refStore from "./reference/store.ts";
import { FakeChat, Rig, settle } from "./hub-fakes.ts";

const withModels = (r: Rig) => {
  r.raw.profiles = [
    { id: "cc", runtime: "claude", home: "homes/cc", models: ["claude-opus-4-6", "claude-sonnet-4-6"] },
    { id: "cx", runtime: "codex", home: "homes/cx", models: ["gpt-5.4"] },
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

test("options card -> propose -> normal message -> accept/reassign/dismiss preserves options card, keeps entries append-only, and never enters pending_cards/chatMarks", async () => {
  const r = withModels(new Rig({ link: true, workspaces: ["ws-1"], projectsOn: () => true }));
  try {
    const [session, thread] = await newSession(r.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "ada@example.com", ws: "ws-1" });
    await settle();

    // 1. Post an options card first.
    const [optN] = r.store.insertMessage({
      thread: thread.id,
      ts: "1000.000100",
      authorKind: "agent",
      author: session,
      text: "Pick deployment strategy?",
      card: { type: "options", assignee: "ada@example.com", options: [{ label: "Canary" }, { label: "Full" }] },
    });
    assert.equal(r.store.pendingCard(thread.id)?.[0].n, optN);

    // 2. Propose a new project via project_manage(action="propose").
    const propRes = JSON.parse(await projectManage(r.hub, session, {
      action: "propose",
      args: { name: "monoid-billing", note: "Billing & invoices", refs: ["https://github.com/AFK-surf/billing"] },
    }));
    assert.equal(propRes.proposed, true);
    assert.equal(propRes.name, "monoid-billing");
    assert.match(propRes.reminder, /need_human/);

    // Verify options card is STILL the pending card and proposal is NOT in pending_cards or pending_system_cards!
    assert.equal(r.store.pendingCard(thread.id)?.[0].n, optN);
    const pendingRows = r.store.db.prepare("SELECT * FROM pending_cards WHERE thread = ?").all(thread.id) as any[];
    assert.equal(pendingRows.length, 1);
    assert.equal(pendingRows[0].n, optN);
    const sysRows = r.store.db.prepare("SELECT * FROM pending_system_cards WHERE thread = ?").all(thread.id) as any[];
    assert.equal(sysRows.length, 0);

    // Verify proposal entry has kind='message', card=NULL, options=NULL, proposal JSON intact.
    const propEntry = r.store.entriesBetween(thread.id, propRes.n, propRes.n)[0]!;
    assert.equal(propEntry.kind, "message");
    assert.equal(propEntry.card, undefined);
    assert.equal(propEntry.options, undefined);
    assert.equal(propEntry.proposal?.name, "monoid-billing");
    assert.equal(propEntry.proposal?.status, "pending");

    // Verify chatMarks shows only the options card, never the proposal.
    const rs = refStore.makeStore(r.store.db, r.dir);
    const marks = refViews.chatMarks(rs, { sub: "u1", email: "ada@example.com", name: "Ada", role: "member", workspace: "ws-1", device: "d1" });
    assert.equal(marks.card[thread.id]?.seq, optN);

    // 3. Normal person message closes the options card (as usual), while proposal stays pending!
    r.store.insertMessage({
      thread: thread.id,
      ts: "1000.000300",
      authorKind: "person",
      author: "ada@example.com",
      text: "Let's do Canary",
    });
    assert.equal(r.store.pendingCard(thread.id), null);
    assert.equal(r.store.entriesBetween(thread.id, propRes.n, propRes.n)[0]!.proposal?.status, "pending");

    // 4. Reverse order: post another proposal, then an options card -> options card is pending, proposal is untouched.
    const prop2 = JSON.parse(await projectManage(r.hub, session, {
      action: "propose",
      args: { name: "monoid-docs" },
    }));
    const [opt2N] = r.store.insertMessage({
      thread: thread.id,
      ts: "1000.000500",
      authorKind: "agent",
      author: session,
      text: "Ship now?",
      card: { type: "options", assignee: "ada@example.com", options: [{ label: "Ship" }] },
    });
    assert.equal(r.store.pendingCard(thread.id)?.[0].n, opt2N);

    // 5. Resolve first proposal via HTTP POST /threads/:id/proposals/:entryN/resolve (accept + idempotent retry).
    const admin = new Admin(fakeReaders(r.dir), { store: r.store, data: r.dir, agents: { hub: r.hub, cloud: { home: () => "ws-1" } } as any });
    const member = { email: "ada@example.com", sub: "u1", workspace: "ws-1", role: "member" };
    const acc = await admin.handle(makeReq("POST", `/threads/${thread.id}/proposals/${propRes.n}/resolve`, {
      action: "accept",
      name: "billing-v2",
      note: "Billing & subscriptions",
      refs: ["tokyo:~/code/billing"],
    }, member));
    assert.equal(acc.status, 200);
    const accJson = JSON.parse(acc.body.toString("utf8"));
    assert.equal(accJson.alreadyResolved, false);
    assert.equal(accJson.proposal.status, "accepted");
    assert.equal(accJson.proposal.resolvedProject, "billing-v2");
    // Accepting a project creation proposal creates the project without auto-assigning/locking the current chat.
    assert.equal(accJson.thread.project, undefined);
    assert.equal(accJson.thread.projectLocked, undefined);

    // Shared PROJECTS.jsonl was updated with note & refs, while raw entries.proposal remains immutable ("pending")!
    const info = await readProjectsInfo(r.hub.config().agentHome, "ws-1", "ws-1");
    assert.equal(info.projects["billing-v2"]?.note, "Billing & subscriptions");
    assert.deepEqual(info.projects["billing-v2"]?.refs, ["tokyo:~/code/billing"]);
    const rawEntry = r.store.db.prepare("SELECT proposal FROM entries WHERE thread = ? AND n = ?").get(thread.id, propRes.n) as { proposal: string };
    assert.equal(JSON.parse(rawEntry.proposal).status, "pending");
    const outcomeRow = r.store.db.prepare("SELECT status, project, resolved_by FROM proposal_outcomes WHERE thread = ? AND n = ?").get(thread.id, propRes.n) as any;
    assert.equal(outcomeRow.status, "accepted");
    assert.equal(outcomeRow.project, "billing-v2");
    assert.equal(r.store.entriesBetween(thread.id, propRes.n, propRes.n)[0]!.proposal?.status, "accepted");

    // Second resolve call is idempotent AND stale accept with different name/note does NOT overwrite PROJECTS.jsonl!
    const accAgain = await admin.handle(makeReq("POST", `/threads/${thread.id}/proposals/${propRes.n}/resolve`, {
      action: "dismiss",
      markCross: true,
    }, member));
    assert.equal(accAgain.status, 200);
    const accAgainJson = JSON.parse(accAgain.body.toString("utf8"));
    assert.equal(accAgainJson.alreadyResolved, true);
    assert.equal(accAgainJson.proposal.status, "accepted");
    assert.equal(accAgainJson.thread.project, undefined);

    const staleAccept = await admin.handle(makeReq("POST", `/threads/${thread.id}/proposals/${propRes.n}/resolve`, {
      action: "accept",
      name: "stale-other",
      note: "STALE-OVERWRITE",
    }, member));
    assert.equal(staleAccept.status, 200);
    const staleSameName = await admin.handle(makeReq("POST", `/threads/${thread.id}/proposals/${propRes.n}/resolve`, {
      action: "accept",
      name: "billing-v2",
      note: "STALE-OVERWRITE-2",
    }, member));
    assert.equal(staleSameName.status, 200);
    const infoStillClean = await readProjectsInfo(r.hub.config().agentHome, "ws-1", "ws-1");
    assert.equal(infoStillClean.projects["billing-v2"]?.note, "Billing & subscriptions");
    assert.equal(infoStillClean.projects["stale-other"], undefined);

    // Dismiss WITHOUT markCross (markCross: false) writes NULL project in proposal_outcomes, leaves threads.project & project_locked untouched, and reads identically via the reader!
    const [, tDismiss] = await newSession(r.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "ada@example.com", ws: "ws-1" });
    r.store.setThreadClassification(tDismiss.id, { project: "existing-p", force: true });
    const [pDisN] = r.store.insertMessage({
      thread: tDismiss.id,
      ts: "1000.000700",
      authorKind: "agent",
      author: session,
      text: "Propose ignore-me",
      proposal: { id: "prop-dismiss-plain", name: "ignore-me", status: "pending" },
    });
    const plainDis = await admin.handle(makeReq("POST", `/threads/${tDismiss.id}/proposals/${pDisN}/resolve`, {
      action: "dismiss",
      markCross: false,
    }, member));
    assert.equal(plainDis.status, 200);
    const plainDisJson = JSON.parse(plainDis.body.toString("utf8"));
    assert.equal(plainDisJson.proposal.status, "dismissed");
    assert.equal(plainDisJson.proposal.resolvedProject, undefined);
    assert.equal(plainDisJson.thread.project, "existing-p");
    assert.equal(plainDisJson.thread.projectLocked, undefined);
    const disReaders = new Readers(r.dir, 1, undefined, 1);
    try {
      const mbDis = JSON.parse(await disReaders.read("entries", { thread: tDismiss.id, params: {} }, "en"));
      const mbDisEntry = mbDis.entries.find((e: any) => e.n === pDisN);
      assert.equal(mbDisEntry?.proposal?.status, "dismissed");
      assert.equal(mbDisEntry?.proposal?.resolvedProject, undefined);
    } finally {
      await disReaders.close();
    }

    // Resolve second proposal with dismiss + markCross -> records resolvedProject="" in outcome WITHOUT locking thread.
    const dis = await admin.handle(makeReq("POST", `/threads/${thread.id}/proposals/${prop2.n}/resolve`, {
      action: "dismiss",
      markCross: true,
    }, member));
    assert.equal(dis.status, 200);
    const disJson = JSON.parse(dis.body.toString("utf8"));
    assert.equal(disJson.proposal.status, "dismissed");
    assert.equal(disJson.proposal.resolvedProject, "");
    assert.equal(disJson.thread.project, undefined, "dismiss+markCross must not trap thread in empty project");
    assert.equal(disJson.thread.projectLocked, undefined, "dismiss+markCross must not lock thread against future classification");
    // And options card opt2N is STILL pending!
    assert.equal(r.store.pendingCard(thread.id)?.[0].n, opt2N);
  } finally {
    await r.close();
  }
});

test("read-only viewer is refused (even with cached Idempotency-Key), idempotency keys isolate by workspace/method, and PUT /projects/info rejects full-map & bad types", async () => {
  const r = withModels(new Rig({ link: true, workspaces: ["ws-1"], projectsOn: () => true }));
  try {
    const [session, thread] = await newSession(r.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "ada@example.com", ws: "ws-1" });
    await settle();
    const prop = JSON.parse(await projectManage(r.hub, session, { action: "propose", args: { name: "alpha" } }));

    const admin = new Admin(fakeReaders(r.dir), { store: r.store, data: r.dir, agents: { hub: r.hub, cloud: { home: () => "ws-1" } } as any });
    const member = { email: "ada@example.com", sub: "u1", workspace: "ws-1", role: "member" };
    const viewer = { email: "ro@example.com", sub: "u-ro", workspace: "ws-1", role: "viewer" };

    const r1 = await admin.handle(makeReq("POST", `/threads/${thread.id}/proposals/${prop.n}/resolve`, { action: "accept" }, viewer));
    assert.equal(r1.status, 403);
    const r2 = await admin.handle(makeReq("PUT", `/threads/${thread.id}/classification`, { project: "alpha" }, viewer));
    assert.equal(r2.status, 403);
    const r3 = await admin.handle(makeReq("PUT", `/projects/info`, { name: "alpha", note: "nope" }, viewer));
    assert.equal(r3.status, 403);
    // GET /projects/info is allowed for read-only members.
    const r4 = await admin.handle(makeReq("GET", `/projects/info`, undefined, viewer));
    assert.equal(r4.status, 200);

    // Member writes with an Idempotency-Key; if same email is later read-only, replay is STILL 403!
    const okWrite = await admin.handle(makeReq("PUT", `/projects/info`, { name: "alpha", note: "v1" }, member, { "Idempotency-Key": "k-idem-1" }));
    assert.equal(okWrite.status, 200);
    const revokedReplay = await admin.handle(makeReq("PUT", `/projects/info`, { name: "alpha", note: "v1" }, { ...member, role: "viewer" }, { "Idempotency-Key": "k-idem-1" }));
    assert.equal(revokedReplay.status, 403);

    // Same Idempotency-Key on a different workspace does not collide.
    const otherWsWrite = await admin.handle(makeReq("PUT", `/projects/info`, { name: "beta", note: "ws2" }, { ...member, workspace: "ws-2" }, { "Idempotency-Key": "k-idem-1" }));
    assert.equal(otherWsWrite.status, 200);
    assert.ok(JSON.parse(otherWsWrite.body.toString("utf8")).projects["beta"]);

    // PUT /projects/info rejects full-map overwrite and wrong note/refs types with 400.
    assert.equal((await admin.handle(makeReq("PUT", `/projects/info`, { projects: { wipe: {} } }, member))).status, 400);
    assert.equal((await admin.handle(makeReq("PUT", `/projects/info`, { name: "alpha", note: 123 }, member))).status, 400);
    assert.equal((await admin.handle(makeReq("PUT", `/projects/info`, { name: "alpha", refs: [123] }, member))).status, 400);

    // Accepting a proposal with NO note/refs still registers the project in PROJECTS.jsonl!
    const accNoMeta = await admin.handle(makeReq("POST", `/threads/${thread.id}/proposals/${prop.n}/resolve`, { action: "accept" }, member));
    assert.equal(accNoMeta.status, 200);
    const infoAfter = await readProjectsInfo(r.hub.config().agentHome, "ws-1", "ws-1");
    assert.ok("alpha" in infoAfter.projects);
  } finally {
    await r.close();
  }
});

test("need_human refuses about pointing to a proposal entry and askingMessage excludes proposals", async () => {
  const r = withModels(new Rig({ link: true, workspaces: ["ws-1"], projectsOn: () => true }));
  try {
    const [session, thread] = await newSession(r.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "ada@example.com", ws: "ws-1" });
    await settle();
    const prop = JSON.parse(await projectManage(r.hub, session, { action: "propose", args: { name: "gamma" } }));

    await assert.rejects(
      () => r.call(session, "chat_state", { kind: "need_human", need: "confirm project", about: prop.ts }),
      /project proposal is not a blocking question/,
    );
    await assert.rejects(
      () => r.call(session, "chat_post", { to: `CHAT/${thread.threadTs}`, text: "Waiting", kind: "need_human", need: "confirm project", about: prop.ts }),
      /project proposal is not a blocking question/,
    );
    // askingMessage must NOT pick up the proposal entry even when about is null!
    assert.equal(r.store.askingMessage(thread.id, null, [0, Date.now() + 60_000]), null);
    const rs = refStore.makeStore(r.store.db, r.dir);
    assert.equal(refStore.askingMessage(rs, thread.id, null, [0, Date.now() + 60_000]), null);
  } finally {
    await r.close();
  }
});

test("agent tools keep tags without exposing legacy projects", async () => {
  const r = withModels(new Rig({ link: true, workspaces: ["ws-1"], projectsOn: () => true }));
  try {
    const [s1, thread] = await newSession(r.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "lin@example.com", ws: "ws-1" });
    r.store.setThreadClassification(thread.id, { project: "legacy", tags: ["old"], lock: true, force: true });
    assert.ok(!Object.hasOwn(CHAT_CONFIGURE.inputSchema.properties, "project"));
    for (const name of ["tags", "tags_add", "tags_remove"]) assert.ok(Object.hasOwn(CHAT_CONFIGURE.inputSchema.properties, name));
    assert.ok(!Object.hasOwn(CHAT_LIST.inputSchema.properties, "project"));
    const inspected = JSON.parse(await r.call(s1, "chat_configure", {}));
    for (const field of ["project", "project_locked"]) assert.ok(!Object.hasOwn(inspected, field));
    assert.deepEqual(inspected.tags, ["old"]);
    const told = new Map<string, Set<string>>();
    const delta = workspaceTagsDelta(r.hub, s1, told);
    assert.equal(delta?.text, '<workspace-tags>\nTags: "old"\n</workspace-tags>');
    assert.equal(workspaceTagsDelta(r.hub, s1, told)?.text, delta?.text);
    delta?.markTold();
    assert.equal(workspaceTagsDelta(r.hub, s1, told), null);
    const changed = JSON.parse(await r.call(s1, "chat_configure", { tags_add: ["ios"], tags_remove: ["old"] }));
    assert.deepEqual(changed, { updated: true, thread: thread.id, tags: ["ios"] });
    assert.equal(r.store.getThread(thread.id)?.projectLocked, true);
    assert.throws(() => r.store.setThreadClassification(thread.id, { project: "other" }), /locked by a member/);
    assert.equal(workspaceTagsDelta(r.hub, s1, told)?.text, '<workspace-tags>\nTags: "ios"\n</workspace-tags>');
    assert.match(await r.refused(s1, "chat_configure", { tags: [], model: "x" }), /tags cannot be combined/);
    await r.call(s1, "chat_configure", { tags: [] });
    assert.deepEqual(JSON.parse(await r.call(s1, "chat_configure", {})).tags, []);
    assert.throws(() => r.call(s1, "project_manage", { action: "list" }), /no tool project_manage/);
    assert.equal(r.store.getThread(thread.id)?.project, "legacy");
  } finally {
    await r.close();
  }
});

test("cross-station projects.names and rename/merge report offline, unsupported, and update locked chats keeping lock; workspaces stay isolated", async () => {
  const peerStation = withModels(new Rig({ link: true, workspaces: ["ws-1", "ws-2"], place: { workspace: "ws-1", station: "st-peer" }, projectsOn: () => true }));
  const localStation = withModels(new Rig({
    link: true,
    workspaces: ["ws-1", "ws-2"],
    place: { workspace: "ws-1", station: "st-local" },
    projectsOn: () => true,
  }));
  localStation.hub.onPeer(async (target: string, request: any, ws?: string | null) => {
    if (target === "" && request?.method === "peers") {
      return {
        workspace: ws ?? "ws-1",
        current: true,
        stations: [
          { id: "st-local", name: "local", online: true },
          { id: "st-peer", name: "peer-online", online: true },
          { id: "st-old", name: "peer-old", online: true },
          { id: "st-off", name: "peer-offline", online: false },
          { id: "st-rig", name: "peer-rig", online: true },
        ],
      };
    }
    if (target === "st-old") throw new Refused(`unknown peer method ${request?.method}`);
    if (target === "st-rig") throw new Refused("a rig does not serve project queries");
    if (target === "st-peer") {
      if (request?.method === PROJECTS_NAMES) return projectNamesForPeer(peerStation.hub, ws ?? "ws-1");
      if (request?.method === THREAD_CLASSIFY) return classifyForPeer(peerStation.hub, request, ws ?? "ws-1");
    }
    throw new Error(`unexpected peer call ${target} ${request?.method}`);
  });
  try {
    // Local ws-1: 1 unlocked + 1 locked in "legacy"
    const [l1, lt1] = await newSession(localStation.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "ada@example.com", ws: "ws-1" });
    const [, lt2] = await newSession(localStation.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "ada@example.com", ws: "ws-1" });
    localStation.store.setThreadClassification(lt1.id, { project: "legacy", tags: ["v1"], force: true });
    localStation.store.setThreadClassification(lt2.id, { project: "legacy", lock: true, force: true });
    // Local ws-2: must stay completely isolated from ws-1!
    const [, lws2] = await newSession(localStation.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "ada@example.com", ws: "ws-2" });
    localStation.store.setThreadClassification(lws2.id, { project: "secret-ws2", tags: ["ws2-only"], force: true });

    // Peer ws-1: 1 unlocked in "legacy", 1 in "remote-only"
    const [, pt1] = await newSession(peerStation.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "ada@example.com", ws: "ws-1" });
    const [, pt2] = await newSession(peerStation.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "ada@example.com", ws: "ws-1" });
    peerStation.store.setThreadClassification(pt1.id, { project: "legacy", force: true });
    peerStation.store.setThreadClassification(pt2.id, { project: "remote-only", tags: ["peer-tag"], force: true });
    // Peer ws-2: isolated!
    const [, pws2] = await newSession(peerStation.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "ada@example.com", ws: "ws-2" });
    peerStation.store.setThreadClassification(pws2.id, { project: "peer-ws2", force: true });
    await settle();

    // 1. project_manage(action="list") aggregates across online peers and isolates ws-2.
    const listed = JSON.parse(await projectManage(localStation.hub, l1, { action: "list" }));
    const projMap = Object.fromEntries(listed.projects.map((p: any) => [p.name, p.count]));
    assert.equal(projMap["legacy"], 3);
    assert.equal(projMap["remote-only"], 1);
    assert.equal(projMap["secret-ws2"], undefined);
    assert.equal(projMap["peer-ws2"], undefined);
    assert.deepEqual(
      listed.peers.map((p: any) => [p.name, p.status]).sort(),
      [["peer-offline", "offline"], ["peer-old", "unsupported"], ["peer-online", "ok"], ["peer-rig", "rig"]],
    );

    // 2a. With an offline peer, `rename` to an unverified target name is refused with 503 (preventing silent collision).
    await assert.rejects(
      () => projectManage(localStation.hub, l1, { action: "rename", args: { from: "legacy", to: "modern" } }),
      /offline|cannot verify/i,
    );

    // 2b. `merge` into an already-known project (`remote-only`) updates unlocked AND locked locally & on online peer (keeping projectLocked=true), reports offline/unsupported/rig.
    const merged = JSON.parse(await projectManage(localStation.hub, l1, { action: "merge", args: { from: "legacy", to: "remote-only" } }));
    assert.deepEqual(merged.local, { updated: 2, skippedLocked: 0 });
    assert.equal(localStation.store.getThread(lt1.id)?.project, "remote-only");
    assert.equal(localStation.store.getThread(lt2.id)?.project, "remote-only");
    assert.equal(localStation.store.getThread(lt2.id)?.projectLocked, true);
    assert.equal(peerStation.store.getThread(pt1.id)?.project, "remote-only");
    assert.equal(localStation.store.getThread(lws2.id)?.project, "secret-ws2"); // ws-2 untouched!
    const peerByName = Object.fromEntries(merged.peers.map((p: any) => [p.name, p]));
    assert.equal(peerByName["peer-online"].status, "ok");
    assert.equal(peerByName["peer-online"].updated, 1);
    assert.equal(peerByName["peer-old"].status, "unsupported");
    assert.equal(peerByName["peer-offline"].status, "offline");
    assert.equal(peerByName["peer-rig"].status, "rig");
  } finally {
    await localStation.close();
    await peerStation.close();
  }
});

test("external channels (Slack, Feishu, group, Comma) deliver plain text + NOTICE_MARK + link without note/refs or card/options/buttons", async () => {
  const r = withModels(new Rig({ link: true, workspaces: ["ws-1"], projectsOn: () => true }));
  const extChats = new Map<string, FakeChat>();
  const hub = r.newHub({ chats: (id) => extChats.get(id), link: true });
  r.hub = hub;
  try {
    const channels: [string, string, string, string][] = [
      ["slack-c", slackSurface("slack-c", "T1"), "C01", "1700.000100"],
      ["feishu-c", feishuSurface("feishu-c"), "oc_12345", "om_67890"],
      ["group-c", groupSurface("group-c"), "s_0123456789abcdef01234567", "t_0123456789abcdef"],
      ["comma-c", commaSurface("comma-c"), "COMMA1", "1700.000200"],
    ];
    for (const [connect, surface, channel, threadTs] of channels) {
      const fake = new FakeChat(`B_${connect}`);
      extChats.set(connect, fake);
      const [session] = await newSession(r.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "ada@example.com", ws: "ws-1" });
      const extThread = r.store.openThread(surface, channel, threadTs, null, "U1");
      r.store.joinThread(extThread.id, session, connect);
      await settle();

      const res = JSON.parse(await projectManage(r.hub, session, {
        action: "propose",
        args: { name: `proj-${connect}`, note: "INTERNAL-SECRET-NOTE", refs: ["tokyo:~/private/repo"], to: `${channel}/${threadTs}` },
      }));
      assert.equal(res.proposed, true);
      assert.equal(fake.posts.length, 1);
      // Plain text with NOTICE_MARK and direct still.fail link, NO note/refs leaked, NO card / options / buttons!
      assert.match(fake.posts[0]![1], /proj-/);
      assert.match(fake.posts[0]![1], /https?:\/\/.*\/o\//);
      assert.deepEqual(fake.marked, [0], "external channel proposal must include NOTICE_MARK");
      assert.doesNotMatch(fake.posts[0]![1], /INTERNAL-SECRET-NOTE/);
      assert.doesNotMatch(fake.posts[0]![1], /private\/repo/);
      assert.equal(fake.carried[0], null);
      // Local entry carries full proposal JSON (with note/refs for still.fail UI) and never enters pending_cards!
      const entry = r.store.entriesBetween(extThread.id, res.n, res.n)[0]!;
      assert.equal(entry.proposal?.name, `proj-${connect}`);
      assert.equal(entry.proposal?.note, "INTERNAL-SECRET-NOTE");
      assert.equal(r.store.pendingCard(extThread.id), null);
    }
  } finally {
    await r.close();
  }
});

test("handover preserves classification columns with project_locked=1 priority", () => {
  const r1 = new Rig();
  const r2 = new Rig();
  try {
    const tLocal = r1.store.openThread("slack:T1", "C1", "100.000100", null, "U1");
    r1.store.setThreadClassification(tLocal.id, { project: "human-choice", tags: ["keep"], lock: true, force: true });

    const tIncoming = r2.store.openThread("slack:T1", "C1", "100.000100", null, "U1");
    r2.store.setThreadClassification(tIncoming.id, { project: "agent-guess", tags: ["other"], force: true });
    const rows = handover.chatPage(r2.store.db, "threads", tIncoming.id, null);

    const ctx = handover.newCtx({ from: "st2", fromData: r2.dir, toData: r1.dir, connects: {}, profiles: {}, ws: "ws-1" });
    handover.importRows(r1.store.db, ctx, "threads", rows, { sessions: new Set(), threads: new Set() });
    const merged = r1.store.getThread(tLocal.id)!;
    assert.equal(merged.project, "human-choice");
    assert.equal(merged.projectLocked, true);
    assert.deepEqual(merged.tags, ["keep"]);

    // Conversely, unlocked local thread takes incoming locked project!
    const tLocal2 = r1.store.openThread("slack:T1", "C1", "100.000200", null, "U1");
    r1.store.setThreadClassification(tLocal2.id, { project: "old-guess", force: true });
    const tIn2 = r2.store.openThread("slack:T1", "C1", "100.000200", null, "U1");
    r2.store.setThreadClassification(tIn2.id, { project: "human-locked-incoming", tags: ["inc"], lock: true, force: true });
    const rows2 = handover.chatPage(r2.store.db, "threads", tIn2.id, null);
    handover.importRows(r1.store.db, ctx, "threads", rows2, { sessions: new Set(), threads: new Set() });
    const merged2 = r1.store.getThread(tLocal2.id)!;
    assert.equal(merged2.project, "human-locked-incoming");
    assert.equal(merged2.projectLocked, true);
    assert.deepEqual(merged2.tags, ["inc"]);
  } finally {
    void r1.close();
    void r2.close();
  }
});

test("agent instructions never expose project tools, including on older workspaces", () => {
  const without = sessionInstructions("/w", null, "/r", "/m", "", "", "st1", true, false);
  const withP = sessionInstructions("/w", null, "/r", "/m", "", "", "st1", true, true);
  for (const text of [without, withP]) assert.doesNotMatch(text, /stillfail-projects|project_manage|workspace-projects|folder-context-changed/);
});

test("the reader (stillfail-pion) emits project, projectLocked, tags, and proposal across chats, changed, thread, entries, and stateQuestion", async () => {
  const r = withModels(new Rig({ link: true, workspaces: ["ws-1"], projectsOn: () => true }));
  const readers = new Readers(r.dir, 1, undefined, 1);
  try {
    const [sNone, tNone] = await newSession(r.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "ada@example.com", ws: "ws-1" });
    const [sCross, tCross] = await newSession(r.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "ada@example.com", ws: "ws-1" });
    const [sNamed, tNamed] = await newSession(r.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "ada@example.com", ws: "ws-1" });
    r.store.setThreadClassification(tCross.id, { project: "", tags: ["misc"], force: true });
    r.store.setThreadClassification(tNamed.id, { project: "still.fail", tags: ["backend", "pr1"], lock: true, force: true });
    const prop = JSON.parse(await projectManage(r.hub, sNamed, {
      action: "propose",
      args: { name: "new-proj", note: "New project note", refs: ["https://github.com/AFK-surf/monoid"] },
    }));
    await settle();

    const viewer = { sub: "u1", email: "ada@example.com", name: "Ada", role: "member", workspace: "ws-1", device: "d1" };
    // 1. GET /chats (via the reader)
    const chats = JSON.parse(await readers.read("chats", { viewer, archived: false }, "en")) as any[];
    const byId = Object.fromEntries(chats.map((c) => [c.id, c]));
    assert.equal("project" in byId[sNone], false);
    assert.equal("tags" in byId[sNone], false);
    assert.equal(byId[sCross].project, "");
    assert.deepEqual(byId[sCross].tags, ["misc"]);
    assert.equal(byId[sNamed].project, "still.fail");
    assert.deepEqual(byId[sNamed].tags, ["backend", "pr1"]);
    // (how often its project was written, said where it was)
    assert.equal(byId[sNamed].projectRev, 1);
    assert.equal("projectRev" in byId[sNone], false);

    // 2. POST /changed/chats (via the reader)
    const changed = JSON.parse(await readers.read("changed", { op: "chats", args: { viewer, archived: false }, id: "id", held: {} }, "en"));
    const changedById = Object.fromEntries(changed.rows.map((c: any) => [c.id, c]));
    assert.equal(changedById[sNamed].project, "still.fail");
    assert.deepEqual(changedById[sNamed].tags, ["backend", "pr1"]);
    assert.equal(changedById[sCross].project, "");

    // 3. GET /threads/:id (via the reader)
    const threadView = JSON.parse(await readers.read("thread", { viewer, id: tNamed.id }, "en"));
    assert.equal(threadView.project, "still.fail");
    assert.equal(threadView.projectLocked, true);
    assert.deepEqual(threadView.tags, ["backend", "pr1"]);

    // 4. GET /threads/:id/entries (via the reader)
    const entries = JSON.parse(await readers.read("entries", { viewer, thread: tNamed.id, params: [] }, "en"));
    const propEntry = entries.entries.find((e: any) => e.n === prop.n);
    assert.equal(propEntry.kind, "message");
    assert.equal(propEntry.card, undefined);
    assert.equal(propEntry.options, undefined);
    assert.equal(propEntry.proposal?.name, "new-proj");
    assert.equal(propEntry.proposal?.status, "pending");
    assert.equal(propEntry.proposal?.note, "New project note");
    assert.deepEqual(propEntry.proposal?.refs, ["https://github.com/AFK-surf/monoid"]);

    // 5. stateQuestion (via the reader) returns { kind: "proposal" }
    const sq = JSON.parse(await readers.read("stateQuestion", { key: sNamed, threads: [tNamed.id], ts: prop.ts }, "en"));
    assert.deepEqual(sq, { kind: "proposal" });

    // 6. Verify parity with TS reference `views.chats`!
    const rs = refStore.makeStore(r.store.db, r.dir);
    const refChats = refViews.chats(rs, viewer, false);
    const refById = Object.fromEntries(refChats.map((c: any) => [c.id, c]));
    assert.equal(refById[sNamed].project, byId[sNamed].project);
    assert.equal(byId[sNamed].projectLocked, true);
    assert.deepEqual(refById[sNamed].tags, byId[sNamed].tags);
    assert.equal(refById[sCross].project, byId[sCross].project);
    assert.equal("project" in refById[sNone], false);

    // 7. R4 Item 4: origin Slack thread locked ("Origin", lock=1), own still.fail home thread unlocked ("Own", lock=0) ->
    //    sharedChats must emit project: "Own" and MUST NOT inherit projectLocked: true from origin!
    const [sOwn, tOwn] = await newSession(r.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "ada@example.com", ws: "ws-1" });
    const tOrigin = r.store.openThreadOf("slack", "C-R4", "1700000001.000100", "Origin Thread", "ada@example.com", null);
    r.store.joinThread(tOrigin.id, sOwn, "slack");
    r.store.setThreadClassification(tOrigin.id, { project: "Origin", lock: true, force: true });
    r.store.setThreadClassification(tOwn.id, { project: "Own", lock: false, force: true });
    const chatsWithOwn = JSON.parse(await readers.read("chats", { viewer, archived: false }, "en")) as any[];
    const ownRow = chatsWithOwn.find((c) => c.id === sOwn);
    assert.ok(ownRow, "home chat row with Slack origin must appear in chats");
    assert.equal(ownRow.project, "Own");
    assert.notEqual(ownRow.projectLocked, true, "own unlocked thread must NOT inherit projectLocked=true from locked origin");

    // 8. R5 Item 6: own thread project = NULL and project_locked = 1, Slack origin has project = "Origin", project_locked = 0 ->
    //    sharedChats must NOT inherit "Origin" and must emit projectLocked: true with no `project`!
    const [sNullLocked, tNullLocked] = await newSession(r.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "ada@example.com", ws: "ws-1" });
    const tOriginUnlocked = r.store.openThreadOf("slack", "C-R5", "1700000002.000100", "Origin Unlocked", "ada@example.com", null);
    r.store.joinThread(tOriginUnlocked.id, sNullLocked, "slack");
    r.store.setThreadClassification(tOriginUnlocked.id, { project: "Origin", lock: false, force: true });
    r.store.setThreadClassification(tNullLocked.id, { project: null, lock: true, force: true });
    const chatsWithNullLocked = JSON.parse(await readers.read("chats", { viewer, archived: false }, "en")) as any[];
    const nullLockedRow = chatsWithNullLocked.find((c) => c.id === sNullLocked);
    assert.ok(nullLockedRow, "null-locked home chat row must appear in chats");
    assert.equal("project" in nullLockedRow, false, "project=NULL + project_locked=1 must NOT inherit origin project");
    assert.equal(nullLockedRow.projectLocked, true);
  } finally {
    await readers.close();
    await r.close();
  }
});

test("chat_list keeps compact addresses and pagination with tags but no shared projects", async () => {
  const r = withModels(new Rig({ link: true, workspaces: ["ws-1"], projectsOn: () => true }));
  try {
    await updateProjectInfo(r.hub.config().agentHome, "ws-1", "ws-1", { name: "monoid", note: "core", now: 1000 });
    const [sCaller, tCaller] = await newSession(r.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "ada@example.com", ws: "ws-1" });
    const [sNull, tNull] = await newSession(r.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "ada@example.com", ws: "ws-1" });
    const [sCross, tCross] = await newSession(r.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "ada@example.com", ws: "ws-1" });
    const [sNamed, tNamed] = await newSession(r.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "ada@example.com", ws: "ws-1" });
    r.store.setThreadTitle(tCaller.id, "Caller Chat");
    r.store.setThreadTitle(tNull.id, "Null Unclassified");
    r.store.setThreadTitle(tCross.id, "Empty Unclassified");
    r.store.setThreadTitle(tNamed.id, "Named Monoid");
    r.store.setThreadClassification(tCross.id, { project: "", force: true });
    r.store.setThreadClassification(tNamed.id, { project: "monoid", tags: ["bug"], force: true });
    await settle();

    // 1. project="" returns unified unclassified (both NULL and ""), excluding named "monoid",
    //    and compact mode emits exact thread addresses (disambiguating multi-thread sessions).
    const tExtra = r.store.openThreadOf("slack", "CMULTI01", "1700000009.000100", "Second Thread Same Session", "ada@example.com", null);
    r.store.joinThread(tExtra.id, sNull, "slack");
    const unclass = await r.call(sCaller, "chat_list", { compact: true, limit: 100 });
    assert.match(unclass, /Null Unclassified/);
    assert.match(unclass, /Empty Unclassified/);
    assert.match(unclass, /Second Thread Same Session/);
    assert.match(unclass, /Named Monoid/);
    const verbose = await r.call(sCaller, "chat_list", {});
    assert.doesNotMatch(verbose, /project: monoid/);
    assert.match(verbose, /tags: bug/);
    assert.match(unclass, /Named Monoid" \[#bug\]/);
    assert.ok(unclass.includes(`${tNull.channel}/${tNull.threadTs}`));
    assert.ok(unclass.includes(`${tCross.channel}/${tCross.threadTs}`));
    assert.ok(unclass.includes("CMULTI01/1700000009.000100"));


    // 3. offset pagination slices cleanly and reports next offset when more exist.
    const page1 = await r.call(sCaller, "chat_list", { compact: true, limit: 2, offset: 0 });
    assert.match(page1, /next offset=2/);
    const page2 = await r.call(sCaller, "chat_list", { compact: true, limit: 2, offset: 2 });
    assert.notEqual(page1, page2);
    const pageEnd = await r.call(sCaller, "chat_list", { compact: true, limit: 10, offset: 2 });
    assert.doesNotMatch(pageEnd, /next offset=/);
  } finally {
    await r.close();
  }
});

test("project_manage reclassify batches per station, resolves station names & {station,chat}, falls back for older peers, and skips tasks-only rigs", async () => {
  const peerNew = withModels(new Rig({ link: true, workspaces: ["ws-1"], place: { workspace: "ws-1", station: "st-new" }, projectsOn: () => true }));
  const peerLegacy = withModels(new Rig({ link: true, workspaces: ["ws-1"], place: { workspace: "ws-1", station: "st-legacy" }, projectsOn: () => true }));
  const local = withModels(new Rig({ link: true, workspaces: ["ws-1"], place: { workspace: "ws-1", station: "st-local" }, projectsOn: () => true }));

  const peerCalls: Array<{ target: string; method: string; batchLen?: number }> = [];
  local.hub.onPeer(async (target: string, request: any, ws?: string | null) => {
    if (target === "" && request?.method === "peers") {
      return {
        workspace: ws ?? "ws-1",
        current: true,
        stations: [
          { id: "st-local", name: "local", online: true, mode: "full" },
          { id: "st-new", name: "Tokyo", online: true, mode: "full" },
          { id: "st-legacy", name: "Legacy", online: true, mode: "full" },
          { id: "st-tasks-rig", name: "zwg-rig", online: true, mode: "tasks" },
          { id: "st-rig-prop", name: "RigProp", online: true, rig: { kind: "worker" } },
        ],
        rigs: [{ id: "st-rig-list", name: "MacRig", online: true }],
      };
    }
    peerCalls.push({ target, method: request?.method, batchLen: Array.isArray(request?.batch) ? request.batch.length : undefined });
    if (target === "st-tasks-rig" || target === "st-rig-list" || target === "st-rig-prop") {
      throw new Error("tasks-only rig must never be called for project queries or mutations");
    }
    if (target === "st-new") {
      if (request?.method === "session.list") return { text: "- CHAT/x \"Remote\" [monoid]", filtered: true };
      if (request?.method === PROJECTS_NAMES) return projectNamesForPeer(peerNew.hub, ws ?? "ws-1");
      if (request?.method === THREAD_CLASSIFY) return classifyForPeer(peerNew.hub, request, ws ?? "ws-1");
    }
    if (target === "st-legacy") {
      // Simulate older peer that ignores project/offset and omits `filtered: true` on session.list
      if (request?.method === "session.list") return { text: "- CHAT/y \"Unfiltered Page 1\"" };
      if (request?.method === PROJECTS_NAMES) return projectNamesForPeer(peerLegacy.hub, ws ?? "ws-1");
      if (request?.method === THREAD_CLASSIFY) {
        if (Array.isArray(request?.batch)) {
          // Simulate older station that expects single-item `chat`
          throw new Error("chat is required");
        }
        return classifyForPeer(peerLegacy.hub, request, ws ?? "ws-1");
      }
    }
    throw new Error(`unexpected peer call ${target} ${request?.method}`);
  });

  try {
    await updateProjectInfo(local.hub.config().agentHome, "ws-1", "ws-1", { name: "monoid", note: "core", now: 1000 });
    await updateProjectInfo(peerNew.hub.config().agentHome, "ws-1", "ws-1", { name: "monoid", note: "core", now: 1000 });
    await updateProjectInfo(peerLegacy.hub.config().agentHome, "ws-1", "ws-1", { name: "monoid", note: "core", now: 1000 });
    const [l1] = await newSession(local.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "ada@example.com", ws: "ws-1" });
    const [pNew1, tNew1] = await newSession(peerNew.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "ada@example.com", ws: "ws-1" });
    const [pNew2, tNew2] = await newSession(peerNew.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "ada@example.com", ws: "ws-1" });
    const [pOld1, tOld1] = await newSession(peerLegacy.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "ada@example.com", ws: "ws-1" });
    await settle();

    // 1. project_manage(list) never calls tasks-only rigs!
    const listed = JSON.parse(await projectManage(local.hub, l1, { action: "list" }));
    assert.ok(listed.projects.some((p: any) => p.name === "monoid"));

    // 2. reclassify with 2 chats on Tokyo (by station name + {station, chat}) and 1 on Legacy ->
    //    Tokyo receives ONE single batch RPC of length 2; Legacy falls back to per-item RPC cleanly!
    peerCalls.length = 0;
    const res = JSON.parse(await projectManage(local.hub, l1, {
      action: "reclassify",
      args: {
        items: [
          { station: "Tokyo", chat: pNew1, project: "monoid", tags: ["ops"] },
          { station: "Tokyo", chat: pNew2, project: "monoid" },
          { station: "Legacy", chat: pOld1, project: "monoid" },
        ],
      },
    }));
    assert.equal(res.updated, 3);
    assert.equal(res.failed, 0);
    assert.equal(peerNew.store.getThread(tNew1.id)?.project, "monoid");
    assert.deepEqual(peerNew.store.getThread(tNew1.id)?.tags, ["ops"]);
    assert.equal(peerNew.store.getThread(tNew2.id)?.project, "monoid");
    assert.equal(peerLegacy.store.getThread(tOld1.id)?.project, "monoid");

    const tokyoClassifyCalls = peerCalls.filter((c) => c.target === "st-new" && c.method === THREAD_CLASSIFY);
    assert.equal(tokyoClassifyCalls.length, 1, "Tokyo must receive exactly ONE batched thread.classify RPC");
    assert.equal(tokyoClassifyCalls[0]!.batchLen, 2);

    const legacyClassifyCalls = peerCalls.filter((c) => c.target === "st-legacy" && c.method === THREAD_CLASSIFY);
    assert.equal(legacyClassifyCalls.length, 2, "Legacy tries batch once then falls back to per-item");

    // 3. reclassify rejects missing/blank chat instead of silently mutating caller's own thread.
    const blankRes = JSON.parse(await projectManage(local.hub, l1, {
      action: "reclassify",
      args: { items: [{ chat: "", project: "monoid" }] },
    }));
    assert.equal(blankRes.failed, 1);
    assert.match(blankRes.results[0].error, /chat is required/);

    await assert.rejects(() => local.call(l1, "chat_list", { station: "Legacy", offset: 2 }), /does not support offset\/compact options/);
    const allCompact = await local.call(l1, "chat_list", { station: "all", compact: true });
    assert.match(allCompact, /## Legacy\nNot listed: station is not updated yet \(does not support offset\/compact options\)/);
    await assert.rejects(() => local.call(l1, "chat_list", { station: "Legacy", compact: true }), /does not support offset\/compact options/);

    // 4b. Reclassify batch PeerStopped marks items uncertain:true; legacy fallback executes sequentially and halts with notSent:true on uncertain failure!
    const legacyCallOrder: string[] = [];
    local.hub.onPeer(async (target: string, request: any, ws?: string | null) => {
      if (target === "" && request?.method === "peers") {
        return {
          workspace: ws ?? "ws-1",
          current: true,
          stations: [
            { id: "st-local", name: "local", online: true, mode: "full" },
            { id: "st-new", name: "Tokyo", online: true, mode: "full" },
            { id: "st-legacy", name: "Legacy", online: true, mode: "full" },
          ],
        };
      }
      if (target === "st-new" && request?.method === THREAD_CLASSIFY) {
        throw new Error("PeerStopped: the other station's process stopped or handed over");
      }
      if (target === "st-legacy" && request?.method === THREAD_CLASSIFY) {
        if (Array.isArray(request?.batch)) throw new Error("chat is required");
        legacyCallOrder.push(String(request?.chat));
        if (legacyCallOrder.length === 1) throw new Error("PeerStopped: process stopped or handed over");
        return { updated: true };
      }
      if (target === "st-new" && request?.method === PROJECTS_NAMES) return projectNamesForPeer(peerNew.hub, ws ?? "ws-1");
      if (target === "st-legacy" && request?.method === PROJECTS_NAMES) return projectNamesForPeer(peerLegacy.hub, ws ?? "ws-1");
      throw new Error(`unexpected ${target} ${request?.method}`);
    });
    const uncRes = JSON.parse(await projectManage(local.hub, l1, {
      action: "reclassify",
      args: {
        items: [
          { station: "Tokyo", chat: pNew1, project: "monoid" },
          { station: "Legacy", chat: pOld1, project: "monoid" },
          { station: "Legacy", chat: `${tOld1.channel}/${tOld1.threadTs}`, project: "" },
        ],
      },
    }));
    assert.equal(uncRes.failed, 3);
    assert.equal(uncRes.results[0].uncertain, true, "batch PeerStopped must set uncertain:true");
    assert.equal(uncRes.results[1].uncertain, true, "legacy per-item PeerStopped must set uncertain:true");
    assert.equal(uncRes.results[2].notSent, true, "subsequent item on same legacy peer must not be sent after uncertain failure");
    assert.equal(legacyCallOrder.length, 1, "legacy fallback must halt after first uncertain failure");

    // 4c. Dismissing a proposal with markCross:true on an already classified & locked chat must preserve its existing project & lock!
    const lockedT = local.store.openThread("stillfail", "CHAT", "999.1", null, "ada@example.com");
    local.store.setThreadClassification(lockedT.id, { project: "monoid", lock: true, force: true });
    const [lockedPropN] = local.store.insertMessage({
      thread: lockedT.id, ts: "999.2", authorKind: "agent", author: l1, text: "propose", attachments: [],
      proposal: { id: "prop-locked-dismiss", name: "other-proj", status: "pending" },
    });
    const dismissRes = local.store.resolveProposal(lockedT.id, lockedPropN, {
      action: "dismiss", markCross: true, resolvedBy: "ada@example.com",
    });
    assert.equal(dismissRes.proposal.status, "dismissed");
    assert.equal(local.store.getThread(lockedT.id)?.project, "monoid");
    assert.equal(local.store.getThread(lockedT.id)?.projectLocked, true);

    // 5. Merge peer timeout is recorded as "error" (NOT "offline") and stays pending in pendingPeers for retry!
    let timeoutOnce = true;
    local.hub.onPeer(async (target: string, request: any, ws?: string | null) => {
      if (target === "" && request?.method === "peers") {
        return {
          workspace: ws ?? "ws-1",
          current: true,
          stations: [
            { id: "st-local", name: "local", online: true, mode: "full" },
            { id: "st-new", name: "Tokyo", online: true, mode: "full" },
          ],
        };
      }
      if (target === "st-new" && request?.method === THREAD_CLASSIFY && request?.rename) {
        if (timeoutOnce) {
          timeoutOnce = false;
          throw new Error("peer st-new timed out");
        }
        return classifyForPeer(peerNew.hub, request, ws ?? "ws-1");
      }
      if (target === "st-new" && request?.method === PROJECTS_NAMES) return projectNamesForPeer(peerNew.hub, ws ?? "ws-1");
      throw new Error(`unexpected ${target} ${request?.method}`);
    });
    await updateProjectInfo(local.hub.config().agentHome, "ws-1", "ws-1", { name: "merge-src", now: 1001 });
    await updateProjectInfo(local.hub.config().agentHome, "ws-1", "ws-1", { name: "merge-dst", now: 1002 });
    const mergeRes = JSON.parse(await projectManage(local.hub, l1, {
      action: "merge",
      args: { from: "merge-src", to: "merge-dst" },
    }));
    assert.equal(mergeRes.peers[0].status, "error");
    const evs = local.store.listProjectRenameEvents("ws-1");
    const mergeEv = evs.find((e) => e.from === "merge-src" && e.to === "merge-dst");
    assert.ok(mergeEv, "merge event recorded");
    const mergeFull = local.store.getProjectRenameEvent(mergeEv!.seq);
    assert.deepEqual(mergeFull?.pendingPeers, ["st-new"], "timed-out peer must remain pending for continuation retry");
  } finally {
    await local.close();
    await peerNew.close();
    await peerLegacy.close();
  }
});
