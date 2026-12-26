import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { routes as sessionRoutes } from "../src/api/routes/sessions.ts";
import { json, type Answer, type Request } from "../src/api/request.ts";
import type { Route, Tools } from "../src/api/admin.ts";

const viewer = { sub: "u", email: "u@x", name: "", role: "owner", workspace: "w", device: "d" };

function matchRoute(all: Route[], r: Request): Promise<Answer> {
  for (const route of all) {
    if (route.method !== r.method) continue;
    const m = route.pattern.exec(r.path);
    if (m) return route.handle(r, m.slice(1));
  }
  throw new Error(`no route matched ${r.method} ${r.path}`);
}

function makeReq(path: string, query: [string, string][] = [], signal?: AbortSignal): Request {
  return {
    method: "GET",
    path,
    query,
    headers: {},
    body: Buffer.alloc(0),
    viewer,
    lang: "en",
    ...(signal ? { signal } : {}),
  };
}

test("fromDisk large-file streaming returns AsyncIterableIterator with return() and stops on AbortSignal", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "sf-sessions-stream-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const uploads = join(dir, "uploads");
  await mkdir(uploads, { recursive: true });

  const fileSize = 9 * 1024 * 1024;
  const bigPath = join(uploads, "big.bin");
  const fh = await open(bigPath, "w");
  try {
    await fh.truncate(fileSize);
    await fh.write(Buffer.from("HEAD"), 0, 4, 0);
    await fh.write(Buffer.from("TAIL"), 0, 4, fileSize - 4);
  } finally {
    await fh.close();
  }

  const tools = {
    read: async () => json(404, "{}"),
    store: { getSession: () => ({ key: "s1", workspace: dir }) },
  } as unknown as Tools;
  const all = sessionRoutes(tools);

  // Case A: Pre-iteration return() must exist directly on Answer.body and close cleanly.
  const ansA = await matchRoute(all, makeReq("/sessions/s1/files", [["name", "big.bin"]]));
  assert.equal(ansA.status, 200);
  assert.equal(Buffer.isBuffer(ansA.body), false);
  const bodyA = ansA.body as Partial<AsyncIterableIterator<Buffer>>;
  assert.equal(typeof bodyA.return, "function", "streamed file body must expose return() directly");
  const closedA = await bodyA.return!();
  assert.equal(closedA.done, true);
  const afterCloseA = await bodyA.next!();
  assert.equal(afterCloseA.done, true);

  // Case B: Aborting r.signal mid-stream stops further reads immediately.
  const ac = new AbortController();
  const ansB = await matchRoute(all, makeReq("/sessions/s1/files", [["name", "big.bin"]], ac.signal));
  assert.equal(ansB.status, 200);
  const bodyB = ansB.body as AsyncIterableIterator<Buffer>;
  const first = await bodyB.next();
  assert.equal(first.done, false);
  assert.equal(first.value.subarray(0, 4).toString("utf8"), "HEAD");
  ac.abort();
  const second = await bodyB.next();
  assert.equal(second.done, true, "aborted stream must end instead of reading remaining chunks");

  // Case C: Uncancelled full stream yields exact file bytes from start to end.
  const ansC = await matchRoute(all, makeReq("/sessions/s1/files", [["name", "big.bin"]]));
  assert.equal(ansC.status, 200);
  let total = 0;
  let head = "";
  let tail = "";
  for await (const chunk of ansC.body as AsyncIterable<Buffer>) {
    if (total === 0) head = chunk.subarray(0, 4).toString("utf8");
    total += chunk.length;
    if (chunk.length >= 4) tail = chunk.subarray(chunk.length - 4).toString("utf8");
  }
  assert.equal(total, fileSize);
  assert.equal(head, "HEAD");
  assert.equal(tail, "TAIL");
});

test("gitBlobSlice and gitTreeEntries honor r.signal cancellation and keep normal git reads working", async (t) => {
  const repo = await mkdtemp(join(tmpdir(), "sf-sessions-git-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  execFileSync("git", ["-C", repo, "init", "-q"]);
  execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
  await mkdir(join(repo, "sub"), { recursive: true });
  await writeFile(join(repo, "sub", "hello.txt"), "hello git world\n");
  execFileSync("git", ["-C", repo, "add", "."]);
  execFileSync("git", ["-C", repo, "commit", "-q", "-m", "init"]);

  const tools = {
    read: async (_r: Request, _op: string, args: { path?: string }) => {
      if (args.path === "sub") {
        return json(
          200,
          JSON.stringify({
            path: join(repo, "sub"),
            name: "sub",
            dir: true,
            size: 0,
            mtime: 1,
            contentType: "inode/directory",
            git: { repo, ref: "HEAD", file: "sub" },
          }),
        );
      }
      return json(
        200,
        JSON.stringify({
          path: join(repo, "sub", "hello.txt"),
          name: "hello.txt",
          dir: false,
          size: 16,
          mtime: 1,
          contentType: "text/plain",
          git: { repo, ref: "HEAD", file: "sub/hello.txt" },
        }),
      );
    },
  } as unknown as Tools;
  const all = sessionRoutes(tools);

  // Already-aborted signal must cancel immediately without returning 200.
  const aborted = new AbortController();
  aborted.abort();
  const openCancelled = await matchRoute(all, makeReq("/sessions/s1/open", [["path", "sub/hello.txt"], ["raw", "1"]], aborted.signal));
  assert.equal(openCancelled.status, 500);
  assert.match(String(openCancelled.body), /cancelled/);

  const peekDirCancelled = await matchRoute(all, makeReq("/sessions/s1/peek", [["path", "sub"]], aborted.signal));
  assert.equal(peekDirCancelled.status, 500);
  assert.match(String(peekDirCancelled.body), /cancelled/);

  // Non-aborted requests still succeed with expected contents.
  const openOk = await matchRoute(all, makeReq("/sessions/s1/open", [["path", "sub/hello.txt"], ["raw", "1"], ["offset", "6"], ["length", "3"]]));
  assert.equal(openOk.status, 200);
  assert.equal(String(openOk.body), "git");

  const peekDirOk = await matchRoute(all, makeReq("/sessions/s1/peek", [["path", "sub"]]));
  assert.equal(peekDirOk.status, 200);
  const parsed = JSON.parse(String(peekDirOk.body));
  assert.deepEqual(parsed.entries, ["hello.txt"]);
});

test("placeOf returns a 500 error instead of throwing SyntaxError on malformed sessionPlace JSON", async () => {
  const tools = {
    read: async () => json(200, "{malformed-json"),
  } as unknown as Tools;
  const all = sessionRoutes(tools);

  const peekRes = await matchRoute(all, makeReq("/sessions/s1/peek", [["path", "a.txt"]]));
  assert.equal(peekRes.status, 500);

  const openRes = await matchRoute(all, makeReq("/sessions/s1/open", [["path", "a.txt"]]));
  assert.equal(openRes.status, 500);
});

test("gitBlobSlice reports signal termination instead of exiting with null", async (t) => {
  const repo = await mkdtemp(join(tmpdir(), "sf-sessions-giterr-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  execFileSync("git", ["-C", repo, "init", "-q"]);
  const toolsMissing = {
    read: async () =>
      json(
        200,
        JSON.stringify({
          path: join(repo, "missing.txt"),
          name: "missing.txt",
          dir: false,
          size: 10,
          mtime: 1,
          contentType: "text/plain",
          git: { repo, ref: "HEAD", file: "missing.txt" },
        }),
      ),
  } as unknown as Tools;
  const missingRes = await matchRoute(sessionRoutes(toolsMissing), makeReq("/sessions/s1/open", [["path", "missing.txt"], ["raw", "1"]]));
  assert.equal(missingRes.status, 500);

  if (process.platform === "win32") return;

  const binDir = await mkdtemp(join(tmpdir(), "sf-sessions-fakegit-"));
  t.after(() => rm(binDir, { recursive: true, force: true }));
  const fakeGit = join(binDir, "git");
  await writeFile(fakeGit, "#!/bin/sh\nkill -KILL $$\n");
  await chmod(fakeGit, 0o755);

  const prevPath = process.env.PATH;
  process.env.PATH = `${binDir}:${prevPath ?? ""}`;
  t.after(() => {
    process.env.PATH = prevPath;
  });

  const tools = {
    read: async () =>
      json(
        200,
        JSON.stringify({
          path: "/repo/a.txt",
          name: "a.txt",
          dir: false,
          size: 10,
          mtime: 1,
          contentType: "text/plain",
          git: { repo: binDir, ref: "HEAD", file: "a.txt" },
        }),
      ),
  } as unknown as Tools;
  const all = sessionRoutes(tools);

  const res = await matchRoute(all, makeReq("/sessions/s1/open", [["path", "a.txt"], ["raw", "1"]]));
  assert.equal(res.status, 500);
  const body = JSON.parse(String(res.body));
  assert.equal(body.error, "git cat-file terminated by signal");
});
