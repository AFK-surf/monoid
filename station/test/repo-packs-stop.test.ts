// The pack maintenance of `<data>/repos` as the station stops, and of a bare repo there (`keepAllSharedClonePacks`), as
// the Pion station's `repo_packs_stop_test.pion` says: a roll-up the stop cut short is no failure of the clone's, one
// that failed is, and a bare partial clone is kept in bounds without being taken for a shared clone.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { hearLines, type Line } from "../src/ops/log.ts";
import { type RepoGcFailure, type RepoGitRun } from "../src/ops/repo-branches.ts";
import { keepAllSharedClonePacks, listSharedClones, Upkeep } from "../src/ops/storage.ts";
import { readUpkeepState } from "../src/ops/upkeep-state.ts";
import { testClock } from "./hub-fakes.ts";

const DAY = 24 * 3_600_000;
const dirs: string[] = [];
const temp = (prefix: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
};
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/// A clone past the pack limit as git counts it: names alone.
function clonePastLimit(data: string): string {
  const repo = join(data, "repos", "demo");
  const packs = join(repo, ".git", "objects", "pack");
  mkdirSync(packs, { recursive: true });
  for (let i = 0; i < 51; i++) for (const ext of [".pack", ".idx"]) writeFileSync(join(packs, `pack-${String(i).padStart(40, "0")}${ext}`), "x");
  return repo;
}

/// A partial clone's git whose roll-up ends without its pack, `onRollUp` told as it runs.
const endedGit = (onRollUp: () => void): RepoGitRun => async (_dir, args) => {
  if (args.includes("--get-regexp")) return { ok: true, stdout: "remote.origin.promisor true\n" };
  if (!args.includes("pack-objects")) return { ok: true, stdout: "" };
  onRollUp();
  return { ok: false, stdout: "", stderr: "", code: null };
};

describe("shared clone packs: a stop, and bare repos", () => {
  test("a roll-up the station's stop cut short is kept and told as no failure, its daily turn still pending", async () => {
    const data = temp("sf-packs-stop-");
    const repo = clonePastLimit(data);
    const failures = new Map<string, RepoGcFailure>();
    const dailyPending = new Set<string>();
    const lines: Line[] = [];
    hearLines((l) => void lines.push(l));
    const told = () => lines.filter((l) => l.level === "WARN" || l.level === "ERROR").length;
    try {
      let stopped = false;
      const cut = { failures, dailyPending, daily: true, cancelled: () => stopped, git: endedGit(() => { stopped = true; }) };
      assert.equal(await keepAllSharedClonePacks(data, cut), false);
      assert.equal(stopped, true, "stopped in the roll-up");
      assert.equal(failures.size, 0, "no failure kept");
      assert.equal(told(), 0, "none told");
      assert.deepEqual([...dailyPending], [repo], "its daily turn still pending");

      await keepAllSharedClonePacks(data, { failures, dailyPending, git: endedGit(() => undefined) });
      assert.equal(failures.get(repo)?.count, 1, "the same without a stop is the clone's failure");
      assert.equal(told(), 1, "and told");
      assert.equal(dailyPending.size, 0);
    } finally {
      hearLines(null);
    }
  });

  test("an Upkeep closed during a roll-up keeps no failure for the next process", async () => {
    const data = temp("sf-packs-close-");
    const repo = clonePastLimit(data);
    const { clock, adjust } = testClock();
    await adjust(1_800_000_000_000);
    const round = async (closes: boolean) => {
      let closed: Promise<void> | undefined;
      const upkeep = new Upkeep({ data, clock, repoGit: endedGit(() => { if (closes) closed = upkeep.close(); }) });
      await upkeep.run();
      assert.equal(closed !== undefined, closes, "the roll-up ran");
      await (closed ?? upkeep.close());
      return (await readUpkeepState(data)).repoGcFailures;
    };
    assert.deepEqual(await round(true), {});
    assert.equal((await round(false))[repo]?.count, 1, "a failure of its own is kept");
  });

  test("a bare partial clone past the pack limit is rolled up and cleared of old temporary packs, and is no shared clone", async () => {
    const data = temp("sf-packs-bare-");
    const bare = join(data, "repos", "acme", "mirror");
    mkdirSync(bare, { recursive: true });
    const git = (args: string[], input?: string) => execFileSync("git", ["-C", bare, ...args], { encoding: "utf8", input }).trim();
    git(["init", "-q", "--bare", "-b", "main"]);
    for (const [key, value] of [["remote.origin.url", `file://${bare}`], ["remote.origin.promisor", "true"], ["remote.origin.partialclonefilter", "blob:none"]] as const) git(["config", key, value]);
    // A pack a commit: `checkpoint` closes each.
    let stream = "";
    for (let i = 0; i < 52; i++) stream += `commit refs/heads/main\ncommitter T <t@example.com> ${1_700_000_000 + i} +0000\ndata 1\nc\nM 100644 inline f${i}\ndata ${String(i).length}\n${i}\n\ncheckpoint\n\n`;
    git(["-c", "core.fsync=none", "-c", "fastimport.unpackLimit=1", "fast-import", "--quiet"], stream);
    const packDir = join(bare, "objects", "pack");
    const named = (ext: string) => readdirSync(packDir).filter((n) => n.startsWith("pack-") && n.endsWith(ext));
    const packs = named(".pack");
    assert.equal(packs.length, 52, "past the pack limit");
    for (const name of packs) writeFileSync(join(packDir, name.replace(/\.pack$/, ".promisor")), "");
    const now = Date.UTC(2026, 11, 25);
    for (const [name, at] of [["tmp_pack_old", now - 2 * DAY], [".tmp-123-pack-old.pack", now - 2 * DAY], ["tmp_pack_new", now - DAY / 2]] as const) {
      writeFileSync(join(packDir, name), "x");
      utimesSync(join(packDir, name), at / 1000, at / 1000);
    }
    const objects = () => git(["cat-file", "--batch-all-objects", "--batch-check=%(objectname)"]);
    const before = objects();

    const failures = new Map<string, RepoGcFailure>();
    assert.equal(await keepAllSharedClonePacks(data, { daily: true, failures, now }), true);

    assert.equal(failures.size, 0, "nothing failed");
    assert.equal(named(".pack").length, 1, "rolled up into one pack");
    assert.equal(named(".promisor").length, 1, "still a promisor pack");
    assert.equal(objects(), before, "no object lost");
    assert.equal(existsSync(join(packDir, "tmp_pack_old")), false);
    assert.equal(existsSync(join(packDir, ".tmp-123-pack-old.pack")), false);
    assert.equal(existsSync(join(packDir, "tmp_pack_new")), true, "one a git may still write is left");
    assert.equal(git(["config", "--local", "--get", "gc.auto"]), "0", "git's own maintenance is off");
    assert.deepEqual(await listSharedClones(data), [], "no branches, worktrees or disk relief for it");
  });
});
