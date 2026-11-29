#!/bin/sh
# The client core's test files of one slice, I/N (scripts/check.sh's core-tests, CI's check-core), dealt by what each
# costs a runner's cores: the long files at their seconds below, the longest first, then every other file at two, each
# onto the slice with the least so far (the lowest among equals). Run in client/core-ts/.
# Measured across all 277 files on Linux x64 (pvg-office-2, 2026-11-29, each file alone in its own process, four side by
# side; split lock-handover files timed individually on pvg-office-1: 57, 34, 14 s): every file of 5 s or more at its
# rounded seconds, the rest at 2 (total 855 s across 279 files). Naive alphabetical NR % 3 with node --test's
# alphabetical sort put lock-handover (105 s), topic-bytes (45 s), real-size-app (29 s) and lock-topic-work (24 s) onto
# check-core (0) (job p90 251 s vs 162 / 156 s on (1)/(2)); splitting lock-handover into three files and dealing
# longest-first through test/run-files.mjs balances all three slices (~111-126 s test step on CI's 3 default workers,
# 146-165 s job; ~64-75 s on 4 workers).
s=${1:-0/1}
case "$s" in
  *[!/0-9]*|*/*/*|/*|*/) echo "core-slice.sh: invalid slice '$s' (expected I/N with 0 <= I < N)" >&2; exit 2 ;;
  */*) ;;
  *) echo "core-slice.sh: invalid slice '$s' (expected I/N with 0 <= I < N)" >&2; exit 2 ;;
esac
i=${s%/*} n=${s#*/}
if [ "$n" -lt 1 ] || [ "$i" -ge "$n" ]; then
  echo "core-slice.sh: invalid slice '$s' (expected I/N with 0 <= I < N)" >&2
  exit 2
fi
long="test/lock-handover-crowd.test.ts:57 test/topic-bytes.test.ts:45 test/topic-work.test.ts:35"
long="$long test/lock-handover.test.ts:34 test/real-size-app.test.ts:29 test/mesh.test.ts:28 test/vault.test.ts:26"
long="$long test/lock-topic-work.test.ts:24 test/list-rows.test.ts:17 test/view-work.test.ts:15"
long="$long test/lock-handover-crowd-reads.test.ts:14 test/lock-left-out.test.ts:14"
long="$long test/lock-pair-modes-faults.test.ts:13 test/downloads.test.ts:11 test/fill.test.ts:11"
long="$long test/kept.test.ts:10 test/station-flows.test.ts:10 test/core-flows.test.ts:10"
long="$long test/lock-pair-faults.test.ts:9 test/rows-changed.test.ts:9 test/chat-told.test.ts:8"
long="$long test/answer-timing.test.ts:8 test/cold-open.test.ts:7 test/cold-start-db.test.ts:7"
long="$long test/lock-statements.test.ts:7 test/views.test.ts:7 test/chat-open-cost.test.ts:7"
long="$long test/screens.test.ts:7 test/profile-rows.test.ts:6 test/lock-station-states.test.ts:6"
long="$long test/lock-admits.test.ts:6 test/lock-statements-made.test.ts:6 test/lock-state-invariants.test.ts:6"
long="$long test/personal-calls-answer.test.ts:6 test/lock-pair.test.ts:5 test/lock-moved-state.test.ts:5"
long="$long test/lock-handover-model.test.ts:5 test/data.test.ts:5 test/composer.test.ts:5"
long="$long test/vault-cross-workspace.test.ts:5 test/lock-pending.test.ts:5"
ls test/*.test.ts | awk -v i="$i" -v n="$n" -v long="$long" '
  function put(f, c,   g, b) { b = 0; for (g = 1; g < n; g++) if (load[g] < load[b]) b = g; load[b] += c; if (b == i) print f }
  BEGIN { k = split(long, l, " ") }
  { have[$0] = 1; all[NR] = $0 }
  END {
    for (j = 1; j <= k; j++) { split(l[j], q, ":"); want[q[1]] = 1; if (q[1] in have) { m++; lf[m] = q[1]; lc[m] = q[2] + 0 } }
    for (a = 2; a <= m; a++) {
      f = lf[a]; c = lc[a]
      for (b = a - 1; b >= 1 && (lc[b] < c || (lc[b] == c && lf[b] > f)); b--) { lf[b + 1] = lf[b]; lc[b + 1] = lc[b] }
      lf[b + 1] = f; lc[b + 1] = c
    }
    for (j = 1; j <= m; j++) put(lf[j], lc[j])
    for (r = 1; r <= NR; r++) if (!(all[r] in want)) put(all[r], 2)
  }'
