// Lifecycle and Pion-parity edge cases for FollowedTree (src/ops/follow.ts):
// replaced-directory inode detection, ENOENT watch slots, throwing close() during teardown/pruning/errors,
// re-entrant close() inside watch(), and detached watcher event suppression.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FollowedTree, type Watch } from "../src/ops/follow.ts";

class StubWatch extends EventEmitter {
  readonly dir: string;
  readonly fire: (name: string | null) => void;
  closes = 0;
  throwOnClose: boolean;

  constructor(dir: string, fire: (name: string | null) => void, throwOnClose = false) {
    super();
    this.dir = dir;
    this.fire = fire;
    this.throwOnClose = throwOnClose;
  }

  close(): void {
    this.closes++;
    if (this.throwOnClose) throw new Error(`close boom for ${this.dir}`);
  }
}

test("replaced directory inode closes the stale watch and opens a fresh watch on scan", async () => {
  const root = mkdtempSync(join(tmpdir(), "follow-inode-"));
  const sub = join(root, "skills", "alpha");
  mkdirSync(sub, { recursive: true });
  const created: StubWatch[] = [];
  const watch: Watch = (dir, changed) => {
    const w = new StubWatch(dir, changed);
    created.push(w);
    return w;
  };
  const tree = new FollowedTree({ root, into: () => true, most: 100, changed: () => {}, watch });
  try {
    assert.deepEqual(await tree.scan(), {});
    const oldWatch = tree.watchOf("skills/alpha") as StubWatch;
    assert.ok(oldWatch);
    assert.equal(oldWatch.closes, 0);

    // Replace the directory with a brand-new inode at the same path (rm + mkdir).
    rmSync(sub, { recursive: true, force: true });
    mkdirSync(sub);

    assert.deepEqual(await tree.scan(), {});
    const newWatch = tree.watchOf("skills/alpha") as StubWatch;
    assert.ok(newWatch);
    assert.notEqual(newWatch, oldWatch, "replaced directory must receive a new watch");
    assert.equal(oldWatch.closes, 1, "stale watch on old inode must be closed");
    assert.equal(newWatch.closes, 0);

    // Replacing a watched subdirectory with a symlink drops the stale watch instead of following the link.
    const outside = mkdtempSync(join(tmpdir(), "follow-outside-"));
    try {
      rmSync(sub, { recursive: true, force: true });
      symlinkSync(outside, sub);
      assert.deepEqual(await tree.scan(), {});
      assert.equal(tree.watchOf("skills/alpha"), undefined);
      assert.equal(newWatch.closes, 1);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  } finally {
    tree.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("directory vanishing with ENOENT during watch does not consume a `most` slot", async () => {
  const root = mkdtempSync(join(tmpdir(), "follow-enoent-slot-"));
  mkdirSync(join(root, "a"));
  mkdirSync(join(root, "b"));
  const watch: Watch = (dir, changed) => {
    if (dir === join(root, "a")) {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    }
    return new StubWatch(dir, changed);
  };
  // `most: 2` allows root ("") + "b" once "a" vanishes with ENOENT.
  const tree = new FollowedTree({ root, into: () => true, most: 2, changed: () => {}, watch });
  try {
    const res = await tree.scan();
    assert.equal(res.failed, undefined);
    assert.equal(res.over, undefined, "ENOENT directory must not consume a `most` watch slot");
    assert.deepEqual(tree.watched().sort(), ["", "b"]);
  } finally {
    tree.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("throwing close() on one watcher does not leak remaining watchers during tree.close()", async () => {
  const root = mkdtempSync(join(tmpdir(), "follow-close-all-"));
  mkdirSync(join(root, "a"));
  mkdirSync(join(root, "b"));
  const watchers: StubWatch[] = [];
  const watch: Watch = (dir, changed) => {
    const w = new StubWatch(dir, changed, watchers.length === 0);
    watchers.push(w);
    return w;
  };
  const tree = new FollowedTree({ root, into: () => true, most: 10, changed: () => {}, watch });
  try {
    await tree.scan();
    assert.equal(watchers.length, 3);
    assert.doesNotThrow(() => tree.close());
    assert.deepEqual(tree.watched(), []);
    assert.deepEqual(
      watchers.map((w) => w.closes),
      [1, 1, 1],
      "every watcher must be closed even when the first close() throws",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("throwing close() during pruning or watcher error still cleans up and notifies failed()", async () => {
  const root = mkdtempSync(join(tmpdir(), "follow-prune-err-"));
  mkdirSync(join(root, "a"));
  mkdirSync(join(root, "b"));
  mkdirSync(join(root, "c"));
  const byDir = new Map<string, StubWatch>();
  const failures: Error[] = [];
  const watch: Watch = (dir, changed) => {
    const w = new StubWatch(dir, changed, dir === join(root, "a") || dir === join(root, "c"));
    byDir.set(dir, w);
    return w;
  };
  const tree = new FollowedTree({
    root,
    into: () => true,
    most: 10,
    changed: () => {},
    failed: (e) => failures.push(e),
    watch,
  });
  try {
    await tree.scan();
    // 1) Error event on watcher whose close() throws must still drop it and notify failed().
    const err = new Error("inotify lost");
    assert.doesNotThrow(() => byDir.get(join(root, "c"))!.emit("error", err));
    assert.equal(tree.watchOf("c"), undefined, "errored watcher must be removed even if close() throws");
    assert.deepEqual(failures, [err]);

    // 2) Removing both `a` (throwing close) and `b` must still prune both without rejecting scan().
    rmSync(join(root, "a"), { recursive: true, force: true });
    rmSync(join(root, "b"), { recursive: true, force: true });
    assert.deepEqual(await tree.scan(), {});
    assert.equal(tree.watchOf("a"), undefined);
    assert.equal(tree.watchOf("b"), undefined);
    assert.equal(byDir.get(join(root, "a"))!.closes, 1);
    assert.equal(byDir.get(join(root, "b"))!.closes, 1);
  } finally {
    tree.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("re-entrant close() inside watch() closes the newly opened watcher and leaves watched() empty", async () => {
  const root = mkdtempSync(join(tmpdir(), "follow-reentrant-"));
  mkdirSync(join(root, "a"));
  const created: StubWatch[] = [];
  let tree!: FollowedTree;
  const watch: Watch = (dir, changed) => {
    const w = new StubWatch(dir, changed);
    created.push(w);
    if (dir === join(root, "a")) tree.close();
    return w;
  };
  tree = new FollowedTree({ root, into: () => true, most: 10, changed: () => {}, watch });
  try {
    await tree.scan();
    assert.deepEqual(tree.watched(), [], "watcher opened during re-entrant close() must not remain registered");
    assert.equal(created.length, 2);
    assert.deepEqual(
      created.map((w) => w.closes),
      [1, 1],
      "watcher opened during re-entrant close() must be closed immediately",
    );
  } finally {
    tree.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("detached watcher ignores stale changed callbacks after directory removal", async () => {
  const root = mkdtempSync(join(tmpdir(), "follow-detached-"));
  mkdirSync(join(root, "a"));
  const told: string[] = [];
  const byDir = new Map<string, StubWatch>();
  const watch: Watch = (dir, changed) => {
    const w = new StubWatch(dir, changed);
    byDir.set(dir, w);
    return w;
  };
  const tree = new FollowedTree({ root, into: () => true, most: 10, changed: (rel) => told.push(rel), watch });
  try {
    await tree.scan();
    const stale = byDir.get(join(root, "a"))!;
    stale.fire("first.md");
    assert.deepEqual(told, ["a/first.md"]);

    rmSync(join(root, "a"), { recursive: true, force: true });
    await tree.scan();
    assert.equal(tree.watchOf("a"), undefined);

    // A queued callback from the removed watcher must not fire changed().
    stale.fire("stale.md");
    assert.deepEqual(told, ["a/first.md"], "detached watcher must not deliver stale changed events");
  } finally {
    tree.close();
    rmSync(root, { recursive: true, force: true });
  }
});
