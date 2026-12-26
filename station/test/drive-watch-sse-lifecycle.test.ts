import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Request } from "../src/api/request.ts";
import { routes } from "../src/api/routes/drive.ts";
import { Drive } from "../src/drive/drive.ts";
import { FolderWatches } from "../src/drive/watch.ts";
import { ConfigFile } from "../src/ops/config.ts";

function makeWatchRoute(t: test.TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "drive-watch-sse-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const drive = new Drive({ config: () => ({ drive: { roots: [root] } }), protect: () => [] });
  const table = routes({ drive, config: new ConfigFile(join(root, "config.json")) });
  const watchRoute = table.find((x) => x.pattern.test("/drive/watch"))!;
  const baseRequest = (overrides: Partial<Request> = {}): Request => ({
    method: "GET",
    path: "/drive/watch",
    query: [["root", root], ["path", ""]],
    headers: { accept: "text/event-stream" },
    body: Buffer.alloc(0),
    viewer: { sub: "u", email: "viewer@example.com", name: "Viewer", role: "viewer", workspace: "w", device: "d" },
    lang: "en",
    ...overrides,
  });
  return { root, drive, watchRoute, baseRequest };
}

test("GET /drive/watch matches Accept: text/event-stream case-insensitively", async (t) => {
  const { watchRoute, baseRequest } = makeWatchRoute(t);
  let told: (() => void) | null = null;
  let stopped = 0;
  t.mock.method(FolderWatches.prototype, "follow", (_dir: string, cb: () => void) => {
    told = cb;
    return () => {
      stopped++;
    };
  });

  const cases: Record<string, string>[] = [{ Accept: "text/event-stream" }, { ACCEPT: "TEXT/EVENT-STREAM" }];
  for (const headers of cases) {
    const answer = await watchRoute.handle(baseRequest({ headers }), []);
    assert.equal(answer.status, 200, "uppercase Accept header/value must be accepted for SSE");
    assert.equal(answer.headers["content-type"], "text/event-stream");
    const body = answer.body as AsyncIterableIterator<Buffer>;
    told!();
    const evt = await body.next();
    assert.equal(evt.done, false);
    assert.equal(evt.value!.toString("utf8"), "event: changed\ndata: {}\n\n");
    await body.return!();
  }
  assert.equal(stopped, 2);
});

test("GET /drive/watch SSE stops FolderWatches follower and wakes pending next() on signal abort", async (t) => {
  const { watchRoute, baseRequest } = makeWatchRoute(t);
  let told: (() => void) | null = null;
  let stopped = 0;
  t.mock.method(FolderWatches.prototype, "follow", (_dir: string, cb: () => void) => {
    told = cb;
    return () => {
      stopped++;
    };
  });

  const ac = new AbortController();
  const answer = await watchRoute.handle(baseRequest({ signal: ac.signal }), []);
  assert.equal(answer.status, 200);
  const body = answer.body as AsyncIterableIterator<Buffer>;

  const pending = body.next();
  ac.abort();

  assert.equal(stopped, 1, "signal abort must stop FolderWatches follower immediately");
  assert.equal((await pending).done, true, "pending next() must resolve done on signal abort");

  // Late callback and duplicate return() stay no-ops.
  told!();
  await body.return!();
  assert.equal(stopped, 1, "cleanup must be idempotent");
  assert.equal((await body.next()).done, true);
});

test("GET /drive/watch SSE skips FolderWatches.follow when signal is already aborted or aborts during folderToWatch", async (t) => {
  const { root, drive, watchRoute, baseRequest } = makeWatchRoute(t);
  const follow = t.mock.method(FolderWatches.prototype, "follow", () => () => {});

  // Case 1: already aborted before handle().
  const preAborted = new AbortController();
  preAborted.abort();
  const ans1 = await watchRoute.handle(baseRequest({ signal: preAborted.signal }), []);
  assert.equal(ans1.status, 200);
  assert.equal(follow.mock.callCount(), 0, "pre-aborted request must not open a watcher");
  assert.equal((await (ans1.body as AsyncIterableIterator<Buffer>).next()).done, true);

  // Case 2: aborts while folderToWatch() is in flight.
  let resolveDir!: (dir: string) => void;
  t.mock.method(drive, "folderToWatch", () => new Promise<string>((resolve) => {
    resolveDir = resolve;
  }));
  const midAbort = new AbortController();
  const ansPromise = watchRoute.handle(baseRequest({ signal: midAbort.signal }), []);
  midAbort.abort();
  resolveDir(root);
  const ans2 = await ansPromise;
  assert.equal(ans2.status, 200);
  assert.equal(follow.mock.callCount(), 0, "in-flight abort must not open a watcher");
  assert.equal((await (ans2.body as AsyncIterableIterator<Buffer>).next()).done, true);
});

test("GET /drive/watch SSE drops queued change on abort and removes abort listener on return()", async (t) => {
  const { watchRoute, baseRequest } = makeWatchRoute(t);
  let told: (() => void) | null = null;
  let stopped = 0;
  t.mock.method(FolderWatches.prototype, "follow", (_dir: string, cb: () => void) => {
    told = cb;
    return () => {
      stopped++;
    };
  });

  // Case 1: change arrives before abort, consumer reads after abort.
  const ac1 = new AbortController();
  const ans1 = await watchRoute.handle(baseRequest({ signal: ac1.signal }), []);
  const body1 = ans1.body as AsyncIterableIterator<Buffer>;
  told!();
  ac1.abort();
  assert.equal((await body1.next()).done, true, "aborted stream must not emit stale queued change");
  assert.equal(stopped, 1);

  // Case 2: body.return() removes the abort listener cleanly.
  const ac2 = new AbortController();
  let removed = 0;
  const origRemove = ac2.signal.removeEventListener.bind(ac2.signal);
  ac2.signal.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, opts?: boolean | EventListenerOptions) => {
    if (type === "abort") removed++;
    return origRemove(type, listener, opts);
  }) as typeof ac2.signal.removeEventListener;

  const ans2 = await watchRoute.handle(baseRequest({ signal: ac2.signal }), []);
  const body2 = ans2.body as AsyncIterableIterator<Buffer>;
  await body2.return!();
  assert.equal(stopped, 2);
  assert.equal(removed, 1, "return() must remove the abort listener from request signal");
});
