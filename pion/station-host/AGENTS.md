# Station host

Each subsystem owns its typed mailbox, OS thread and mutable state. The main
package starts the actors in a scope, closes their inputs and joins them before
releasing shared resources. Keep packages and files small (600–800 lines per
file at most). Pass cancellation through blocking operations.

Build on the standard network poller and write queue. Keep bounded buffering,
read deadlines and write half-close in host_runtime. Keep HTTP wire parsing
and event replay in host_http. Business packages register typed routes and
call station libraries directly in process. Do not introduce role-number
tables, Port/Effect/Whole/Daemon wrappers or a sessions subprocess protocol.

Keep every listener local. Check the request authority and Origin before
dispatch on TCP. Report readiness only after the advertised resource exists.
An HTTP door is one actor: a handler that waits on another actor (`/mcp`,
`POST /admin-api/updates/check` on an `AdminPool` thread) answers
through `Handler::Later`, never by blocking it.

This file holds rules only. Which Node source (`station/src/…`) a package or file carries is said in that file's head
comment and in `scripts/parity_audit_lib/part_a_map.py`; what this host still lacks is the parity audit's (below), never
a list here. Never add a per-file inventory, a "not here yet" list or a wave's progress to this file.

## Actors and threads

- The sessions actor (host_sessions) is the store's one writer. It never blocks and never asks a model: what blocks (a
  model, a CLI probe, another station, Slack or Feishu, a copy of a file, a profile check) runs on host_sessions' fixed
  pools (`WaitPool`, `connect_pool`), refused once full, never a thread a call, and comes back to the actor as a typed
  `Request`. A pool's job names what it answers by a token alone; an answer to an ask that a newer one or a newer login
  generation replaced is dropped, never kept over the newer.
- Other long-lived work is an actor or thread of its own owning its state (updates, share, copies, managed MCP, memory,
  process watch, mesh directory, xshare, Comma indexes, mover): what others tell it is kept under a lock and wakes it
  once. Nothing waits on another actor's thread.
- Nothing is looked at on a timer when the system can tell it: files and directories are followed by watches (inotify,
  kqueue, a reactor), stations by their events and the roster. A timer is for a deadline, a backoff, a heartbeat or a
  machine sample.
- Words said to people come from the config's language and the plane's brand where they are said (`Words`), never station_ops' process-wide cells, which other threads cannot read.
- A stalled actor is said in the log and the process ends once, told to stop, it has not stopped in time
  (`actor_watch.pion`), so the next station takes over at once.

## Files shared with the Node station

- This host and the Node station hand a station to each other both ways at any time. Every file both read
  (`config.json`, `<data>/run/handover.json`, `<data>/run/events.json`, the share, xshare, move, copies, drive, rig,
  connects and Feishu files, the kept-sends file, `PROJECTS.jsonl`) is read and written in Node's format, byte for byte
  where Node's is; what this host does not make is handed on as it came. A corrupt or oversized one is set aside as Node
  sets it aside; an unreadable one is never written over.
- Every writer of `config.json` in this process goes through host_upkeep's `update_config`, one at a time.
  Credentials are written 0600 through `upkeep_write_private`; transcripts 0600 in a 0700 directory, never through a
  link at the file.
- A turn under way is handed over both ways, never ended or given again. A process still opening its session (its
  prompt not written) is ended at a handover. A runner's output is acknowledged only once whole lines of it were taken
  in, so the next process reads on from a line's start. A runner left by another process is taken up only where it runs
  as the session would now (`runner_identity.pion`).
- As it stops, the host removes from `<data>/run` only what is still its own (`leave_run`), never the launcher's
  ports.json: a station taking over writes its own there before this one has gone.

## Members and peers

- Members' devices reach the station only through host_mesh's member door, for the `Viewer` they carry, within that
  viewer's workspace. A session, thread or job the member does not see is none for them before anything is read,
  written or answered from a kept key (`unseen`). Read-only members are refused writes by `member_refused`.
- Every member's write with an `idempotency-key` is answered once (`member_once.pion`), after it was checked theirs.
- A refusal a core words by its code goes through `host_sessions/src/refusal_reply.pion`: the site's own `error` words
  stay and its `station.refused.*` code follows them, so an older core still shows the words.
- Peers are admitted by the authenticated mesh station ID. Full stations trust each other for `share.*`, `move.*`,
  `connect.*`, `sched.policy` and `plugin.*`; task-only stations and rigs are kept out of those. Rig tunnels are authorized by the
  peer station ID and partitioned by `(workspace, station)`, cut at once on revoke, detach or leave.
- A workspace's scheduling policy is kept as `pion/sched` normalizes it and settles between stations by epoch, then
  hash (`sched_core::policy_wire_is_newer`), never by a clock or by which station spoke last; a policy whose hash is not
  that of its normalized JSON is refused whole. Each full station puts what stands there on the hub under its own id
  (STATE `scheduling_policy`), once a connection and as it changes, never a task-only one; a put that failed for now is
  put again with a backoff, one refused for good not again on that connection; a hub record is taken only as its
  writer's own `sched.policy`. The sessions actor says what stands under a lock the plane reads, never a message a
  workspace: it waits on the plane for nothing.
- A policy in force (`mode` "enforce") only narrows and orders what the station would do without it: a connect's new
  chat among the stations the connect may start on, a session's account among `select_profile`'s candidates, and the
  one picked for a new chat (POST /sessions) among those its `chat_placement` tiers here take. It never widens them,
  and what it refuses is never done another way (no local fallback, no first account of the runtime). With none in
  force, or one off or shadowed, nothing changes. Each such judgment is `sched_core::decide_json`'s over the world
  `sched_core::project_world_json` makes: no reading of a pool, share scope, taint or egress group, and no world of
  its own, is written in this host. A `station_task` naming no station is placed so too. A policy store that cannot
  be read is never read as no policy: what was last read stands, and with nothing read the judgment is refused.
- A connect's new chat runs on the account `select_profile` gives on the station it begins on, whichever station its
  message came through, among the accounts its connect binds and never outside them (kept in the session's
  `profiles`), with the model and effort its connect binds (a group connect's too). The station's own cap of sessions
  is held where a new chat is admitted (`connect_account`), never in the pick, which also serves sessions already
  here. Where it gives none the chat is not begun there, and whoever placed it asks the policy again by one loop:
  another station answered `connect.event refused`, and this station for a chat of its own connect, once. Monoid Hub
  hears no refusal of what it gave a station's mailbox: a chat refused there is told in its thread through the Hub's
  connector, on a pool.
  Nothing is taken out of a placement beforehand: a station that fails for sessions alone stays in as full and one
  that does not answer as offline with the labels it last said, so a rule's spillover on capacity or offline reads
  it; only a station unfit for another reason is left out.
- An account's sessions are one count (`account_loads`): the turns on every profile of it on the station (whichever
  workspace each serves, one turned off since too) and those other stations run on it, once. The summary says it, the
  pick holds it against the cap while a policy is in force, and the station's own world reads it. With no policy in
  force the pick counts as before.
- A station says its accounts to the others only as `describe.scheduling.accountSummary`: buckets with no account's
  id, the asking workspace's alone, each account folded through that workspace's `accountPolicies` first (of a policy
  in force or shadowed). An account is what the pick counts as one (`resolve_account_key`): profiles of one
  subscription alike in runtime, egress group, billing, models, models turned off, labels, taints and priority are
  one account with the larger of their caps (none where either has none); those that differ in any of these are each
  said with their own cap and the account's sessions. A bucket says the models its accounts keep to (none a profile
  turned off) or, for accounts that keep to none, those they turned off (`disabledModels`), so a chat of one is
  refused for its model, never spilled as full. The sessions actor says it as a turn starts or ends, as an account's
  standing changes and as the sessions other stations run on a shared account change, never the sampler; the same
  bytes again tell nobody. It is left out until first counted (a station from before says none), then `[]` where no
  account is usable.
- A lent copy carries what a policy judges its account by (egress group, labels, taints) and the id it has on its
  host (`sourceProfileId`), which `accountPolicies` name it by; its host says an account with no egress group as
  `egressGroup` "". A copy that says nothing of it (lent by a station from before) is no account for a policy
  (`is_unsaid_borrowed`): left out of the summary, the world and the pick alike. A copy that may not run here (not
  to be borrowed, of another egress group) is in no summary of this station's.
- A shared profile with a `share.selector` is lent by it alone, as `sched_core::matches_share_selector_json` judges
  it over the labels and egress group each station said this run (none said: no labels, no group, as the core reads
  a target), on every way a login leaves (a copy, a move, a change of host): what is no valid selector lends to none,
  in the world too, and a station not heard from is not lent to. Such an account changes host by
  `share.takeSelector` alone, which a station that reads no selector refuses.
- The policies' table is made as the sessions actor starts (`sched_policy_ensure`): a store the Node station made has
  none, and a read that fails is never taken for no policy.
- A move or connect claim is kept on disk before it is acted on, settled before it is asked again, and never taken
  because a station went quiet. A connect moving is neither edited nor deleted (409).

## Agents

- The station gives each hosted chat its workspace's instructions and memory at launch, each runtime in its own way
  (Claude Code a private file, ACP runtimes the system prompt or rules their driver takes), any saved preset after the
  station's instructions. A host-isolated Comma (`mcp_only`) session gets only its owner's instructions and none of the
  host's chat tools.
- What the station tells an agent apart from its chat (a job's end, its workspace over its limit, another station's
  chat's state) is a station notice in the sessions actor's `InboxNotices`, never an entry people read.
- A vault use asked by an agent posts its card in the asking chat as it is asked, and a person's decision is told to
  that session before the answer goes: never an answer that says a card was posted when none was.
- A turn that ends without a state is closed as completed and followed by a `nudge` turn (`nudge.pion`); a stopped
  turn ends `aborted`, never failed.

## Native and platforms

- The host links no system library for SQLite, HTTP, TLS or crypto: SQLite is the one `libstillfail_shell.a` bundles,
  and every outbound request, WebSocket and TLS socket goes through host_native's private shell
  (`host_native/native/net.h`, `host_native/native/sock.c`, `host_native/src/net.pion`), each call answered on the
  thread that waits for it. Web PKI uses Mozilla's roots plus `SSL_CERT_FILE` (else `NODE_EXTRA_CA_CERTS`). Randomness
  is the system's (`hn_random`). `scripts/build.sh` refuses a binary that needs anything but the C library (glibc 2.28
  at most), Apple's own or Windows' own DLLs.
- Runtimes are installed, updated and removed the way they were installed (POSIX and Windows PATH rules, the registry npm is told to use); where the machine has no npm, a station-owned Node (`updates_own_node.pion`) is unpacked under `<data>/node/<dist>` only after its `SHASUMS256.txt` verification.
- Start background threads only after `host_signal_fd()`, so they inherit the signal mask and a stop ends 0.
- On Windows a package's C calls go through its native files (`_WIN32` halves), never a POSIX function Pion declares
  itself (`kill`, `waitpid`, `link`, `renameat`: MinGW has none of them, and the link fails). The platform is
  `os_name() == "win32"`; paths may be drive-letter absolute.
- On Windows, read the environment and PATH with the wide API throughout: under code page 1252 the C runtime's `getenv` turns Chinese directory names into `?` (`host_upkeep/native/command_win_test.c`).
- A serverless station sleeps as hub-sleep.ts says: a managed station requests sleep only with `--launcher-sleep`; after `sleep.ok` it shuts down through its launcher, or exits with status 42 after a standalone shutdown.
- The station's listeners and its launcher's channel are kept from every process it starts
  (`host_runtime::keep_from_children`).

## Parity audit

`scripts/parity_audit.py` (its rules in `scripts/parity_audit_lib/`, each file 800 lines at most) is the one account
of what this host still lacks of the Node station: `--summary`, `--json` (the same bytes for the same tree),
`--self-test` (run by `scripts/check.sh` push and full when the station, its tests, this host or the audit change). A
route, request or tool counts only where dispatch code answers it: never a file's existence, a hand-kept route table, a
served prefix, a string a request sends, or a test naming a binary it does not start. A member dispatcher reached
through a cut path is a `MOUNTS` entry with the caller's code that proves it. A fix that makes a golden stale updates
its condition, never the rule.

## Linux checks

Use the Pion revision pinned for `std/net` in `pion.lock`. From the repository root:

```sh
node scripts/native.ts ensure shell-station:linux-x64
export LIBRARY_PATH="$(node scripts/native.ts path shell-station linux-x64)"
python3 pion/station-host/host_sessions/codecs.py check
pionc fmt --check pion/station-host
pionc check --json pion/station-host
pionc test --json pion/station-host
pionc run pion/station-host/tests/runtime
pionc run pion/station-host/tests/streams
pionc build pion/station-host/host_main -o /tmp/stillfail-station-host-linux-x64
bash pion/station-host/scripts/build.sh linux-x64   # the portable release build (also linux-arm64, darwin-arm64, win32-x64, win32-arm64)
```

Releases ship this build as `stillfail-station-pion` on every platform (`scripts/native.ts` `station-pion`). Its
pion.lock pins the compiler revision of `pion/station/TOOLCHAIN`. `tests/windows_lifecycle.mjs` runs it where Windows
runs it (`pipeline.yml`'s `ui-windows` on x64, `station-win-arm64` on ARM64).

The native stream contract uses small socket buffers, real OS threads and a child process group. Run it with
assertions enabled. Set `STILLFAIL_MB_STATION_BIN` to the absolute path of the resulting host when running the station
tests. `tests/e2e/` holds the multi-station black-box suites restored from the deleted `station/test/mb-*` files with
their assertions unchanged. Node's reader is given in the release's `main.js`, never as `STILLFAIL_PION_READER`, which the launcher takes for a front's. Never weaken one to make this host pass: skip it by name until the host does it. Which CI
job and shard runs which suite is `.github/workflows/pion-station-main.yml`'s and `pipeline.yml`'s.
