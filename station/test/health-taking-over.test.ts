// run/health.json as a station process takes over (ops/health.ts `takingOver`, which main.ts calls with its
// `Previous.gone` and `sayHealth`): once the process before is gone, the next one's write puts its own in place, though
// the one before wrote its pid over the next one's first, or removed the file.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { healthPath, takingOver, writeHealth, type Health } from "../src/ops/health.ts";

const said = (pid: number, updatedAt: number): Health => ({ pid, updatedAt, heldMaxMs: 0, front: "direct", presenceOnline: true }) as Health;
const pidIn = (data: string) => {
  try {
    return JSON.parse(readFileSync(healthPath(data), "utf8")).pid as number;
  } catch {
    return null;
  }
};

/// A process taking over as main.ts runs it, no sample of its own after its first: the end of the one before in the
/// test's hands, and each write it begins, waited for.
function takeOver(t: { after(f: () => unknown): void }, next: number) {
  const data = mkdtempSync(join(tmpdir(), "health-taking-over-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  mkdirSync(join(data, "run"));
  const writes: Promise<void>[] = [];
  let n = 0;
  const say = () => void writes.push(writeHealth(data, said(next, ++n)));
  let goneNow = () => {};
  const gone = new Promise<void>((resolve) => (goneNow = resolve));
  say();
  takingOver(gone, say);
  // (the one before's end: then what that set going, waited for, at most 5 s)
  const ended = async () => {
    goneNow();
    await gone;
    const until = Date.now() + 5000;
    while (writes.length < 2 && Date.now() < until) await new Promise((r) => setImmediate(r));
    await Promise.all(writes);
  };
  return { data, writes, ended };
}

test("the next process's own health.json once the one before is gone, though that one wrote its pid over the next one's first", async (t) => {
  const { data, writes, ended } = takeOver(t, 2000);
  await Promise.all(writes);
  writeFileSync(healthPath(data), JSON.stringify(said(1000, 9)) + "\n");
  assert.equal(pidIn(data), 1000, "the one before's last word over the next one's first");
  await ended();
  assert.equal(pidIn(data), 2000);
});

test("the next process's own health.json once the one before is gone, though that one removed the file as it stopped", async (t) => {
  const { data, writes, ended } = takeOver(t, 2000);
  await Promise.all(writes);
  rmSync(healthPath(data));
  await ended();
  assert.equal(pidIn(data), 2000);
});
