#!/bin/sh
# The station's test files of one slice, I/N (scripts/check.sh's station-tests, CI's check-station), dealt by what
# each costs a runner's cores: the long files at their weights below, the longest first, then every other file at two,
# each onto the slice with the least so far (the lowest among equals).
#
# A weight is the median of a file's seconds over CI's recent runs, as run-files.mjs's `[timing]` lines report them
# (its top-level tests summed; a run that did not list it counts it at 2). A slice keeps its four cores busy, its
# test step taking its files' seconds over some 3.0, so those seconds are what it costs: the slices of a run come out
# alike when their seconds do. The files of lock-fork-pool.ts's four workers (core_weighted) are counted at 0.67 of
# their seconds: fitted on 55 slices (wall = 0.336 of the other files' seconds + 0.225 of theirs, r = 0.996), the
# others' seconds already holding the time they waited on those workers. Measured over seven green runs of 2026-12-18
# (50225773519 to 50232455753, 55 slices): the files of 5 s or more are listed. A file named here and gone is skipped;
# one grown long is added (run-files.mjs's `[timing]` lines name each run's files off this list by more than twice).
#
# Run in station/.
s=${1:-0/1}
case "$s" in
  *[!/0-9]*|*/*/*|/*|*/) echo "station-slice.sh: invalid slice '$s' (expected I/N with 0 <= I < N)" >&2; exit 2 ;;
  */*) ;;
  *) echo "station-slice.sh: invalid slice '$s' (expected I/N with 0 <= I < N)" >&2; exit 2 ;;
esac
i=${s%/*} n=${s#*/}
if [ "$n" -lt 1 ] || [ "$i" -ge "$n" ]; then
  echo "station-slice.sh: invalid slice '$s' (expected I/N with 0 <= I < N)" >&2
  exit 2
fi
# shellcheck disable=SC2034 # read by run-files.mjs
core_weighted="test/rules-fork.test.ts test/rules-fork-person-a.test.ts test/rules-fork-person-b.test.ts test/rules-fork-person-c.test.ts test/lock-roster4.test.ts test/lock-roster.test.ts test/lock-fork-choice.test.ts test/lock-moved-model.test.ts"
long="test/chat-handover.test.ts:71 test/replica-retire.test.ts:63 test/cloud-archive-upkeep.test.ts:56"
long="$long test/chat-handover-back.test.ts:51 test/rules-fork.test.ts:48 test/mb-dirsync.test.ts:47"
long="$long test/mb-reader-timeline.test.ts:46 test/replica-heap-bounded.test.ts:46 test/agy.test.ts:45"
long="$long test/replica-stations.test.ts:43 test/mb-reader-usage-page-compact-en.test.ts:42 test/dirsync.test.ts:41"
long="$long test/hub.test.ts:38 test/agy-lifecycle.test.ts:35 test/usage-cache.test.ts:35"
long="$long test/mb-reader-usage-page.test.ts:34 test/move-accounts.test.ts:34 test/chat-handover-moves.test.ts:32"
long="$long test/cloud-archive.test.ts:32 test/rules-fork-person-b.test.ts:31 test/memory-sync-random-2.test.ts:28"
long="$long test/lock-roster4.test.ts:27 test/mb-reader-usage-page-compact.test.ts:27"
long="$long test/memory-sync-random.test.ts:27 test/hub-tools.test.ts:26 test/repo-branch-cleanup.test.ts:26"
long="$long test/chat-handover-steps.test.ts:25 test/lock-world-3.test.ts:25 test/mb-reader-usage-page-en.test.ts:25"
long="$long test/rules-fork-person-c.test.ts:25 test/move-plan-bounded.test.ts:24 test/remote.test.ts:24"
long="$long test/telegram.test.ts:20 test/accounts-routes.test.ts:19 test/rules-fork-person-a.test.ts:19"
long="$long test/store.test.ts:18 test/legacy-said-write-bounded.test.ts:17 test/mb-reader-search-chats.test.ts:16"
long="$long test/mb-replica.test.ts:16 test/replica-transcript.test.ts:16 test/rules-lock.test.ts:16"
long="$long test/scale-reads.test.ts:16 test/usage-15m.test.ts:16 test/builders-replica.test.ts:15"
long="$long test/chat-handover-told.test.ts:15 test/replica-s3.test.ts:15 test/scale-propagate.test.ts:15"
long="$long test/cas-image.test.ts:14 test/mb-legacy.test.ts:14 test/override-replace.test.ts:14"
long="$long test/chat-list-home-interleaved.test.ts:13 test/mb-replica-fold.test.ts:13"
long="$long test/vault-mine-authors-bounded.test.ts:13 test/chat-list-scope-visibility.test.ts:12"
long="$long test/cold-hub.test.ts:12 test/lock-world-1.test.ts:12 test/lock-world-2.test.ts:12"
long="$long test/workspace-connects.test.ts:12 test/codex.test.ts:11 test/new-account-cap.test.ts:11"
long="$long test/reader-line.test.ts:11 test/updates.test.ts:11 test/chat-handover-pause.test.ts:10"
long="$long test/hub-routes.test.ts:10 test/job-workload-ended-bounded.test.ts:10"
long="$long test/projects-jsonl-and-sync.test.ts:10 test/browser-headful-config.test.ts:9"
long="$long test/card-answers-window.test.ts:9 test/hub-e2e.test.ts:9 test/json-startup.test.ts:9"
long="$long test/mb-reader-threads.test.ts:9 test/mb-recent-chat.test.ts:9 test/thumbs.test.ts:9"
long="$long test/agent-start-errors.test.ts:8 test/autoarchive-last-bounded.test.ts:8 test/comma-cmft-v2.test.ts:8"
long="$long test/comma-router-once.test.ts:8 test/reader-serve.test.ts:8 test/session-chat-index.test.ts:8"
long="$long test/share-pool-login.test.ts:8 test/shared-upload-delete.test.ts:8"
long="$long test/turn-workload-ended-bounded.test.ts:8 test/chat-list-search-bounded.test.ts:7"
long="$long test/delete-marks-bounded.test.ts:7 test/jobs-logs.test.ts:7 test/mb-packed.test.ts:7"
long="$long test/move-sizes.test.ts:7 test/w10-0-station-pion-guards.test.ts:7"
long="$long test/browser-signin-revocation.test.ts:6 test/builders-stateful.test.ts:6"
long="$long test/chat-handover-usage.test.ts:6 test/connect-directory.test.ts:6 test/handover-bounded.test.ts:6"
long="$long test/jobs.test.ts:6 test/latest-thread-index.test.ts:6 test/lock-fork-choice.test.ts:6"
long="$long test/lock-moved-model.test.ts:6 test/mb-reader-session-place.test.ts:6"
long="$long test/mb-reader-shared-rows-perf.test.ts:6 test/mb-search.test.ts:6 test/reader-contract-packed.test.ts:6"
long="$long test/reclaim-storage.test.ts:6 test/subagent-hook.test.ts:6 test/usage-compact-source.test.ts:6"
long="$long test/cc-thread-index.test.ts:5 test/chat-list-home-index.test.ts:5 test/comma-adaptive-page.test.ts:5"
long="$long test/context.test.ts:5 test/legacy-edits-widget-gate.test.ts:5 test/legacy-said-store.test.ts:5"
long="$long test/p0-privacy-delete-archive.test.ts:5 test/widget-source-index.test.ts:5 test/lock-roster.test.ts:3"
ls test/*.test.ts | awk -v i="$i" -v n="$n" -v long="$long" '
  function put(f, c,   g, b) { b = 0; for (g = 1; g < n; g++) if (load[g] < load[b]) b = g; load[b] += c; if (b == i) print f }
  BEGIN { k = split(long, l, " ") }
  { have[$0] = 1; all[NR] = $0 }
  END {
    for (j = 1; j <= k; j++) { split(l[j], q, ":"); want[q[1]] = 1; if (q[1] in have) { m++; lf[m] = q[1]; lc[m] = q[2] + 0 } }
    # (the longest first, by name among equals, whatever order the list says them in: one added at its end is still
    # dealt in its place)
    for (a = 2; a <= m; a++) {
      f = lf[a]; c = lc[a]
      for (b = a - 1; b >= 1 && (lc[b] < c || (lc[b] == c && lf[b] > f)); b--) { lf[b + 1] = lf[b]; lc[b + 1] = lc[b] }
      lf[b + 1] = f; lc[b + 1] = c
    }
    for (j = 1; j <= m; j++) put(lf[j], lc[j])
    for (r = 1; r <= NR; r++) if (!(all[r] in want)) put(all[r], 2)
  }'
