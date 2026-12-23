import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Jobs, tail, type JobsOptions } from "../src/jobs/jobs.ts";
import { Store, type JobRow } from "../src/store/store.ts";

function fixture(t: TestContext, options: Pick<JobsOptions, "waitForNotifyUrl"> = {}) {
  const data = mkdtempSync(join(tmpdir(), "jobs-ready-"));
  const store = Store.open(":memory:");
  const ended = Promise.withResolvers<void>();
  const jobs = new Jobs({ ...options, data, store, notify: () => ended.resolve(), link: () => null });
  t.after(async () => {
    await jobs.shutdown();
    store.close();
    rmSync(data, { recursive: true, force: true });
  });

  // node.spawn reads the new row synchronously just before it waits for the door.
  const spawning = Promise.withResolvers<JobRow>();
  const get = store.getJob.bind(store);
  store.getJob = (id) => {
    const row = get(id);
    if (row) spawning.resolve(row);
    return row;
  };
  const start = (command = "echo done") => jobs.start("s1", "build", command, data, null, false);
  async function output(started: Promise<JobRow>) {
    const job = await started;
    await ended.promise;
    assert.equal(get(job.id)?.exitCode, 0);
    return tail(job.log, 10);
  }
  return { jobs, store, start, spawning: spawning.promise, output };
}

test("a job waits for the agents' door before it opens its log and builds its environment", async (t) => {
  const { jobs, start, spawning, output } = fixture(t, { waitForNotifyUrl: true });
  const started = start(`printf '%s\\n' "$STILLFAIL_JOB_NOTIFY" "$STILLFAIL_PEER_HTTP" "$STILLFAIL_JOB_SCREEN"`);
  const row = await spawning;
  assert.equal(existsSync(row.log), false);
  jobs.setNotifyUrl("http://127.0.0.1:41234/jobs/notify");
  assert.equal(await output(started), [
    "http://127.0.0.1:41234/jobs/notify",
    "http://127.0.0.1:41234/peer",
    "http://127.0.0.1:41234/jobs/screen",
  ].join("\n"));
});

test("shutdown rejects a waiting start and records the failure without a process", async (t) => {
  const { jobs, store, start, spawning } = fixture(t, { waitForNotifyUrl: true });
  const started = start();
  const row = await spawning;
  await Promise.all([assert.rejects(started, { message: "the station is stopping" }), jobs.shutdown()]);
  const failed = store.getJob(row.id)!;
  assert.equal(failed.state, "failed");
  assert.equal(failed.pgid, null);
  assert.equal(existsSync(row.log), false);
});

test("shutdown can follow start immediately before the actor asks to spawn", async (t) => {
  const { jobs, start } = fixture(t, { waitForNotifyUrl: true });
  const started = start();
  await Promise.all([assert.rejects(started, { message: "the station is stopping" }), jobs.shutdown()]);
});

test("a failed station start can release a job without a URL", async (t) => {
  const { jobs, start, spawning, output } = fixture(t, { waitForNotifyUrl: true });
  const started = start();
  await spawning;
  jobs.releaseNotifyWait();
  assert.equal(await output(started), "done");
});

test("jobs do not wait for a URL by default", async (t) => {
  const { start, output } = fixture(t);
  assert.equal(await output(start()), "done");
});
