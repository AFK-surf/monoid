// A message written under an idempotency key just before a handover is answered again, not written again, when the
// client retries it on the station that took over: the handover file carries the kept answer (`keptSends`) and
// `takeUp` gives it back to the new station's admin API before anything is asked of it.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Admin } from "../src/api/admin.ts";
import type { Request } from "../src/api/request.ts";
import { Jobs } from "../src/jobs/jobs.ts";
import { Readers } from "../src/read/pool.ts";
import { hubConfig } from "../src/sessions/config.ts";
import { Hub, handoverFile } from "../src/sessions/hub.ts";
import { InternalChat } from "../src/sessions/internal.ts";
import { Store } from "../src/store/store.ts";
import { FakeDriver } from "./hub-fakes.ts";

const viewer = { sub: "u", email: "lin@example.com", name: "Lin", role: "member", workspace: "w", device: "d" };

test("handOver carries keptSends and takeUp restores them: a retried keyed message is not written twice", async () => {
  const data = mkdtempSync(join(tmpdir(), "handover-kept-sends-"));
  const config = hubConfig({ profiles: [{ id: "cc", runtime: "claude", home: "homes/cc", models: ["opus"] }] }, data);
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  const readers = new Readers(data, 1);
  const station = () => {
    const hub = new Hub({ config: () => config, store, chats: () => undefined, drivers: [new FakeDriver("claude")], mcpUrl: "http://127.0.0.1:1/mcp", internal: new InternalChat(), runners: () => [] });
    const jobs = new Jobs({ store, data, notify: () => {}, link: () => null });
    hub.setJobs(jobs);
    const admin = new Admin(readers, { store, agents: { hub, jobs } as any });
    hub.attachKeptSends(() => admin.keptSendsAll(), (sends) => admin.keepSends(sends));
    const ask = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const r: Request = { method, path, query: [], headers, body: Buffer.from(body === undefined ? "" : JSON.stringify(body)), viewer, lang: "en" };
      return admin.handle(r);
    };
    return { hub, jobs, ask };
  };
  const rows = (thread: number) => (store.db.prepare("SELECT COUNT(*) AS n FROM entries WHERE thread = ? AND kind = 'message'").get(thread) as { n: number }).n;
  const first = station();
  let second: ReturnType<typeof station> | null = null;
  try {
    const made = JSON.parse(String((await first.ask("POST", "/sessions", { runtime: "claude" })).body));
    const thread: number = made.thread.id;
    const before = rows(thread);
    const key = { "Idempotency-Key": "retry-across-handover-1" };
    const sent = await first.ask("POST", `/threads/${thread}/messages`, { text: "only once" }, key);
    assert.equal(sent.status, 200, String(sent.body));
    assert.equal(rows(thread), before + 1, "written once on the first station");

    const handed = await first.hub.handOver();
    assert.equal(handed.keptSends?.length, 1, "the keyed write is carried");
    const onDisk = JSON.parse(readFileSync(handoverFile(data), "utf8"));
    assert.equal(onDisk.keptSends?.[0]?.key, "retry-across-handover-1");
    assert.equal(onDisk.keptSends?.[0]?.thread, thread, "under the thread's own id here");
    await first.jobs.shutdown();

    second = station();
    await second.hub.takeUp();
    assert.ok(!existsSync(handoverFile(data)), "taken");
    const again = await second.ask("POST", `/threads/${thread}/messages`, { text: "only once" }, key);
    assert.equal(again.status, sent.status);
    assert.deepEqual(Buffer.from(again.body as Buffer), Buffer.from(sent.body as Buffer), "the first answer given again");
    assert.equal(rows(thread), before + 1, "not written a second time after the handover");

    // A different key is a new write.
    const other = await second.ask("POST", `/threads/${thread}/messages`, { text: "another" }, { "Idempotency-Key": "retry-across-handover-2" });
    assert.equal(other.status, 200);
    assert.equal(rows(thread), before + 2);
  } finally {
    await first.hub.shutdown().catch(() => {});
    if (second !== null) {
      await second.hub.shutdown();
      await second.jobs.shutdown();
    }
    readers.close();
    store.close();
    rmSync(data, { recursive: true, force: true });
  }
});

test("handOver failing after the actors' snapshots never thaws back to serving: turns stay held, no file, runners left", async () => {
  const data = mkdtempSync(join(tmpdir(), "handover-kept-sends-fail-"));
  const config = hubConfig({ profiles: [{ id: "cc", runtime: "claude", home: "homes/cc", models: ["opus"] }] }, data);
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  const readers = new Readers(data, 1);
  const driver = new FakeDriver("claude");
  let detached = 0;
  driver.detach = () => void detached++;
  const hub = new Hub({ config: () => config, store, chats: () => undefined, drivers: [driver], mcpUrl: "http://127.0.0.1:1/mcp", internal: new InternalChat(), runners: () => [] });
  const jobs = new Jobs({ store, data, notify: () => {}, link: () => null });
  hub.setJobs(jobs);
  const admin = new Admin(readers, { store, agents: { hub, jobs } as any });
  hub.attachKeptSends(() => { throw new Error("kept sends could not be exported"); }, (sends) => admin.keepSends(sends));
  try {
    const made = await admin.handle({ method: "POST", path: "/sessions", query: [], headers: {}, body: Buffer.from(JSON.stringify({ runtime: "claude" })), viewer, lang: "en" });
    assert.equal(made.status, 200, String(made.body));
    const error = await hub.handOver().then(() => null, (e: Error) => e.message);
    assert.equal(error, "kept sends could not be exported");
    assert.ok(hub.holds("drain"), "turns stay held: the actors are closed by their snapshots and are not thawed back");
    assert.ok(detached > 0, "the runners are let go of for the next station to take up cold");
    assert.ok(!existsSync(handoverFile(data)), "nothing written");
  } finally {
    await hub.shutdown().catch(() => {});
    await jobs.shutdown();
    readers.close();
    store.close();
    rmSync(data, { recursive: true, force: true });
  }
});
