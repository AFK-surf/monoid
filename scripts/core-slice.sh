#!/bin/sh
# The client core's test files of one slice, I/N (scripts/check.sh's core-tests, CI's check-core), dealt by what each
# costs a runner's cores: the long files at their seconds below, the longest first, then every other file at two, each
# onto the slice with the least so far (the lowest among equals). Run in client/core-ts/.
# Calibrated from live CI `[timing]` across all 3 check-core shards on ubuntu-24.04 (2026-12-06, runs 47609805893 &
# 47613142349, 312 files): topic-work runs bounded workers (~125 s at 3 workers / 2 waves, previously 180 s at 2 workers
# while misweighted at 63 s in slice 2/3 beside mesh/list-rows/view-work, pushing slice 2/3 to sum=453 s and 204–270+ s
# timeouts vs 117–118 s on slices 0/1). Every file >= 3 s is weighted at its CI seconds, the rest at 1.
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
long="test/topic-work.test.ts:125 test/topic-bytes.test.ts:44 test/real-size-app.test.ts:43"
long="$long test/mesh.test.ts:41 test/list-rows.test.ts:28 test/view-work.test.ts:26"
long="$long test/lock-handover-crowd.test.ts:25 test/vault.test.ts:24 test/profile-rows.test.ts:21"
long="$long test/kept.test.ts:15 test/downloads.test.ts:13 test/rows-changed.test.ts:13"
long="$long test/fill.test.ts:13 test/core-flows.test.ts:13 test/cold-start-db.test.ts:12"
long="$long test/screens.test.ts:12 test/station-flows.test.ts:11 test/lock-topic-work.test.ts:11"
long="$long test/lock-pair-faults.test.ts:11 test/views.test.ts:11 test/lock-statements.test.ts:11"
long="$long test/lock-handover-crowd-reads.test.ts:11 test/lock-moved-state.test.ts:10"
long="$long test/vault-replace-recovery.test.ts:9 test/lock-admits.test.ts:9 test/lock-station-states.test.ts:9"
long="$long test/vault-tofu.test.ts:8 test/lock-handover.test.ts:8 test/cold-open.test.ts:8 test/answer-timing.test.ts:8"
long="$long test/chat-open-cost.test.ts:7 test/chat-told.test.ts:7 test/lock-statements-made.test.ts:7"
long="$long test/lock-pair-modes-faults.test.ts:7 test/lock-adopt-new-root.test.ts:7"
long="$long test/cloud-lock-coordination.test.ts:6 test/lock-left-out.test.ts:6 test/passwords.test.ts:6"
long="$long test/lock-pair.test.ts:6 test/workspace-vault.test.ts:6"
long="$long test/personal-calls-answer.test.ts:5 test/lock-handover-model.test.ts:5"
long="$long test/lock-pending.test.ts:4 test/data.test.ts:4 test/profiles-part.test.ts:4"
long="$long test/lock-pair-find.test.ts:4 test/composer.test.ts:4 test/workspace-vault-join.test.ts:4"
long="$long test/station-file-preview.test.ts:4 test/lock-signs-again.test.ts:4"
long="$long test/reconnect-recovery.test.ts:3 test/lock-calls-answer.test.ts:3 test/core.test.ts:3"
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
    for (r = 1; r <= NR; r++) if (!(all[r] in want)) put(all[r], 1)
  }'
