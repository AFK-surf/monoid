#!/bin/sh
# The client core's test files of one slice, I/N (scripts/check.sh's core-tests, CI's check-core), dealt by what each
# costs a runner's cores (core-seconds): the long files below, the largest first, then every other file at one, each
# onto the slice with the least so far (the lowest among equals). Run in client/core-ts/.
# Calibrated from GitHub ubuntu-24.04 CI runs 47602950399 and 47604620149 (2026-12-06, 312 files via test/run-files.mjs
# [timing], 0 failures): single-threaded files >= 3 s at their measured seconds (the remaining files avg 0.49 s -> 1),
# and multi-worker files weighted by core-seconds consumed rather than raw wall time so their slice stays balanced on
# 4-vCPU runners without oversubscribing sibling tests:
#   - test/topic-work.test.ts: 156 s wall x 2 concurrent workers = 312 core-s
#   - test/view-work.test.ts: ~25 s wall x ~1.6 multi-worker = 40 core-s
#   - test/rows-changed.test.ts: ~13 s wall x ~1.7 multi-worker = 22 core-s
# (Previously weighting topic-work at wall time 180 packed 98 sibling files beside it, dragging slice 0 to 228 s while
# slices 1/2 finished in 134/176 s.)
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
long="test/topic-work.test.ts:312 test/real-size-app.test.ts:49 test/topic-bytes.test.ts:48"
long="$long test/mesh.test.ts:42 test/view-work.test.ts:40 test/lock-handover-crowd.test.ts:24"
long="$long test/profile-rows.test.ts:23 test/list-rows.test.ts:22 test/rows-changed.test.ts:22"
long="$long test/vault.test.ts:22 test/downloads.test.ts:16 test/kept.test.ts:14"
long="$long test/station-flows.test.ts:13 test/core-flows.test.ts:12 test/fill.test.ts:12"
long="$long test/lock-topic-work.test.ts:12 test/cold-start-db.test.ts:11 test/lock-pair-faults.test.ts:11"
long="$long test/screens.test.ts:11 test/lock-handover.test.ts:10 test/lock-statements.test.ts:10"
long="$long test/vault-replace-recovery.test.ts:10 test/views.test.ts:10 test/chat-told.test.ts:9"
long="$long test/lock-admits.test.ts:9 test/lock-handover-crowd-reads.test.ts:9 test/lock-moved-state.test.ts:9"
long="$long test/vault-tofu.test.ts:9 test/answer-timing.test.ts:8 test/chat-open-cost.test.ts:8"
long="$long test/cold-open.test.ts:8 test/lock-left-out.test.ts:8 test/lock-pair-modes-faults.test.ts:8"
long="$long test/lock-station-states.test.ts:8 test/cloud-lock-coordination.test.ts:7 test/lock-adopt-new-root.test.ts:7"
long="$long test/lock-handover-model.test.ts:7 test/lock-statements-made.test.ts:7 test/lock-pair-find.test.ts:6"
long="$long test/lock-pair.test.ts:6 test/passwords.test.ts:6 test/personal-calls-answer.test.ts:6"
long="$long test/lock-pending.test.ts:5 test/composer.test.ts:4 test/data.test.ts:4"
long="$long test/font-files.test.ts:4 test/lock-prompts.test.ts:4 test/lock-signs-again.test.ts:4"
long="$long test/lock-state-invariants.test.ts:4 test/mesh-credential.test.ts:4 test/profiles-part.test.ts:4"
long="$long test/station-file-preview.test.ts:4 test/workspace-vault-join.test.ts:4 test/workspace-vault.test.ts:4"
long="$long test/chat-moved.test.ts:3 test/history-perf.test.ts:3 test/lock-moved.test.ts:3"
long="$long test/lock-stations.test.ts:3 test/memberships.test.ts:3 test/part-told.test.ts:3"
long="$long test/personal-replaced-keepers.test.ts:3 test/reconnect-recovery.test.ts:3"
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
