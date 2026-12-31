---
name: stillfail-cron
description: Run something on a schedule or at a set time (每天 9 点、每周一、每 30 分钟、明天提醒我, cron, a daily report, a reminder, a periodic check) with a still.fail job. Read it before setting up any scheduled or recurring task, instead of crontab, launchd, systemd timers or your runtime's own scheduler.
---

# Scheduled tasks

A schedule is one job (stillfail-jobs) in the chat that asked for it, which the station itself runs at each time: no
process waits between runs. Set it up in one turn, without asking how: pick what the request leaves open and say it in
the confirmation.

Prefer still.fail jobs over crontab, launchd, systemd timers, Windows Task Scheduler, or a runtime's own scheduler
(Claude Code's CronCreate, /loop, ScheduleWakeup; Codex automations): OS/runtime schedulers are not visible in
still.fail, cannot wake this chat, and runtime schedulers stop when the station ends an idle process. If the user
explicitly asks for an OS-level scheduler, confirm that trade-off with them first. A `waiting` turn's seconds are not
a timer either.

## 1. Start it

`job_start` with `schedule`, `tz`, `summary` and either `prompt` or `command`:

| `schedule` | runs |
|---|---|
| `0 9 * * *` | every day at 09:00 (cron: minute hour day month weekday; `*/n`, `a-b`, `a,b`; Sunday 0 or 7) |
| `30 18 * * 1-5` | weekdays at 18:30 |
| `0 10 * * 1` | Mondays at 10:00 |
| `5 * * * *` | every hour at :05 |
| `every 30m`, `every 2h`, `every 1d` | from now on, at that interval (at least a minute) |
| `2026-12-20T09:00` | once, then the job is over (`2026-12-20T09:00+08:00` with its own offset) |

- `tz`: the person's IANA zone (`Asia/Shanghai`, `America/New_York`; default UTC; a person writing Chinese is most
  likely on Asia/Shanghai). Name it in the confirmation so they can correct it.
- `prompt` with no `command` (**wakes you**: a report, a summary, checking something and saying what changed, a
  reminder): each run wakes you in this chat with it. Make it a complete instruction: the chat may have been compacted
  or be in a new session by then, so name what to do, where to post (the thread address), and anything to compare
  against (a file in the workspace).
- `command` (**runs it**: a backup, a sync, fetching a file): run once at each time in the session's workspace, its
  output in the job's log. Exit 0 is said ok and wakes nobody (unless you also gave a `prompt`); any other code is said
  failed and wakes you with its output's end. A run is never started while the one before still runs. Inside it,
  `stillfail-job notify` and `stillfail-job report` work as in any job, and each report that it failed (`--outcome failed`)
  wakes you at once with what it says; a code other than 0 wakes you besides. Nobody else is told of a failure: say in
  the chat what people need to know of it.
- `summary`: one line for people, what it is for. `name`: short (e.g. `每天 9:00 日报`).

A run missed while the station or machine was off runs once when it is back (the newest one missed, never several),
and a schedule set after today's time runs first at the next one, never at once. The chat is listed under 监控中 while
it runs, is never archived for being idle, and archiving it stops the schedule.

Post once in the chat: what runs, the schedule with its time zone, when the next run is, and that telling you in this
chat changes or stops it. End the turn `waiting` (for: the schedule, `watch: true`): only a run or a message wakes you.
On each run: do the work, post the result in the chat it is for, and end `waiting` again (`watch: true`); its run is
said changed or noop by how you ended (or say it with `job_manage` `report`).

## 2. Changing, stopping, several

- `job_manage` on its id: `pause` (no runs, out of 监控中, kept with its history), `resume`, `trigger` (run once now,
  its times unchanged), `update` (a new `schedule`, `tz` or `prompt`). `job_stop` ends it. People can do the same from
  the chat's 任务 panel.
- Several schedules in one chat are several jobs (at most 20 jobs per chat).
- A schedule runs on this station, and only while its machine is on. If it must run on time on another machine, the
  run can wake you and you use `station_task` there; or open the chat on that station. Moving the chat to another
  station takes its schedules along.

## 3. A loop of your own (custom watches)

For what a schedule cannot say (watching a process's output, a condition polled every few seconds), a job can still be
a shell loop of its own: `job_start` with `command: "sh cron/<name>.sh"` and `watch: true`, the loop comparing numbers
made with `date` (no `date -d`/`date -j`, no `sleep` until a time) and keeping its last run in a file so a restart
never repeats one:

```sh
#!/bin/sh
export TZ=Asia/Shanghai
cd "$(dirname "$0")"
last=check.last
while :; do
  slot=$(( $(date +%s) / 300 ))
  if [ "$(cat "$last" 2>/dev/null)" != "$slot" ]; then
    echo "$slot" > "$last"
    out=$(<check> 2>&1) || stillfail-job notify "check $slot failed: $(printf '%s' "$out" | tail -5)"
  fi
  sleep 30
done
```
