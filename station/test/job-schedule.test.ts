// A job's own schedule (`station/src/store/job-schedule.ts`, the Pion package `job_runs` `schedule.pion`): the same
// cases as `schedule_test.pion`, so both stations read a schedule to the same instants.
import assert from "node:assert/strict";
import { test } from "node:test";
import { dueSlot, nextRunAfter, parseSchedule, scheduleJson, scheduleOfJson, zoneOffsetMs, type ScheduleSpec } from "../src/store/job-schedule.ts";
import { jobTools } from "../src/tools/jobs.ts";
import type { Jobs } from "../src/jobs/jobs.ts";

const utc = (y: number, mo: number, d: number, h: number, mi: number) => Date.UTC(y, mo - 1, d, h, mi);
const HOUR = 3_600_000;

function spec(expr: string, tz: string, now: number): ScheduleSpec {
  const s = parseSchedule(expr, tz, "wake", now);
  if ("error" in s) throw new Error(`${expr}: ${s.error}`);
  return s;
}
const next = (s: ScheduleSpec, after: number) => nextRunAfter(s, after);
function refused(expr: string, tz: string, now: number, says: string): void {
  const s = parseSchedule(expr, tz, "wake", now);
  assert.ok("error" in s && s.error.includes(says), `${expr}: ${JSON.stringify(s)}`);
}

test("a daily cron in a zone runs at its local time, never at once when set after it", () => {
  const now = utc(2026, 12, 17, 2, 0);
  const s = spec("0 9 * * *", "Asia/Shanghai", now);
  assert.equal(next(s, now), utc(2026, 12, 18, 1, 0));
  assert.equal(scheduleJson(s), '{"type":"cron","expr":"0 9 * * *","tz":"Asia/Shanghai","mode":"wake"}');
  assert.equal(next(s, utc(2026, 12, 17, 0, 0)), utc(2026, 12, 17, 1, 0));
});

test("cron fields: steps, ranges, lists and Sunday as 0 or 7", () => {
  const now = utc(2026, 12, 17, 10, 7);
  assert.equal(next(spec("*/15 * * * *", "UTC", now), now), utc(2026, 12, 17, 10, 15));
  assert.equal(next(spec("5 */2 * * *", "UTC", now), now), utc(2026, 12, 17, 12, 5));
  assert.equal(next(spec("0 8-10/2,20 * * *", "UTC", now), now), utc(2026, 12, 17, 20, 0));
  const weekdays = spec("0 9 * * 1-5", "UTC", now);
  assert.equal(next(weekdays, now), utc(2026, 12, 18, 9, 0));
  assert.equal(next(weekdays, utc(2026, 12, 18, 9, 0)), utc(2026, 12, 21, 9, 0));
  assert.equal(next(spec("0 0 * * 0", "UTC", now), now), utc(2026, 12, 20, 0, 0));
  assert.equal(next(spec("0 0 * * 7", "UTC", now), now), utc(2026, 12, 20, 0, 0));
  assert.equal(next(spec("0 0 1 * 5", "UTC", now), now), utc(2026, 12, 18, 0, 0));
  assert.equal(next(spec("0 9 1 * 5", "UTC", now), now), utc(2026, 12, 18, 9, 0));
  const jan = utc(2027, 1, 2, 0, 0);
  assert.equal(next(spec("0 9 */2 * *", "UTC", now), jan), utc(2027, 1, 3, 9, 0));
  assert.equal(next(spec("0 9 * * */2", "UTC", now), jan + 10 * HOUR), utc(2027, 1, 3, 9, 0));
  assert.equal(next(spec("0 9 */2 * */2", "UTC", now), jan + 86_400_000 + 10 * HOUR), utc(2027, 1, 5, 9, 0));
  assert.equal(next(spec("@monthly", "UTC", now), now), utc(2027, 1, 1, 0, 0));
  assert.equal(next(spec("0 0 29 2 *", "UTC", now), now), utc(2028, 2, 29, 0, 0));
});

test("a cron line that is wrong or never runs is refused saying why", () => {
  const now = utc(2026, 12, 17, 0, 0);
  refused("61 * * * *", "UTC", now, "minute field");
  refused("0 9 * *", "UTC", now, "five fields");
  refused("0 9 * * 8", "UTC", now, "weekday field");
  refused("*/0 * * * *", "UTC", now, "minute field");
  refused("0 0 31 2 *", "UTC", now, "never runs");
  refused("0 9 * * *", "Mars/Olympus", now, "unknown time zone");
  refused("0 9 * * *", "../../etc/passwd", now, "unknown time zone");
  refused("0 9 * * *", "/etc/localtime", now, "unknown time zone");
  refused("0 9 * * *", "asia/shanghai", now, "unknown time zone");
});

test("an interval counts from when it was set, at least a minute", () => {
  const now = utc(2026, 12, 17, 10, 0);
  const s = spec("every 30m", "UTC", now);
  assert.equal(scheduleJson(s), `{"type":"interval","everySec":1800,"atMs":${now},"tz":"UTC","mode":"wake"}`);
  assert.equal(next(s, now), now + 1_800_000);
  assert.equal(next(s, now + 1_800_000), now + 3_600_000);
  assert.equal(next(spec("every 2h", "UTC", now), now + 1), now + 7_200_000);
  assert.equal(next(spec("every 1d", "UTC", now), now), now + 86_400_000);
  refused("every 30s", "UTC", now, "at most every 60s");
  refused("every soon", "UTC", now, "every 30m");
  const quick = parseSchedule("every 45s", "UTC", "wake", now, 1);
  assert.ok(!("error" in quick) && quick.everySec === 45);
});

test("once runs at its time in its zone or its own offset, and must be to come", () => {
  const now = utc(2026, 12, 17, 0, 0);
  const at = utc(2026, 12, 20, 1, 0);
  const s = spec("2026-12-20T09:00", "Asia/Shanghai", now);
  assert.equal(s.atMs, at);
  assert.equal(next(s, now), at);
  assert.equal(next(s, at), null);
  assert.equal(spec("2026-12-20T09:00+08:00", "UTC", now).atMs, at);
  assert.equal(spec("2026-12-20 01:00Z", "Asia/Shanghai", now).atMs, at);
  refused("2026-12-01T09:00", "UTC", now, "has passed");
  refused("2026-13-01T09:00", "UTC", now, "a time is");
});

test("summer time: a time the clocks skip runs once after them, one they repeat runs once", () => {
  const s = spec("30 2 * * *", "America/New_York", utc(2026, 3, 1, 0, 0));
  assert.equal(next(s, utc(2026, 3, 8, 0, 0)), utc(2026, 3, 8, 7, 30));
  assert.equal(next(s, utc(2026, 3, 8, 7, 30)), utc(2026, 3, 9, 6, 30));
  const back = spec("30 1 * * *", "America/New_York", utc(2026, 10, 1, 0, 0));
  assert.equal(next(back, utc(2026, 11, 1, 0, 0)), utc(2026, 11, 1, 5, 30));
  assert.equal(next(back, utc(2026, 11, 1, 5, 30)), utc(2026, 11, 2, 6, 30));
  assert.equal(zoneOffsetMs("Australia/Sydney", utc(2027, 1, 15, 0, 0)), 11 * HOUR);
  assert.equal(zoneOffsetMs("Australia/Sydney", utc(2027, 7, 15, 0, 0)), 10 * HOUR);
  assert.equal(zoneOffsetMs("Europe/London", utc(2027, 7, 1, 0, 0)), HOUR);
});

test("zones: offsets, Etc/GMT's sign, the half hours", () => {
  const t = utc(2026, 12, 17, 0, 0);
  assert.equal(zoneOffsetMs("Asia/Kolkata", t), 19_800_000);
  assert.equal(zoneOffsetMs("+08:00", t), 8 * HOUR);
  assert.equal(zoneOffsetMs("UTC-05:30", t), -19_800_000);
  assert.equal(zoneOffsetMs("Etc/GMT-8", t), 8 * HOUR);
  assert.equal(zoneOffsetMs("Etc/GMT+5", t), -5 * HOUR);
  assert.equal(zoneOffsetMs("UTC", t), 0);
  assert.equal(zoneOffsetMs("Nowhere/Land", t), null);
});

test("a station asleep through many runs runs the newest once, then the next to come", () => {
  const set = utc(2026, 12, 17, 0, 30);
  const hourly = spec("0 * * * *", "UTC", set);
  const first = next(hourly, set) as number;
  assert.deepEqual(dueSlot(hourly, utc(2026, 12, 17, 10, 30), first), { slot: String(utc(2026, 12, 17, 10, 0)), atMs: utc(2026, 12, 17, 10, 0), next: utc(2026, 12, 17, 11, 0) });
  assert.equal(dueSlot(hourly, first - 1, first), null);
  const every = spec("every 30m", "UTC", set);
  assert.deepEqual(dueSlot(every, set + 5 * HOUR + 60_000, set + 1_800_000), { slot: String(set + 5 * HOUR), atMs: set + 5 * HOUR, next: set + 5 * HOUR + 1_800_000 });
  const once = spec("2026-12-18T00:00Z", "UTC", set);
  assert.deepEqual(dueSlot(once, utc(2026, 12, 19, 0, 0), once.atMs), { slot: String(once.atMs), atMs: once.atMs, next: null });
});

test("schedule_json reads back as written", () => {
  const now = utc(2026, 12, 17, 0, 0);
  for (const expr of ["0 9 * * 1-5", "every 2h", "2026-12-20T09:00"]) {
    const s = spec(expr, "Asia/Tokyo", now);
    assert.equal(scheduleJson(scheduleOfJson(scheduleJson(s)) as ScheduleSpec), scheduleJson(s));
  }
  assert.equal(scheduleOfJson('{"type":"weekly"}'), null);
  assert.equal(scheduleOfJson("not json"), null);
});

test("a minutely schedule asleep 9,999 to 10,001 runs, and an hourly one across a change of clocks, runs the newest once", () => {
  const t0 = utc(2026, 12, 17, 0, 0);
  const minutely = spec("* * * * *", "UTC", t0 - 60_000);
  for (const missed of [9999, 10000, 10001]) {
    assert.deepEqual(dueSlot(minutely, t0 + missed * 60_000 + 30_000, t0), { slot: String(t0 + missed * 60_000), atMs: t0 + missed * 60_000, next: t0 + (missed + 1) * 60_000 });
  }
  const hourly = spec("15 * * * *", "America/New_York", utc(2026, 3, 1, 0, 0));
  const d = dueSlot(hourly, utc(2026, 3, 9, 12, 50), utc(2026, 3, 7, 5, 15));
  assert.deepEqual([d?.atMs, d?.next], [utc(2026, 3, 9, 12, 15), utc(2026, 3, 9, 13, 15)]);
});

test("near a change of clocks the runs on both sides are weighed: the repeated hour's first behind, the skipped one's ahead", () => {
  const back = spec("30 1 * * *", "America/New_York", utc(2026, 10, 1, 0, 0));
  const d = dueSlot(back, utc(2026, 11, 1, 6, 15), utc(2026, 11, 1, 5, 30));
  assert.equal(d?.atMs, utc(2026, 11, 1, 5, 30));
  const skipped = spec("30 2 * * *", "America/New_York", utc(2026, 3, 1, 0, 0));
  assert.equal(next(skipped, utc(2026, 3, 8, 7, 15)), utc(2026, 3, 8, 7, 30));
  const quarter = spec("*/15 * * * *", "America/New_York", utc(2026, 3, 1, 0, 0));
  assert.equal(next(quarter, utc(2026, 3, 8, 7, 10)), utc(2026, 3, 8, 7, 15));
  assert.equal(next(quarter, utc(2026, 3, 8, 6, 50)), utc(2026, 3, 8, 7, 0));
  assert.equal(next(back, utc(2026, 11, 1, 5, 30)), utc(2026, 11, 2, 6, 30), "a repeated time runs once");
});

test("job_start rejects whitespace-only command as empty and missing command as required", async () => {
  const start = jobTools({} as Jobs, () => "/tmp").find((t) => t.name === "job_start");
  assert.ok(start);
  await assert.rejects(() => start.run("s1", { command: "  " }), /command is empty/);
  await assert.rejects(() => start.run("s1", { name: "x" }), /command is required/);
});
