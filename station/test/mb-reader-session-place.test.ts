// A file a session's message names, read by the reader (stillfail-pion; read/pool.ts MOVED)
// as the worker reads it (read/sessions.ts `sessionPlace`), on the same directories: absolute, under the working
// directory, `~/`, found by the end of its path in a repository there (`...` and `…` for any directories, a directory
// of one, the shortest of several) or in the station's clones (the one last fetched), through links (into the session's
// directories and out of them), in the agents' home, outside every root, in a folder macOS protects, not there, a
// session not there, and what is no path; in both languages.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { pionBinary } from "../src/read/mb-reader.ts";
import { Readers } from "../src/read/pool.ts";
import { Store } from "../src/store/store.ts";
import { REFERENCE, readersOf } from "./reference.ts";

const binary = pionBinary();
const put = (path: string, text = "x") => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
const repo = (dir: string, files: string[]) => {
  for (const f of files) put(join(dir, f), f);
  execFileSync("git", ["init", "-q", dir]);
  execFileSync("git", ["-C", dir, "add", "-A"]);
};

test("the reader finds a file a session names as the worker does", { skip: binary === null ? "the reader is not built here" : false }, async () => {
  const data = mkdtempSync(join(tmpdir(), "mb-reader-session-place-"));
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  writeFileSync(join(data, "config.json"), JSON.stringify({ agentHome: "agents-home" }));
  const w = join(data, "w");
  const cwd = join(w, "sub");
  repo(join(w, "cue"), ["apps/x/lib/ifc/a.ex", "apps/y/lib/ifc/a.ex", "apps/x/lib/b.md", "docs/pic.PNG", "data.json", "lib/ifc/a.ex"]);
  repo(join(w, "two", "deep"), ["deep/only.txt"]);
  put(join(cwd, "here.txt"));
  put(join(w, "notes.md"), "# notes");
  mkdirSync(join(w, "node_modules", "pkg"), { recursive: true });
  repo(join(w, "node_modules", "pkg"), ["hidden.ts"]);
  // the station's clones: two with the same file, the one fetched later named longer
  repo(join(data, "repos", "a"), ["src/main.ts"]);
  repo(join(data, "repos", "new"), ["src/main.ts"]);
  // (when each was last touched is the newest of its FETCH_HEAD, HEAD and index, reference/sessions.ts `touched`: all
  // three set, so the order is these and not the clock's at `git init` and `git add`, which can tick the same between
  // the two repositories, the shorter path then taken)
  for (const [name, at] of [["a", 1000], ["new", 2000]] as const) {
    put(join(data, "repos", name, ".git", "FETCH_HEAD"), "");
    for (const f of ["FETCH_HEAD", "HEAD", "index"]) utimesSync(join(data, "repos", name, ".git", f), at, at);
  }
  put(join(data, "agents-home", "MEMORY.md"), "memory");
  const away = mkdtempSync(join(tmpdir(), "mb-reader-place-away-"));
  put(join(away, "secret.txt"));
  symlinkSync(join(away, "secret.txt"), join(w, "out-link"));
  symlinkSync(join(w, "notes.md"), join(cwd, "in-link.md"));
  symlinkSync("../notes.md", join(cwd, "rel-link.md"));
  store.insertSession({ key: "s", connect: "ember", runtime: "claude", profile: "own", workspace: w, cwd, token: "s", createdAt: 1, lastActiveAt: 1, ws: null } as Parameters<Store["insertSession"]>[0]);
  store.insertSession({ key: "plain", connect: "ember", runtime: "claude", profile: "own", workspace: w, token: "p", createdAt: 1, lastActiveAt: 1, ws: null } as Parameters<Store["insertSession"]>[0]);
  const paths: unknown[] = [
    join(w, "notes.md"), "here.txt", "  here.txt  ", "../notes.md", "ifc/a.ex", "lib/ifc/a.ex", "apps/.../a.ex", "apps/…/b.md", "x/lib",
    "deep/only.txt", "only.txt", "hidden.ts", "src/main.ts", "main.ts", "nothing/at/all.ts", "docs/pic.PNG", "data.json", w, cwd,
    join(cwd, "in-link.md"), "rel-link.md", join(w, "out-link"), join(away, "secret.txt"), join(data, "agents-home", "MEMORY.md"),
    "~/surely-not-here-mb", "~", "", "   ", "a\0b", join(homedir(), "Documents", "none.txt"), "/Volumes/none/x", "/", "..", ".",
    join(w, "cue", "apps", "x", "lib"), 7, null, undefined,
  ];
  const worker = new Readers(data, 1, REFERENCE);
  const program = readersOf(data, binary);
  const read = (r: Readers, args: unknown, lang: "zh" | "en") => r.read("sessionPlace", args, lang).then((t) => JSON.parse(t), (e: Error & { status?: number }) => ({ error: e.message, status: e.status }));
  const all = async (r: Readers) => {
    const out: unknown[] = [];
    for (const lang of ["zh", "en", undefined] as const)
      for (const key of ["s", "plain"]) for (const path of paths) out.push(await read(r, { key, path, lang }, lang ?? "zh"));
    out.push(await read(r, { key: "missing", path: "here.txt", lang: "en" }, "en"));
    return out;
  };
  try {
    const first = await all(program);
    assert.deepEqual(first, await all(worker));
    // again: from the listings each keeps
    assert.deepEqual(await all(program), await all(worker));
    const said = JSON.stringify(first);
    for (const sign of ["apps/x/lib/ifc/a.ex", "repos/new/src/main.ts", "\"dir\":true", "image/png", "text/markdown", "\"status\":403", "\"status\":404", "unknown session missing", "MEMORY.md"])
      assert.ok(said.includes(sign), sign);
    // Untracked new files created AFTER the repository listing cache was populated (direct, nested suffix, ellipsis)
    // and inside a git worktree (`.git` is a file) must be found immediately by both the Pion reader and reference.
    put(join(w, "cue", "src", "brand_new.ts"), "export const v = 1;\n");
    put(join(w, "cue", "apps", "x", "lib", "ifc", "after_cache.ex"), "defmodule Fresh do\nend\n");
    // A git worktree whose `.git` is a file pointing to a repo's worktrees dir.
    execFileSync("git", ["-C", join(w, "cue"), "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "init"]);
    execFileSync("git", ["-C", join(w, "cue"), "worktree", "add", "-q", "--detach", join(w, "wt-fresh")]);
    put(join(w, "wt-fresh", "wt_untracked.ts"), "export const wt = true;\n");
    const freshPaths = ["src/brand_new.ts", "ifc/after_cache.ex", "apps/.../after_cache.ex", "wt_untracked.ts"];
    for (const p of freshPaths) {
      const gotProg = await read(program, { key: "plain", path: p, lang: "en" }, "en");
      const gotWork = await read(worker, { key: "plain", path: p, lang: "en" }, "en");
      assert.deepEqual(gotProg, gotWork, p);
      assert.equal(gotProg.status, undefined, `expected ${p} to resolve, got ${JSON.stringify(gotProg)}`);
      assert.ok(String(gotProg.path).endsWith(p.split("/").at(-1)!), `path for ${p}: ${gotProg.path}`);
    }
    // Workspace direct fallback when cwd != workspace, and repo-basename prefix stripping.
    for (const p of ["notes.md", "cue/src/brand_new.ts"]) {
      const gotProg = await read(program, { key: "s", path: p, lang: "en" }, "en");
      const gotWork = await read(worker, { key: "s", path: p, lang: "en" }, "en");
      assert.deepEqual(gotProg, gotWork, p);
      assert.equal(gotProg.status, undefined, `expected ${p} to resolve, got ${JSON.stringify(gotProg)}`);
    }

    // Shared repository caches under <data>/repos:
    // 1) non-bare clone whose working tree HEAD is frozen behind fetched origin/main;
    // 2) bare clone with origin/main and a stray stale sub-worktree inside it.
    const git = (dir: string, ...args: string[]) =>
      execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { stdio: "pipe" });
    const commitAt = (dir: string, msg: string, epochSec: number) =>
      execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", msg], {
        stdio: "pipe",
        env: { ...process.env, GIT_AUTHOR_DATE: `${epochSec} +0000`, GIT_COMMITTER_DATE: `${epochSec} +0000` },
      });

    const upstream = join(away, "upstream.git");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", upstream]);
    const work = join(away, "upstream-work");
    execFileSync("git", ["clone", "-q", upstream, work]);
    put(join(work, "src", "shared_doc.ts"), "old v1\n");
    git(work, "add", "-A");
    commitAt(work, "v1", 1700000100);
    git(work, "push", "-q", "origin", "HEAD:main");

    // Non-bare clone in <data>/repos/stale stays checked out at v1.
    const staleRepo = join(data, "repos", "stale");
    execFileSync("git", ["clone", "-q", upstream, staleRepo]);
    // Bare clone in <data>/repos/bare-proj configured with origin/* tracking refs + a stray stale sub-worktree.
    const bareRepo = join(data, "repos", "bare-proj");
    execFileSync("git", ["clone", "-q", "--bare", upstream, bareRepo]);
    git(bareRepo, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
    git(bareRepo, "fetch", "-q", "origin");
    repo(join(bareRepo, "stray-wt"), ["src/shared_doc.ts"]);

    // Advance upstream to v2 with updated shared_doc.ts and brand-new files, then only `git fetch` in both shared clones.
    put(join(work, "src", "shared_doc.ts"), "updated v2 content from origin/main\n");
    put(join(work, "src", "only_on_origin_main.ts"), "export const fresh = 2;\n");
    put(join(work, "docs", "guide", "intro.md"), "# guide\n");
    git(work, "add", "-A");
    commitAt(work, "v2", 1700000200);
    git(work, "push", "-q", "origin", "HEAD:main");
    git(staleRepo, "fetch", "-q", "origin");
    git(bareRepo, "fetch", "-q", "origin");

    // Session with an empty workspace (no local repo checkout) falls back to <data>/repos.
    const emptyWs = join(data, "empty-ws");
    mkdirSync(emptyWs, { recursive: true });
    store.insertSession({ key: "empty", connect: "ember", runtime: "claude", profile: "own", workspace: emptyWs, token: "e", createdAt: 1, lastActiveAt: 1, ws: null } as Parameters<Store["insertSession"]>[0]);

    for (const p of [
      "src/shared_doc.ts",
      "src/only_on_origin_main.ts",
      "stale/src/only_on_origin_main.ts",
      "bare-proj/src/only_on_origin_main.ts",
      "docs/guide",
      join(staleRepo, "src", "shared_doc.ts"),
      join(staleRepo, "src", "only_on_origin_main.ts"),
      join(bareRepo, "src", "only_on_origin_main.ts"),
    ]) {
      const gotProg = await read(program, { key: "empty", path: p, lang: "en" }, "en");
      const gotWork = await read(worker, { key: "empty", path: p, lang: "en" }, "en");
      assert.deepEqual(gotProg, gotWork, p);
      assert.equal(gotProg.status, undefined, `expected ${p} to resolve, got ${JSON.stringify(gotProg)}`);
      assert.ok(gotProg.git && typeof gotProg.git.ref === "string", `expected git object place for ${p}, got ${JSON.stringify(gotProg)}`);
      assert.equal(gotProg.mtime, 1700000200 * 1000, `expected v2 commit mtime for ${p}`);
      if (p === "src/shared_doc.ts" || p === join(staleRepo, "src", "shared_doc.ts")) {
        assert.equal(gotProg.size, Buffer.byteLength("updated v2 content from origin/main\n"), `expected v2 size for ${p}`);
      }
      if (p === "docs/guide") assert.equal(gotProg.dir, true);
    }

    // Advance upstream to v3 and fetch: tree listing cache must invalidate immediately on the new ref OID.
    put(join(work, "src", "added_in_v3.ts"), "export const v = 3;\n");
    git(work, "add", "-A");
    commitAt(work, "v3", 1700000300);
    git(work, "push", "-q", "origin", "HEAD:main");
    git(staleRepo, "fetch", "-q", "origin");
    const v3Prog = await read(program, { key: "empty", path: "stale/src/added_in_v3.ts", lang: "en" }, "en");
    const v3Work = await read(worker, { key: "empty", path: "stale/src/added_in_v3.ts", lang: "en" }, "en");
    assert.deepEqual(v3Prog, v3Work);
    assert.equal(v3Prog.status, undefined);
    assert.equal(v3Prog.mtime, 1700000300 * 1000);

    // Session whose cwd is inside a repo subdirectory resolves repo-relative paths inside cwd,
    // while still refusing sibling files outside cwd with 403 outside.
    const parentRepo = join(away, "sub-parent");
    repo(parentRepo, ["packages/app/index.ts", "packages/other/secret.ts"]);
    const subCwd = join(parentRepo, "packages", "app");
    store.insertSession({ key: "subcwd", connect: "ember", runtime: "claude", profile: "own", workspace: emptyWs, cwd: subCwd, token: "sc", createdAt: 1, lastActiveAt: 1, ws: null } as Parameters<Store["insertSession"]>[0]);
    const inSubProg = await read(program, { key: "subcwd", path: "packages/app/index.ts", lang: "en" }, "en");
    const inSubWork = await read(worker, { key: "subcwd", path: "packages/app/index.ts", lang: "en" }, "en");
    assert.deepEqual(inSubProg, inSubWork);
    assert.equal(inSubProg.status, undefined);
    assert.ok(String(inSubProg.path).endsWith("packages/app/index.ts"));
    const outSubProg = await read(program, { key: "subcwd", path: "packages/other/secret.ts", lang: "en" }, "en");
    const outSubWork = await read(worker, { key: "subcwd", path: "packages/other/secret.ts", lang: "en" }, "en");
    assert.deepEqual(outSubProg, outSubWork);
    assert.equal(outSubProg.status, 403);
  } finally {
    worker.close(); program.close();
    store.close();
    rmSync(data, { recursive: true, force: true });
    rmSync(away, { recursive: true, force: true });
  }
});
