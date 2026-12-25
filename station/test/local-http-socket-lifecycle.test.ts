import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { AccountLeaseManager, accountLeaseServer } from "../src/api/account-lease.ts";
import { SETTLE_MS, routeOf, statusOf, statusServer, type LocalStatus, type StatusInput } from "../src/api/status.ts";
import { Fibers } from "../src/ops/fibers.ts";
import { testClock } from "./hub-fakes.ts";

const baseInput = (busy = 0): StatusInput => ({
  version: "0.1.9",
  cloud: { origin: "https://cloud.example", workspace: "w1", workspace_name: "Lab", station: "st" },
  reached: true,
  running: Array.from({ length: busy }, (_, n) => ({ key: `s${n}`, title: null, since: n })),
  processes: new Map(),
  waiting: [],
});

function mockReq(method: string, url: string, opts: { complete?: boolean } = {}) {
  return Object.assign(new EventEmitter(), {
    method,
    url,
    headers: {} as Record<string, string>,
    httpVersion: "1.1",
    complete: opts.complete ?? false,
    resume() {
      return this;
    },
  });
}

function mockRes(opts: { destroyed?: boolean; throwOnWriteAfter?: number } = {}) {
  let writes = 0;
  return Object.assign(new EventEmitter(), {
    status: 0,
    headersSent: false,
    destroyed: opts.destroyed ?? false,
    writableEnded: false,
    lines: [] as string[],
    ended: false,
    writeHeadCalls: 0,
    writeHead(status: number) {
      this.writeHeadCalls++;
      this.status = status;
      this.headersSent = true;
      return this;
    },
    write(text: string) {
      writes++;
      if (opts.throwOnWriteAfter !== undefined && writes > opts.throwOnWriteAfter) {
        throw new Error("EPIPE: broken pipe");
      }
      this.lines.push(text);
      return true;
    },
    end(text?: string) {
      if (text !== undefined) this.lines.push(text);
      this.ended = true;
      this.writableEnded = true;
      return this;
    },
  });
}

const flushMacro = () => new Promise<void>((resolve) => setImmediate(resolve));

function makeLeaseManager() {
  return new AccountLeaseManager({
    data: "/tmp/nonexistent-lease-test",
    now: () => 1_700_000_000_000,
    cloud: () => null,
    config: () => null,
    sessionAccounts: () => null,
    sharing: () => null,
    localClaudeToken: () => Promise.reject(new Error("unused")),
  });
}

test("routeOf and statusServer handle malformed request URLs without throwing", async () => {
  assert.equal(routeOf("GET", "http://[invalid"), null);
  assert.equal(routeOf("GET", "//[bad"), null);

  const time = testClock();
  const fibers = new Fibers("status-bad-url", time.clock);
  const s = statusServer(() => statusOf(baseInput()), () => () => {}, fibers);
  try {
    const req = mockReq("GET", "http://[invalid");
    const res = mockRes();
    assert.doesNotThrow(() => s.server.emit("request", req, res));
    assert.equal(res.status, 404);
    assert.equal(res.ended, true);
  } finally {
    s.close();
    await fibers.close();
  }
});

test("statusServer readBody settles on mid-body abort and premature close instead of hanging", async () => {
  const time = testClock();
  const fibers = new Fibers("status-abort-body", time.clock);
  let putCalls = 0;
  const s = statusServer(
    () => statusOf(baseInput()),
    () => () => {},
    fibers,
    () => ({ state: async () => ({}), put: async () => { putCalls++; return {}; } }),
  );
  try {
    // Case 1: explicit 'aborted' event mid-body settles without invoking pool.put.
    const req1 = mockReq("PUT", "/v1/pool/config", { complete: false });
    const res1 = mockRes();
    s.server.emit("request", req1, res1);
    req1.emit("data", Buffer.from("{\"revision\":1"));
    req1.emit("aborted");
    req1.emit("close");
    await flushMacro();
    assert.equal(res1.ended, true, "aborted PUT /v1/pool/config must settle instead of hanging");
    assert.equal(putCalls, 0);

    // Case 2: premature 'close' with complete === false (without 'aborted' or 'error') also settles.
    const req2 = mockReq("PUT", "/v1/pool/config", { complete: false });
    const res2 = mockRes();
    s.server.emit("request", req2, res2);
    req2.emit("data", Buffer.from("{\"revision\":2"));
    req2.emit("close");
    await flushMacro();
    assert.equal(res2.ended, true, "premature close on PUT /v1/pool/config must settle instead of hanging");
    assert.equal(putCalls, 0);

    // Case 3: destroyed response does not attempt writeHead/end after abort.
    const req3 = mockReq("PUT", "/v1/pool/config", { complete: false });
    const res3 = mockRes({ destroyed: true });
    s.server.emit("request", req3, res3);
    req3.emit("data", Buffer.from("{\"revision\":3"));
    req3.emit("aborted");
    await flushMacro();
    assert.equal(res3.writeHeadCalls, 0, "destroyed response must not be written after abort");
  } finally {
    s.close();
    await fibers.close();
  }
});

test("statusServer debounced push catches now() throws and isolates failing or errored watchers", async () => {
  const time = testClock();
  const fibers = new Fibers("status-watcher-isolation", time.clock);
  let busy = 0;
  let shouldThrow = false;
  let notifyChange = () => {};
  const now = (): LocalStatus => {
    if (shouldThrow) throw new Error("store temporarily busy");
    return statusOf(baseInput(busy));
  };
  const s = statusServer(now, (f) => { notifyChange = f; return () => { notifyChange = () => {}; }; }, fibers);
  try {
    // 1. Failing watcher (throws on 2nd write) must not block remaining live watcher and must be dropped.
    const bad = mockRes({ throwOnWriteAfter: 1 });
    const good = mockRes();
    s.server.emit("request", mockReq("GET", "/v1/status?watch=1"), bad);
    s.server.emit("request", mockReq("GET", "/v1/status?watch=1"), good);
    assert.equal(bad.lines.length, 1);
    assert.equal(good.lines.length, 1);

    busy = 1;
    notifyChange();
    await time.adjust(SETTLE_MS);
    assert.equal(good.lines.length, 2, "live watcher must still receive update when another watcher write throws");
    assert.equal(JSON.parse(good.lines[1]!).agents.busy, 1);

    // 2. Transient throw from now() during debounced push is caught, and later updates still deliver.
    shouldThrow = true;
    busy = 2;
    notifyChange();
    await time.adjust(SETTLE_MS);
    assert.equal(good.lines.length, 2, "throwing now() must not crash or emit partial output");

    shouldThrow = false;
    notifyChange();
    await time.adjust(SETTLE_MS);
    assert.equal(good.lines.length, 3, "watcher keeps receiving updates after transient now() error");
    assert.equal(JSON.parse(good.lines[2]!).agents.busy, 2);

    // 3. Emitting 'error' on a watcher removes it so later updates are not written to it.
    good.emit("error", new Error("socket reset"));
    busy = 3;
    notifyChange();
    await time.adjust(SETTLE_MS);
    assert.equal(good.lines.length, 3, "errored watcher must be removed from fan-out");
  } finally {
    s.close();
    await fibers.close();
  }
});

test("statusServer cancels pending debounce timer when last watcher closes and ignores late watchers after close", async () => {
  const time = testClock();
  const fibers = new Fibers("status-close-cleanup", time.clock);
  let nowCalls = 0;
  let notifyChange = () => {};
  const s = statusServer(
    () => {
      nowCalls++;
      return statusOf(baseInput(nowCalls));
    },
    (f) => { notifyChange = f; return () => { notifyChange = () => {}; }; },
    fibers,
  );
  try {
    const w = mockRes();
    s.server.emit("request", mockReq("GET", "/v1/status?watch=1"), w);
    assert.equal(nowCalls, 1);
    notifyChange();
    w.emit("close");
    await time.adjust(SETTLE_MS);
    assert.equal(nowCalls, 1, "pending debounce timer must be cancelled once last watcher closes");

    // Closing the server prevents late watch requests from registering new watchers.
    s.close();
    const late = mockRes();
    s.server.emit("request", mockReq("GET", "/v1/status?watch=1"), late);
    assert.equal(late.lines.length, 0, "closed server must not register late watch stream");
  } finally {
    s.close();
    await fibers.close();
  }
});

test("accountLeaseServer returns 400 invalid_url on malformed request URL", async () => {
  const mgr = makeLeaseManager();
  const s = accountLeaseServer(mgr);
  try {
    const badReq = mockReq("GET", "http://[invalid");
    const badRes = mockRes();
    s.server.emit("request", badReq, badRes);
    await flushMacro();
    assert.equal(badRes.status, 400);
    assert.deepEqual(JSON.parse(badRes.lines.join("")), { error: "invalid_url" });
  } finally {
    s.close();
  }
});

test("accountLeaseServer readJsonBody settles on mid-body abort and premature close instead of hanging", async () => {
  const mgr = makeLeaseManager();
  const s = accountLeaseServer(mgr);
  try {
    // Case 1: mid-body 'aborted' settles readJsonBody with 400 read_failed instead of hanging.
    const req1 = mockReq("POST", "/v1/leases", { complete: false });
    const res1 = mockRes();
    s.server.emit("request", req1, res1);
    req1.emit("data", Buffer.from("{\"runtime\":\"claude\""));
    req1.emit("aborted");
    req1.emit("close");
    await flushMacro();
    assert.equal(res1.ended, true, "aborted POST /v1/leases must settle instead of hanging");
    assert.equal(res1.status, 400);
    assert.deepEqual(JSON.parse(res1.lines.join("")), { error: "read_failed" });

    // Case 2: premature 'close' with complete === false (no 'aborted'/'error') also settles.
    const req2 = mockReq("POST", "/v1/leases/lease_1234/renew", { complete: false });
    const res2 = mockRes();
    s.server.emit("request", req2, res2);
    req2.emit("data", Buffer.from("{\"rejected\":true"));
    req2.emit("close");
    await flushMacro();
    assert.equal(res2.ended, true, "premature close on POST /v1/leases/:id/renew must settle");
    assert.equal(res2.status, 400);
    assert.deepEqual(JSON.parse(res2.lines.join("")), { error: "read_failed" });

    // Case 3: destroyed response skips sendJson cleanly.
    const req3 = mockReq("POST", "/v1/leases", { complete: false });
    const res3 = mockRes({ destroyed: true });
    s.server.emit("request", req3, res3);
    req3.emit("close");
    await flushMacro();
    assert.equal(res3.writeHeadCalls, 0, "destroyed response must not be written by sendJson");
  } finally {
    s.close();
  }
});
