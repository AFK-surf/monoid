// Workspace-shared sidebar folders (`workspaceSettings.sharedFolders`):
// - Shared folder doc stored under `user_folders(ws, "*shared*")`, readable by all workspace members, writable by non-viewers.
// - Shared folder pins stored under `pins(viewer = "*shared*")` with workspace-wide SSE fanout (`sharedFolder: true`).
// - Top-level pins stay personal (`viewer = email, folder = NULL`), allowed for viewers, and take precedence over shared folder pins.
// - Switching Personal -> Shared -> Personal preserves personal folders and personal folder pins without data loss.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SHARED_FOLDERS_SUB, SHARED_FOLDER_VIEWER } from "../../shared/workspace-settings.ts";
import { Admin } from "../src/api/admin.ts";
import type { Request } from "../src/api/request.ts";
import { FolderOrganizeProposals } from "../src/folders/proposals.ts";
import { Store, type StoreChange } from "../src/store/store.ts";
import { chatMarks } from "./reference/views.ts";
import { openStore as openRefStore } from "./reference/store.ts";

const WS = "w1";
const owner = { sub: "u-owner", email: "owner@example.com", name: "Owner", role: "owner", workspace: WS, device: "d1", home: true };
const member = { sub: "u-member", email: "member@example.com", name: "Member", role: "member", workspace: WS, device: "d2", home: true };
const viewer = { sub: "u-viewer", email: "viewer@example.com", name: "Viewer", role: "viewer", workspace: WS, device: "d3", home: true };
const otherWs = { sub: "u-other", email: "other@example.com", name: "Other", role: "owner", workspace: "w2", device: "d4", home: false };

const readers: any = { names: new Map(), read: async (op: string, a: any) => JSON.stringify({ op, id: a.id }) };

function makeRig() {
  const store = Store.open(":memory:", null);
  store.insertSession({ key: "s1", connect: "ds", runtime: "claude", profile: "cc", workspace: "/w/s1", token: "t1", createdAt: 1, lastActiveAt: 1, ws: WS, createdBy: owner.email, createdBySub: owner.sub });
  store.insertSession({ key: "s2", connect: "ds", runtime: "claude", profile: "cc", workspace: "/w/s2", token: "t2", createdAt: 2, lastActiveAt: 2, ws: "w2", createdBy: otherWs.email, createdBySub: otherWs.sub });
  const told: { event: string; data: unknown; key?: string; to?: unknown }[] = [];
  const changes: StoreChange[] = [];
  store.subscribe((c) => changes.push(c));
  const events: any = {
    eventHead: () => "1.1",
    tell: (event: string, data: unknown, key?: string, to?: unknown) => {
      told.push({ event, data, key, to });
    },
  };
  const admin = new Admin(readers, { store, events });
  const ask = async (who: typeof owner, method: string, path: string, body?: unknown) => {
    const r: Request = {
      method,
      path,
      query: [],
      headers: {},
      body: Buffer.from(body === undefined ? "" : JSON.stringify(body)),
      viewer: who,
      lang: "en",
    };
    const a = await admin.handle(r);
    return { status: a.status, body: JSON.parse(String(a.body)) };
  };
  return { store, told, changes, ask };
}

test("shared folders: shared doc CRUD, viewer 403, shared pins, personal top-level coexistence, and non-destructive toggle", async () => {
  const { store, told, changes, ask } = makeRig();

  // 1. Personal mode first: owner creates a personal folder and pins s1 into it.
  const personalDoc = { folders: { f_mine: { id: "f_mine", name: "Mine", rev: 1, updatedAt: 10 } } };
  assert.equal((await ask(owner, "PUT", "/folders", personalDoc)).status, 200);
  assert.equal((await ask(owner, "PUT", "/sessions/s1/pin", { folder: "f_mine" })).status, 200);
  assert.deepEqual((await ask(member, "GET", "/folders")).body, { folders: {} });

  // 2. Enable sharedFolders on w1.
  store.putWorkspaceSettings(WS, JSON.stringify({ agyFileInput: false, sharedFolders: true, rev: 1, at: 100 }));
  assert.equal(store.sharedFolders(WS), true);
  assert.equal(store.sharedFolders("w2"), false);

  // Shared folders start clean (personal folders do not leak into shared doc).
  assert.deepEqual((await ask(owner, "GET", "/folders")).body, { folders: {} });
  assert.deepEqual((await ask(viewer, "GET", "/folders")).body, { folders: {} });

  // 3. Viewer cannot write shared folders (403 station.refused.readOnly).
  const teamDoc = { folders: { f_team: { id: "f_team", name: "Team", prompt: "Team rules.", rev: 1, updatedAt: 20 } } };
  const vPut = await ask(viewer, "PUT", "/folders", teamDoc);
  assert.equal(vPut.status, 403);
  assert.equal(vPut.body.errorCode?.key, "station.refused.readOnly");

  // 4. Member creates a shared folder -> stored under *shared*, broadcast to workspace, visible to owner & viewer.
  told.length = 0;
  assert.equal((await ask(member, "PUT", "/folders", teamDoc)).status, 200);
  const teamRec = store.userFolders(WS, SHARED_FOLDERS_SUB).folders.f_team;
  assert.ok(teamRec && "name" in teamRec && teamRec.name === "Team");
  assert.equal(told.some((t) => t.event === "folders" && (t.to as any)?.workspace === WS && (t.to as any)?.subs === undefined), true);
  assert.equal((await ask(owner, "GET", "/folders")).body.folders.f_team.name, "Team");
  assert.equal((await ask(viewer, "GET", "/folders")).body.folders.f_team.name, "Team");

  // 5. Viewer cannot assign chat to a shared folder, but CAN pin/unpin a personal top-level pin.
  const vPinShared = await ask(viewer, "PUT", "/sessions/s1/pin", { folder: "f_team" });
  assert.equal(vPinShared.status, 403, JSON.stringify(vPinShared.body));
  assert.equal(vPinShared.body.errorCode?.key, "station.refused.readOnly");

  // Member assigns s1 to shared folder f_team -> stored under *shared*, emits workspace-shared pin change.
  changes.length = 0;
  assert.equal((await ask(member, "PUT", "/sessions/s1/pin", { folder: "f_team" })).status, 200);
  assert.equal(changes.some((c) => c.type === "pins" && c.viewer === SHARED_FOLDER_VIEWER && c.sharedFolder === true && c.ws === WS && c.folder === "f_team"), true);

  // Viewer pins s1 to their personal top-level pins -> allowed, personal only, does not touch *shared*.
  changes.length = 0;
  assert.equal((await ask(viewer, "PUT", "/sessions/s1/pin", { folder: null })).status, 200);
  assert.equal(changes.some((c) => c.type === "pins" && c.viewer === viewer.email && !c.sharedFolder && c.folder === null), true);

  // Viewer unpins their personal top-level pin -> reveals underlying shared folder f_team in their personal event.
  changes.length = 0;
  assert.equal((await ask(viewer, "DELETE", "/sessions/s1/pin")).status, 200);
  assert.equal(changes.some((c) => c.type === "pins" && c.viewer === viewer.email && !c.sharedFolder && c.folder === "f_team"), true);

  // Viewer now trying to remove s1 from shared folder gets 403.
  const vUnpinShared = await ask(viewer, "DELETE", "/sessions/s1/pin");
  assert.equal(vUnpinShared.status, 403);
  assert.equal(vUnpinShared.body.errorCode?.key, "station.refused.readOnly");

  // 6. Batch-pin honors effective state (personal top-level pin over shared folder) and refuses viewer on shared writes.
  assert.equal((await ask(member, "PUT", "/sessions/s1/pin", { folder: null })).status, 200);
  const skipped = await ask(member, "POST", "/sessions/batch-pin", {
    items: [{ session: "s1", pinned: false, folder: null, expectPinned: true, expectFolder: "f_team" }],
  });
  assert.equal(skipped.status, 200);
  assert.equal(skipped.body.skipped, 1);
  // Member removes personal top-level pin via batch-pin -> succeeds, leaving *shared* intact.
  const unpinTop = await ask(member, "POST", "/sessions/batch-pin", {
    items: [{ session: "s1", pinned: false, folder: null, expectPinned: true, expectFolder: null }],
  });
  assert.equal(unpinTop.status, 200);
  assert.equal(unpinTop.body.applied, 1);

  // 7. New session with initialFolder in shared mode writes *shared* pin and resolves shared folder instructions.
  store.insertSession({
    key: "s3",
    connect: "ds",
    runtime: "claude",
    profile: "cc",
    workspace: "/w/s3",
    token: "t3",
    createdAt: 3,
    lastActiveAt: 3,
    ws: WS,
    createdBy: member.email,
    createdBySub: member.sub,
    initialFolder: "f_team",
  });
  assert.equal(store.initialFolder("s3")?.prompt, "Team rules.");
  const s3Pin = (store.db.prepare("SELECT viewer, folder FROM pins WHERE session = 's3'").all() as { viewer: string; folder: string }[]).map((r) => ({ ...r }));
  assert.deepEqual(s3Pin, [{ viewer: SHARED_FOLDER_VIEWER, folder: "f_team" }]);

  // 8. FolderOrganizeProposals.list reads shared folders & shared pins in shared mode.
  const proposals = new FolderOrganizeProposals({
    db: store.db,
    hub: { store } as any,
    selfId: () => "st1",
    homeWs: () => WS,
  } as any);
  const listed = JSON.parse(proposals.list("s1", WS));
  assert.equal(listed.sharedFolders, true);
  assert.equal(listed.folders.length, 1);
  assert.equal(listed.folders[0].id, "f_team");
  assert.equal(listed.pins.some((p: any) => p.session === "s1" && p.folder === "f_team"), true);

  // 9. Tombstoning shared folder clears *shared* pins for w1 only and emits shared unpin changes.
  changes.length = 0;
  const goneTeam = { folders: { f_team: { id: "f_team", gone: true, rev: 2, updatedAt: 30 } } };
  assert.equal((await ask(owner, "PUT", "/folders", goneTeam)).status, 200);
  assert.equal(changes.some((c) => c.type === "pins" && c.viewer === SHARED_FOLDER_VIEWER && c.sharedFolder === true && c.session === "s1" && c.at === null), true);

  // 10. Switching back to personal mode restores owner's personal folder and personal folder pin untouched.
  store.putWorkspaceSettings(WS, JSON.stringify({ agyFileInput: false, rev: 2, at: 200 }));
  assert.equal(store.sharedFolders(WS), false);
  assert.equal((await ask(owner, "GET", "/folders")).body.folders.f_mine.name, "Mine");
  const ownerPins = store.db.prepare("SELECT folder FROM pins WHERE viewer = ? AND session = 's1'").get(owner.email) as { folder: string } | undefined;
  assert.equal(ownerPins?.folder, "f_mine");

  store.close();
});

test("reference chatMarks view reads personal top-level pins + *shared* folder pins in shared mode with workspace isolation", () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-shared-folders-"));
  const store = Store.open(join(dir, "stillfail.db"), null);
  try {
    store.insertSession({ key: "s1", connect: "ds", runtime: "claude", profile: "cc", workspace: "/w/s1", token: "t1", createdAt: 1, lastActiveAt: 1, ws: WS });
    store.insertSession({ key: "s2", connect: "ds", runtime: "claude", profile: "cc", workspace: "/w/s2", token: "t2", createdAt: 2, lastActiveAt: 2, ws: WS });
    store.insertSession({ key: "s_other", connect: "ds", runtime: "claude", profile: "cc", workspace: "/w/s3", token: "t3", createdAt: 3, lastActiveAt: 3, ws: "w2" });
    // Personal folder pin on s1, personal top-level pin on s2.
    store.setPin(member.email, "s1", true, "f_old_personal");
    store.setPin(member.email, "s2", true, null);
    // Enable sharedFolders on w1 and add shared folder pins on s1, s2, and w2's s_other.
    store.putWorkspaceSettings(WS, JSON.stringify({ agyFileInput: false, sharedFolders: true, rev: 1, at: 100 }));
    store.setPin(owner.email, "s1", true, "f_team", { ws: WS });
    store.setPin(owner.email, "s2", true, "f_team", { ws: WS });
    store.db.prepare("INSERT INTO pins (viewer, session, at, folder) VALUES (?, 's_other', 50, 'f_w2')").run(SHARED_FOLDER_VIEWER);

    const refStore = openRefStore(dir);
    try {
      const marks = chatMarks(refStore, member as any, null, true) as any;
      // s1 shows shared folder f_team (NOT old personal folder f_old_personal).
      assert.equal(marks.pinFolders?.s1?.folder, "f_team");
      assert.equal(marks.pins?.s1, undefined);
      // s2 keeps member's personal top-level pin (takes precedence over shared folder f_team).
      assert.notEqual(marks.pins?.s2, undefined);
      assert.equal(marks.pinFolders?.s2, undefined);
      // w2's shared pin never leaks to w1 member.
      assert.equal(marks.pinFolders?.s_other, undefined);
    } finally {
      refStore.db.close();
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
