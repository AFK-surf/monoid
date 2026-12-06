#!/bin/sh
# The client core's test files of one slice, I/N (scripts/check.sh's core-tests, CI's check-core), dealt by what each
# costs a runner's cores: the long files at their seconds below, the longest first, then every other file at one, each
# onto the slice with the least so far (the lowest among equals). Run in client/core-ts/.
# Measured across all 312 files directly on GitHub ubuntu-24.04 CI runners (PR #10487 run 47602950399, 2026-12-06,
# check-core 0..2 via test/run-files.mjs [timing], 0 failures, sum 892 s): every file of 3 s or more at its measured
# seconds (53 files = 764 s), the remaining 259 files at 1 s (measured avg 0.49 s/file).
# test/topic-work.test.ts measured 156 s wall time running 2 concurrent worker threads on 4 vCPUs (weighted 180 so its
# slice stays clear of competing worker/heavy tests like view-work and rows-changed); previously weighted 63 from a
# 16-core local measurement, which packed topic-work + mesh + list-rows + view-work into slice 2/3 (sum 409 s vs
# 252/231 s on slices 0/1).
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
long="test/topic-work.test.ts:180 test/topic-bytes.test.ts:52 test/mesh.test.ts:41"
long="$long test/real-size-app.test.ts:41 test/lock-handover-crowd.test.ts:27 test/list-rows.test.ts:25"
long="$long test/view-work.test.ts:24 test/vault.test.ts:23 test/profile-rows.test.ts:21"
long="$long test/station-flows.test.ts:16 test/downloads.test.ts:14 test/kept.test.ts:14"
long="$long test/lock-topic-work.test.ts:14 test/core-flows.test.ts:13 test/rows-changed.test.ts:13"
long="$long test/cold-start-db.test.ts:12 test/fill.test.ts:12 test/lock-pair-faults.test.ts:11"
long="$long test/screens.test.ts:11 test/views.test.ts:11 test/lock-statements.test.ts:10"
long="$long test/vault-replace-recovery.test.ts:10 test/lock-admits.test.ts:9 test/lock-handover-crowd-reads.test.ts:9"
long="$long test/lock-handover.test.ts:9 test/vault-tofu.test.ts:9 test/answer-timing.test.ts:8"
long="$long test/chat-told.test.ts:8 test/cold-open.test.ts:8 test/lock-left-out.test.ts:8"
long="$long test/lock-moved-state.test.ts:8 test/lock-pair-modes-faults.test.ts:8 test/lock-station-states.test.ts:8"
long="$long test/chat-open-cost.test.ts:7 test/cloud-lock-coordination.test.ts:7 test/lock-adopt-new-root.test.ts:7"
long="$long test/lock-statements-made.test.ts:7 test/passwords.test.ts:7 test/lock-handover-model.test.ts:6"
long="$long test/lock-pair.test.ts:6 test/personal-calls-answer.test.ts:6 test/lock-pair-find.test.ts:5"
long="$long test/lock-pending.test.ts:5 test/composer.test.ts:4 test/data.test.ts:4"
long="$long test/lock-signs-again.test.ts:4 test/lock-state-invariants.test.ts:4 test/profiles-part.test.ts:4"
long="$long test/station-file-preview.test.ts:4 test/workspace-vault-join.test.ts:4 test/workspace-vault.test.ts:4"
long="$long test/lock-moved.test.ts:3 test/reconnect-recovery.test.ts:3"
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
