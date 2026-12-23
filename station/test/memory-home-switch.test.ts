// A station whose home workspace changes (src/share/memory.ts, sessions/agent-home.ts `workspaceAgentHomePath`): a
// workspace it joined takes over as its home one, so that workspace's memory is in the agents' home itself from now on
// instead of workspaces/<id>, where the old home workspace's MEMORY.md and skills still are. Neither workspace may take
// the other's files for edits of its own: nothing is deleted or overwritten in either, and the other stations keep all
// they had.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Cloud } from "../src/cloud/state.ts";
import { Refused } from "../src/api/request.ts";
import { workspaceAgentHomePath } from "../src/sessions/agent-home.ts";
import { MemorySync } from "../src/share/memory.ts";

const S = "a".repeat(64); // the station whose home changes
const T = "b".repeat(64); // a station of ws-2 alone
const U = "c".repeat(64); // a station of ws-1 alone

type St = { id: string; name: string; data: string; home: string; state: any; sync: MemorySync; live?: boolean };

function world() {
  const all = new Map<string, St>();
  const roster = (ws: string) => (ws === "ws-1" ? [{ id: S, name: "station-s" }, { id: U, name: "station-u" }] : [{ id: S, name: "station-s" }, { id: T, name: "station-t" }]);
  const joined = (ws: string) => ({ workspace: ws, workspace_name: ws, name: "station-s", peers: roster(ws), revocations: [] });
  const cloudOf = (st: St) =>
    Object.defineProperties(Object.create(Cloud.prototype), Object.getOwnPropertyDescriptors({
      peersCurrent: true,
      lock: null,
      get state() {
        return st.state;
      },
      leftOut() {
        return null;
      },
      rosterOf() {
        return null;
      },
      listen() {
        return () => {};
      },
    })) as Cloud;
  const make = (st: St) =>
    new MemorySync({
      data: st.data,
      cloud: cloudOf(st),
      agentHome: () => st.home,
      still: st.live !== true,
      ask: async (to, ws, request) => {
        const other = all.get(to);
        if (!other) throw new Error("peer unavailable");
        if (other.sync === undefined || other.state.workspace !== ws && !(other.state.joined ?? []).some((j: any) => j.workspace === ws)) throw new Error("peer unavailable");
        return JSON.parse(JSON.stringify(await other.sync.handle(st.id, request, ws)));
      },
    });
  const add = (id: string, name: string, state: any) => {
    const data = mkdtempSync(join(tmpdir(), "memory-home-"));
    const home = join(data, "agent");
    mkdirSync(join(home, "skills"), { recursive: true });
    const st: St = { id, name, data, home, state: { station: id, name, ...state }, sync: undefined as any };
    st.sync = make(st);
    all.set(id, st);
    return st;
  };
  return {
    all,
    joined,
    roster,
    add,
    async restart(st: St) {
      await st.sync.stop();
      st.sync = make(st);
    },
    async level(...order: St[]) {
      for (const st of order) await st.sync.levelNow();
    },
    async done() {
      for (const st of all.values()) {
        await st.sync.stop();
        rmSync(st.data, { recursive: true, force: true });
      }
    },
  };
}

const put = (dir: string, path: string, text: string) => {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), text);
};
const read = (dir: string, path: string) => (existsSync(join(dir, path)) ? readFileSync(join(dir, path), "utf8") : null);
const skillsIn = (dir: string) => (existsSync(join(dir, "skills")) ? readdirSync(join(dir, "skills")).filter((n) => !n.startsWith("stillfail-")).sort() : []);
const kept = (st: St, ws: string) => JSON.parse(readFileSync(join(st.data, "share", "memory", `${ws}.json`), "utf8"));
const skill = (n: string, ws: string) => `---\nname: ${n}\ndescription: ${ws} ${n}\n---\n\n${ws} ${n} body\n`;

test("a joined workspace taking over as the station's home takes none of the old home's files for its own edits", async () => {
  const w = world();
  try {
    const s = w.add(S, "station-s", { workspace: "ws-1", workspace_name: "ws-1", peers: w.roster("ws-1"), revocations: [], joined: [w.joined("ws-2")] });
    const t = w.add(T, "station-t", { workspace: "ws-2", workspace_name: "ws-2", peers: w.roster("ws-2"), revocations: [], joined: [] });
    const u = w.add(U, "station-u", { workspace: "ws-1", workspace_name: "ws-1", peers: w.roster("ws-1"), revocations: [], joined: [] });

    // ws-1 (S's home): its MEMORY.md and a few skills in S's agents' home, shared with U.
    put(s.home, "MEMORY.md", "# ws-1\n- ws-1 rule\n");
    const old = ["alpha", "beta", "gamma"];
    for (const n of old) put(s.home, `skills/${n}/SKILL.md`, skill(n, "ws-1"));
    // ws-2: its MEMORY.md and 210 skills, made on T, brought to S's workspaces/ws-2.
    put(t.home, "MEMORY.md", "# ws-2\n- ws-2 rule\n");
    const many = Array.from({ length: 210 }, (_, i) => `team-${String(i).padStart(3, "0")}`);
    for (const n of many) put(t.home, `skills/${n}/SKILL.md`, skill(n, "ws-2"));
    await w.level(t, s, u, s);
    const joinedDir = join(s.home, "workspaces", "ws-2");
    assert.deepEqual(skillsIn(joinedDir), many);
    assert.deepEqual(skillsIn(u.home), old);

    // ws-2 takes over as S's home (cloud/state.ts `succeed`, the old home kept as a joined one); S starts again.
    s.state = { ...s.state, workspace: "ws-2", workspace_name: "ws-2", peers: w.roster("ws-2"), joined: [w.joined("ws-1")] };
    await w.restart(s);
    await w.level(s, t, u, s, t, u);

    // ws-2 everywhere as it was: no deletion made, no MEMORY.md of ws-1's.
    assert.deepEqual(skillsIn(t.home), many, "T keeps every skill of ws-2");
    assert.equal(read(t.home, "MEMORY.md"), "# ws-2\n- ws-2 rule\n");
    assert.deepEqual(skillsIn(s.home), many, "S's agents' home is ws-2's now");
    assert.equal(read(s.home, "MEMORY.md"), "# ws-2\n- ws-2 rule\n");
    for (const [path, r] of Object.entries<any>(kept(t, "ws-2").files)) assert.notEqual(r.hash, "", `${path} not deleted in ws-2`);
    for (const [path, r] of Object.entries<any>(kept(s, "ws-2").files)) assert.notEqual(r.hash, "", `${path} not deleted in ws-2 on S`);
    // ws-1 as it was too, on U and in S's workspaces/ws-1.
    assert.deepEqual(skillsIn(u.home), old, "U keeps every skill of ws-1");
    assert.equal(read(u.home, "MEMORY.md"), "# ws-1\n- ws-1 rule\n");
    assert.deepEqual(skillsIn(join(s.home, "workspaces", "ws-1")), old);
    assert.equal(read(join(s.home, "workspaces", "ws-1"), "MEMORY.md"), "# ws-1\n- ws-1 rule\n");
    for (const [path, r] of Object.entries<any>(kept(u, "ws-1").files)) assert.notEqual(r.hash, "", `${path} not deleted in ws-1`);
    // And an edit on S afterwards goes to ws-2 as one.
    put(s.home, "skills/team-000/SKILL.md", skill("team-000", "ws-2 edited"));
    await w.level(s);
    assert.equal(read(t.home, "skills/team-000/SKILL.md"), skill("team-000", "ws-2 edited"));
    assert.deepEqual(skillsIn(t.home), many);
  } finally {
    await w.done();
  }
});

test("a station entering a workspace with another workspace's files in its agents' home gives none of them to it", async () => {
  const w = world();
  try {
    const s = w.add(S, "station-s", { workspace: "ws-1", workspace_name: "ws-1", peers: [{ id: S, name: "station-s" }], revocations: [], joined: [] });
    const t = w.add(T, "station-t", { workspace: "ws-2", workspace_name: "ws-2", peers: [{ id: S, name: "station-s" }, { id: T, name: "station-t" }], revocations: [], joined: [] });
    put(s.home, "MEMORY.md", "# ws-1\n- ws-1 secret rule\n");
    put(s.home, "skills/private/SKILL.md", skill("private", "ws-1"));
    put(t.home, "MEMORY.md", "# ws-2\n- ws-2 rule\n");
    put(t.home, "skills/shared/SKILL.md", skill("shared", "ws-2"));
    await w.level(s, t);
    assert.ok(existsSync(join(s.data, "share", "memory", "ws-1.json")));

    // S is enrolled anew in ws-2 alone (ws-1 gone from it), its agents' home still holding ws-1's files.
    s.state = { ...s.state, workspace: "ws-2", workspace_name: "ws-2", peers: w.roster("ws-2"), joined: [] };
    await w.restart(s);
    await w.level(s, t, s, t);

    assert.deepEqual(skillsIn(t.home), ["shared"], "nothing of ws-1's reaches ws-2");
    assert.equal(read(t.home, "MEMORY.md"), "# ws-2\n- ws-2 rule\n");
    assert.deepEqual(skillsIn(s.home), ["shared"]);
    assert.equal(read(s.home, "MEMORY.md"), "# ws-2\n- ws-2 rule\n");
    // ws-1's files are kept aside on S, not lost.
    const aside = join(s.data, "share", "memory", "aside");
    const found = readdirSync(aside, { recursive: true }).map(String);
    assert.ok(found.some((p) => p.endsWith(join("private", "SKILL.md"))), `ws-1's skill kept aside: ${found.join(", ")}`);
    assert.ok(found.some((p) => p.endsWith("MEMORY.md")));
  } finally {
    await w.done();
  }
});

test("re-enrolling back to ws-1 with stale dir='' prevents ws-2 leakage and demoted ws-1 restores without deletions", async () => {
  const w = world();
  try {
    const s = w.add(S, "station-s", { workspace: "ws-1", workspace_name: "ws-1", peers: w.roster("ws-1"), revocations: [], joined: [w.joined("ws-2")] });
    const t = w.add(T, "station-t", { workspace: "ws-2", workspace_name: "ws-2", peers: w.roster("ws-2"), revocations: [], joined: [] });
    const u = w.add(U, "station-u", { workspace: "ws-1", workspace_name: "ws-1", peers: w.roster("ws-1"), revocations: [], joined: [] });

    put(s.home, "MEMORY.md", "# ws-1\n- ws-1 rule\n");
    put(s.home, "skills/alpha/SKILL.md", skill("alpha", "ws-1"));
    put(t.home, "MEMORY.md", "# ws-2\n- ws-2 secret\n");
    put(t.home, "skills/beta/SKILL.md", skill("beta", "ws-2"));
    await w.level(s, t, u, s);
    assert.equal(kept(s, "ws-1").dir, "");
    assert.deepEqual(skillsIn(u.home), ["alpha"]);

    // ws-2 takes over S as sole home; ws-1 is not looked at in workspaces/ws-1.
    s.state = { ...s.state, workspace: "ws-2", workspace_name: "ws-2", peers: w.roster("ws-2"), joined: [] };
    await w.restart(s);
    await w.level(s, t, s);
    assert.equal(read(s.home, "MEMORY.md"), "# ws-2\n- ws-2 secret\n");
    assert.deepEqual(skillsIn(s.home), ["beta"]);
    assert.equal(kept(s, "ws-1").dir, "evicted", "ws-1 evicted to dir: evicted when ws-2 takes root");
    assert.equal(readFileSync(join(s.data, "share", "memory", "root-owner"), "utf8"), "ws-2");

    // Simulate pre-fix stale ws-1.json still claiming dir: "" while root-owner is ws-2.
    const ws1File = join(s.data, "share", "memory", "ws-1.json");
    const staleWs1 = JSON.parse(readFileSync(ws1File, "utf8"));
    staleWs1.dir = "";
    writeFileSync(ws1File, JSON.stringify(staleWs1));

    // Re-enroll S back to ws-1 (without --join): root still holds ws-2's files.
    s.state = { ...s.state, workspace: "ws-1", workspace_name: "ws-1", peers: w.roster("ws-1"), joined: [] };
    await w.restart(s);
    await w.level(s, u, s);

    assert.deepEqual(skillsIn(u.home), ["alpha"], "0 ws-2 skills leak to ws-1");
    assert.equal(read(u.home, "MEMORY.md"), "# ws-1\n- ws-1 rule\n", "ws-2 MEMORY.md does not leak to ws-1");
    assert.deepEqual(skillsIn(s.home), ["alpha"], "ws-1 restored from blobs into root");
    assert.equal(read(s.home, "MEMORY.md"), "# ws-1\n- ws-1 rule\n");
    assert.equal(kept(s, "ws-2").dir, "evicted", "ws-2 evicted to dir: evicted");
    assert.equal(readFileSync(join(s.data, "share", "memory", "root-owner"), "utf8"), "ws-1");
    const aside = join(s.data, "share", "memory", "aside");
    const asideFiles = readdirSync(aside, { recursive: true }).map(String);
    assert.ok(asideFiles.some((p) => p.endsWith(join("beta", "SKILL.md"))), `ws-2 skill moved aside: ${asideFiles.join(", ")}`);

    // Demoted-to-joined protection: ws-2 takes root again (evicting ws-1 to dir: null), then ws-1 is re-joined at empty workspaces/ws-1.
    s.state = { ...s.state, workspace: "ws-2", workspace_name: "ws-2", peers: w.roster("ws-2"), joined: [] };
    await w.restart(s);
    await w.level(s, t, s);
    assert.equal(kept(s, "ws-1").dir, "evicted");
    assert.ok(!existsSync(join(s.home, "workspaces", "ws-1")));

    s.state = { ...s.state, workspace: "ws-2", workspace_name: "ws-2", peers: w.roster("ws-2"), joined: [w.joined("ws-1")] };
    await w.restart(s);
    await w.level(s, u, s, u);
    assert.deepEqual(skillsIn(u.home), ["alpha"], "demoted ws-1 emits 0 deletions to U");
    assert.equal(read(u.home, "MEMORY.md"), "# ws-1\n- ws-1 rule\n");
    assert.deepEqual(skillsIn(join(s.home, "workspaces", "ws-1")), ["alpha"], "ws-1 restored into workspaces/ws-1 from blobs");
    assert.equal(read(join(s.home, "workspaces", "ws-1"), "MEMORY.md"), "# ws-1\n- ws-1 rule\n");
    for (const [path, r] of Object.entries<any>(kept(u, "ws-1").files)) assert.notEqual(r.hash, "", `${path} not deleted on U`);
  } finally {
    await w.done();
  }
});

test("legacy index missing dir field triggers placement when another workspace claims root", async () => {
  const w = world();
  try {
    const s = w.add(S, "station-s", { workspace: "ws-1", workspace_name: "ws-1", peers: w.roster("ws-1"), revocations: [], joined: [w.joined("ws-2")] });
    const t = w.add(T, "station-t", { workspace: "ws-2", workspace_name: "ws-2", peers: w.roster("ws-2"), revocations: [], joined: [] });
    const u = w.add(U, "station-u", { workspace: "ws-1", workspace_name: "ws-1", peers: w.roster("ws-1"), revocations: [], joined: [] });

    put(s.home, "MEMORY.md", "# ws-1\n- ws-1 legacy\n");
    put(s.home, "skills/alpha/SKILL.md", skill("alpha", "ws-1"));
    put(t.home, "MEMORY.md", "# ws-2\n- ws-2 active\n");
    put(t.home, "skills/beta/SKILL.md", skill("beta", "ws-2"));
    await w.level(s, t, u, s);

    // Move ws-2 into root, then strip `dir` from ws-1.json and remove root-owner to simulate pre-dir legacy index.
    s.state = { ...s.state, workspace: "ws-2", workspace_name: "ws-2", peers: w.roster("ws-2"), joined: [] };
    await w.restart(s);
    await w.level(s, t, s);
    const ws1File = join(s.data, "share", "memory", "ws-1.json");
    const legacyWs1 = JSON.parse(readFileSync(ws1File, "utf8"));
    delete legacyWs1.dir;
    writeFileSync(ws1File, JSON.stringify(legacyWs1));
    rmSync(join(s.data, "share", "memory", "root-owner"), { force: true });

    // Switch back to ws-1: ws-1 has dir===undefined && !fresh, while ws-2.json claims dir==="".
    s.state = { ...s.state, workspace: "ws-1", workspace_name: "ws-1", peers: w.roster("ws-1"), joined: [] };
    await w.restart(s);
    await w.level(s, u, s);

    assert.deepEqual(skillsIn(u.home), ["alpha"], "0 ws-2 files leak to ws-1");
    assert.equal(read(u.home, "MEMORY.md"), "# ws-1\n- ws-1 legacy\n");
    assert.deepEqual(skillsIn(s.home), ["alpha"]);
    assert.equal(kept(s, "ws-1").dir, "");
    assert.equal(kept(s, "ws-2").dir, "evicted");
    assert.equal(readFileSync(join(s.data, "share", "memory", "root-owner"), "utf8"), "ws-1");
  } finally {
    await w.done();
  }
});

test("ws !== null with home === null fails closed in workspaceAgentHomePath and MemorySync", async () => {
  const w = world();
  try {
    const s = w.add(S, "station-s", { workspace: "ws-1", workspace_name: "ws-1", peers: w.roster("ws-1"), revocations: [], joined: [] });
    assert.equal(workspaceAgentHomePath(s.home, null, null), s.home, "unenrolled local session (ws=null) still uses agentHome");
    assert.throws(() => workspaceAgentHomePath(s.home, "ws-1", null), /station not enrolled/);

    put(s.home, "MEMORY.md", "# root untouched\n");
    s.state = null;
    await w.restart(s);
    await assert.rejects(
      () => s.sync.edit("ws-1", "MEMORY.md", "# overwritten\n", null),
      (err: unknown) => err instanceof Refused && err.status === 503 && err.message === "station not enrolled",
    );
    await assert.rejects(
      () => s.sync.create("ws-1", "rogue", "# rogue\n"),
      (err: unknown) => err instanceof Refused && err.status === 503 && err.message === "station not enrolled",
    );
    assert.equal(read(s.home, "MEMORY.md"), "# root untouched\n", "root MEMORY.md untouched when home is null");
    assert.deepEqual(skillsIn(s.home), [], "no skill created in root when home is null");
  } finally {
    await w.done();
  }
});

test("upgrade with dual dir='', healthy single-workspace upgrade, and corrupt root-owner self-repair", async () => {
  const w = world();
  try {
    // 1. Dual dir: "" with no root-owner: keeps matching ws-1 files, moves foreign files aside, evicts ws-2 to null, writes root-owner.
    const s = w.add(S, "station-s", { workspace: "ws-1", workspace_name: "ws-1", peers: w.roster("ws-1"), revocations: [], joined: [w.joined("ws-2")] });
    const t = w.add(T, "station-t", { workspace: "ws-2", workspace_name: "ws-2", peers: w.roster("ws-2"), revocations: [], joined: [] });
    const u = w.add(U, "station-u", { workspace: "ws-1", workspace_name: "ws-1", peers: w.roster("ws-1"), revocations: [], joined: [] });

    put(s.home, "MEMORY.md", "# ws-1\n- ws-1 rule\n");
    put(s.home, "skills/alpha/SKILL.md", skill("alpha", "ws-1"));
    put(t.home, "MEMORY.md", "# ws-2\n- ws-2 rule\n");
    put(t.home, "skills/beta/SKILL.md", skill("beta", "ws-2"));
    await w.level(s, t, u, s);

    // Simulate pre-upgrade dual dir: "" without root-owner and a foreign skill sitting in root.
    const ws2File = join(s.data, "share", "memory", "ws-2.json");
    const ws2Json = JSON.parse(readFileSync(ws2File, "utf8"));
    ws2Json.dir = "";
    writeFileSync(ws2File, JSON.stringify(ws2Json));
    rmSync(join(s.data, "share", "memory", "root-owner"), { force: true });
    put(s.home, "skills/beta/SKILL.md", skill("beta", "ws-2"));

    s.state = { ...s.state, workspace: "ws-1", workspace_name: "ws-1", peers: w.roster("ws-1"), joined: [] };
    await w.restart(s);
    await w.level(s, u, s);
    assert.deepEqual(skillsIn(u.home), ["alpha"], "foreign beta does not leak to ws-1");
    assert.deepEqual(skillsIn(s.home), ["alpha"], "matching ws-1 files stay in root");
    assert.equal(read(s.home, "MEMORY.md"), "# ws-1\n- ws-1 rule\n");
    assert.equal(kept(s, "ws-2").dir, "evicted", "conflicting ws-2 evicted to dir: evicted");
    assert.equal(readFileSync(join(s.data, "share", "memory", "root-owner"), "utf8"), "ws-1");

    // Switching back to ws-2 triggers placement cleanly with zero cross-contamination.
    s.state = { ...s.state, workspace: "ws-2", workspace_name: "ws-2", peers: w.roster("ws-2"), joined: [] };
    await w.restart(s);
    await w.level(s, t, s);
    assert.deepEqual(skillsIn(t.home), ["beta"], "ws-2 has only beta");
    assert.equal(read(t.home, "MEMORY.md"), "# ws-2\n- ws-2 rule\n");
    assert.deepEqual(skillsIn(s.home), ["beta"]);
    assert.equal(kept(s, "ws-1").dir, "evicted");
    assert.equal(readFileSync(join(s.data, "share", "memory", "root-owner"), "utf8"), "ws-2");

    // 2. Healthy single-workspace upgrade (no root-owner, no other *.json): preserves local unrecorded edits without moving aside.
    const solo = w.add("d".repeat(64), "station-solo", { workspace: "ws-1", workspace_name: "ws-1", peers: [{ id: "d".repeat(64), name: "station-solo" }, { id: U, name: "station-u" }], revocations: [], joined: [] });
    u.state = { ...u.state, peers: [{ id: "d".repeat(64), name: "station-solo" }, { id: U, name: "station-u" }] };
    await w.level(solo, u);
    rmSync(join(solo.data, "share", "memory", "root-owner"), { force: true });
    put(solo.home, "MEMORY.md", "# ws-1\n- ws-1 rule\n- local unrecorded edit\n");
    put(solo.home, "skills/local-draft/SKILL.md", skill("local-draft", "ws-1"));
    await w.restart(solo);
    await w.level(solo, u);
    assert.ok(!existsSync(join(solo.data, "share", "memory", "aside")), "single-workspace upgrade does not move local edits aside");
    assert.ok(read(u.home, "MEMORY.md")?.includes("- local unrecorded edit"), "local edit synced to U");
    assert.ok(skillsIn(u.home).includes("local-draft"), "local draft skill synced to U");
    assert.equal(readFileSync(join(solo.data, "share", "memory", "root-owner"), "utf8"), "ws-1");

    // 3. Corrupt root-owner fails closed and self-repairs via #placed.
    writeFileSync(join(solo.data, "share", "memory", "root-owner"), "../bad owner!\n");
    put(solo.home, "skills/stray/SKILL.md", skill("stray", "foreign"));
    await w.restart(solo);
    await w.level(solo, u);
    assert.ok(!skillsIn(u.home).includes("stray"), "corrupt root-owner prevents stray file from syncing");
    assert.ok(!skillsIn(solo.home).includes("stray"), "stray file moved aside on self-repair");
    assert.equal(readFileSync(join(solo.data, "share", "memory", "root-owner"), "utf8"), "ws-1", "root-owner repaired to ws-1");
  } finally {
    await w.done();
  }
});

test("live #lookAll places solo new home workspace with 0 peers so re-enroll leaks nothing", async () => {
  const w = world();
  try {
    const s = w.add(S, "station-s", { workspace: "ws-1", workspace_name: "ws-1", peers: w.roster("ws-1"), revocations: [], joined: [] });
    const u = w.add(U, "station-u", { workspace: "ws-1", workspace_name: "ws-1", peers: w.roster("ws-1"), revocations: [], joined: [] });
    put(s.home, "MEMORY.md", "# ws-1\n- r\n");
    put(s.home, "skills/alpha/SKILL.md", skill("alpha", "ws-1"));
    await w.level(s, u, s);

    // Switch live to solo ws-2 (only self in peers): start() -> #lookAll() must still place ws-2.
    s.state = { station: S, name: "station-s", workspace: "ws-2", workspace_name: "ws-2", peers: [{ id: S, name: "station-s" }], revocations: [], joined: [] };
    s.live = true;
    await w.restart(s);
    s.sync.start();
    await s.sync.written();
    assert.equal(readFileSync(join(s.data, "share", "memory", "root-owner"), "utf8"), "ws-2", "solo live home takes root-owner");
    assert.equal(kept(s, "ws-1").dir, "evicted", "ws-1 evicted when solo ws-2 takes root");
    assert.deepEqual(skillsIn(s.home), [], "ws-1 skills moved aside from root");

    await s.sync.stop();
    put(s.home, "skills/ws2secret/SKILL.md", skill("ws2secret", "ws-2"));
    s.state = { station: S, name: "station-s", workspace: "ws-1", workspace_name: "ws-1", peers: w.roster("ws-1"), revocations: [], joined: [] };
    s.live = false;
    await w.restart(s);
    await w.level(s, u);
    assert.deepEqual(skillsIn(u.home), ["alpha"], "ws2secret does not leak to ws-1");
  } finally {
    await w.done();
  }
});

test("corrupt other workspace index in share/memory does not break #claimants or root-owner write", async () => {
  const w = world();
  try {
    const s = w.add(S, "station-s", { workspace: "ws-1", workspace_name: "ws-1", peers: w.roster("ws-1"), revocations: [], joined: [] });
    put(s.home, "MEMORY.md", "# ws-1\n- r\n");
    await w.level(s);
    rmSync(join(s.data, "share", "memory", "root-owner"), { force: true });
    writeFileSync(join(s.data, "share", "memory", "ws-9.json"), "{bad");
    await w.restart(s);
    await w.level(s);
    await w.level(s);
    assert.equal(readFileSync(join(s.data, "share", "memory", "root-owner"), "utf8"), "ws-1");
  } finally {
    await w.done();
  }
});

test("crash after saving own index before evicting rival or writing root-owner emits 0 deletions", async () => {
  for (const evictBeforeCrash of [false, true]) {
    const w = world();
    try {
      const s = w.add(S, "station-s", { workspace: "ws-1", workspace_name: "ws-1", peers: w.roster("ws-1"), revocations: [], joined: [w.joined("ws-2")] });
      const u = w.add(U, "station-u", { workspace: "ws-1", workspace_name: "ws-1", peers: w.roster("ws-1"), revocations: [], joined: [] });
      put(s.home, "MEMORY.md", "# ws-1\n- r\n");
      put(s.home, "skills/alpha/SKILL.md", skill("alpha", "ws-1"));
      await w.level(s, u, s);

      // Dual dir: "", no root-owner, alpha file and blob both missing on S.
      const ws2File = join(s.data, "share", "memory", "ws-2.json");
      const ws2 = JSON.parse(readFileSync(ws2File, "utf8"));
      ws2.dir = "";
      writeFileSync(ws2File, JSON.stringify(ws2));
      rmSync(join(s.data, "share", "memory", "root-owner"), { force: true });
      rmSync(join(s.home, "skills", "alpha"), { recursive: true, force: true });
      rmSync(join(s.data, "share", "memory", "blobs", kept(s, "ws-1").files["skills/alpha/SKILL.md"].hash), { force: true });
      s.state = { ...s.state, joined: [] };

      // Simulate crash right after step (save own index with alpha forgotten), before evicting ws-2 and/or before writing root-owner.
      const ws1File = join(s.data, "share", "memory", "ws-1.json");
      const ws1 = JSON.parse(readFileSync(ws1File, "utf8"));
      delete ws1.files["skills/alpha/SKILL.md"];
      ws1.dir = "";
      writeFileSync(ws1File, JSON.stringify(ws1));
      if (evictBeforeCrash) {
        ws2.dir = "evicted";
        writeFileSync(ws2File, JSON.stringify(ws2));
      }

      await w.restart(s);
      await w.level(s, u, s);
      assert.deepEqual(skillsIn(u.home), ["alpha"], `evictBeforeCrash=${evictBeforeCrash}: U retains alpha`);
      assert.notEqual(kept(u, "ws-1").files["skills/alpha/SKILL.md"].hash, "", `evictBeforeCrash=${evictBeforeCrash}: alpha not deleted on U`);
    } finally {
      await w.done();
    }
  }
});

test("concurrent home swap does not evict joined workspace after it already placed into workspaces/<id>", async () => {
  const w = world();
  try {
    const s = w.add(S, "station-s", { workspace: "ws-1", workspace_name: "ws-1", peers: w.roster("ws-1"), revocations: [], joined: [w.joined("ws-2")] });
    const t = w.add(T, "station-t", { workspace: "ws-2", workspace_name: "ws-2", peers: w.roster("ws-2"), revocations: [], joined: [] });
    const u = w.add(U, "station-u", { workspace: "ws-1", workspace_name: "ws-1", peers: w.roster("ws-1"), revocations: [], joined: [] });
    put(s.home, "MEMORY.md", "# ws-1\n- r\n");
    put(s.home, "skills/alpha/SKILL.md", skill("alpha", "ws-1"));
    put(t.home, "MEMORY.md", "# ws-2\n- r\n");
    for (let i = 0; i < 60; i++) put(t.home, `skills/b${i}/SKILL.md`, skill(`b${i}`, "ws-2"));
    await w.level(s, t, u, s);

    s.state = { ...s.state, workspace: "ws-2", workspace_name: "ws-2", peers: w.roster("ws-2"), joined: [w.joined("ws-1")] };
    await Promise.all([s.sync.handle(U, { method: "memory.get" }, "ws-1"), s.sync.handle(T, { method: "memory.get" }, "ws-2")]);
    await s.sync.written();
    assert.equal(kept(s, "ws-1").dir, "workspaces/ws-1", "ws-1 stays placed at workspaces/ws-1");
    assert.equal(readFileSync(join(s.data, "share", "memory", "root-owner"), "utf8"), "ws-2");

    put(join(s.home, "workspaces", "ws-1"), "skills/newedit/SKILL.md", skill("newedit", "ws-1"));
    await w.level(s, u);
    assert.ok(skillsIn(u.home).includes("newedit"), "subsequent edit in workspaces/ws-1 syncs to U");
  } finally {
    await w.done();
  }
});

test("interrupted root placement writes !moving sentinel so switching back emits 0 deletions", async (ctx) => {
  if (process.getuid?.() === 0) {
    ctx.skip("root bypasses chmod 0o555");
    return;
  }
  const w = world();
  const s = w.add(S, "station-s", { workspace: "ws-1", workspace_name: "ws-1", peers: w.roster("ws-1"), revocations: [], joined: [w.joined("ws-2")] });
  const t = w.add(T, "station-t", { workspace: "ws-2", workspace_name: "ws-2", peers: w.roster("ws-2"), revocations: [], joined: [] });
  const u = w.add(U, "station-u", { workspace: "ws-1", workspace_name: "ws-1", peers: w.roster("ws-1"), revocations: [], joined: [] });
  const zetaDir = join(s.home, "skills", "zeta");
  try {
    put(s.home, "MEMORY.md", "# ws-1\n- r\n");
    put(s.home, "skills/alpha/SKILL.md", skill("alpha", "ws-1"));
    put(s.home, "skills/zeta/SKILL.md", skill("zeta", "ws-1"));
    put(t.home, "MEMORY.md", "# ws-2\n- secret\n");
    put(t.home, "skills/beta/SKILL.md", skill("beta", "ws-2"));
    await w.level(s, t, u, s);

    s.state = { ...s.state, workspace: "ws-2", workspace_name: "ws-2", peers: w.roster("ws-2"), joined: [] };
    await w.restart(s);
    chmodSync(zetaDir, 0o555);
    try {
      await assert.rejects(() => w.level(s), /EACCES|EPERM/);
    } finally {
      chmodSync(zetaDir, 0o755);
    }
    assert.equal(readFileSync(join(s.data, "share", "memory", "root-owner"), "utf8"), "!moving", "root-owner marked !moving before moving files");

    // Switch back to ws-1: must NOT hit fast-path and broadcast deletions for alpha/MEMORY.md already moved aside.
    s.state = { ...s.state, workspace: "ws-1", workspace_name: "ws-1", peers: w.roster("ws-1"), joined: [] };
    await w.restart(s);
    await w.level(s, u, s);
    assert.deepEqual(skillsIn(u.home), ["alpha", "zeta"], "U retains both alpha and zeta");
    assert.equal(read(u.home, "MEMORY.md"), "# ws-1\n- r\n", "U retains MEMORY.md");
    assert.deepEqual(skillsIn(s.home), ["alpha", "zeta"], "S restores both alpha and zeta from blobs");
    assert.equal(readFileSync(join(s.data, "share", "memory", "root-owner"), "utf8"), "ws-1", "root-owner restored to ws-1");
  } finally {
    if (existsSync(zetaDir)) chmodSync(zetaDir, 0o755);
    await w.done();
  }
});
