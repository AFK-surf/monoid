#!/bin/sh
# The client core's test files of one slice, I/N (scripts/check.sh's core-tests, CI's check-core), dealt by what each
# costs a runner's cores: the long files at their seconds below, the longest first, then every other file at one, each
# onto the slice with the least so far (the lowest among equals). Run in client/core-ts/.
# Calibrated from live CI `[timing]` across all 3 check-core shards on ubuntu-24.04 (2026-12-07, main run 47846978870,
# 325 files): topic-work grew to 153 s while weighted at 125 s, pushing slice 0/3 to sum=374 s (184 s test / 214 s job,
# max 278 s) vs 279 s on 1/3 (149 s) and 264 s on 2/3 (139 s). Files >= 3 s in that run are weighted at their CI
# seconds (`lock-calls-answer.test.ts` and `core.test.ts` keep baseline 3), the rest at 1.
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
long="test/topic-work.test.ts:153 test/topic-bytes.test.ts:54 test/real-size-app.test.ts:38"
long="$long test/mesh.test.ts:31 test/list-rows.test.ts:26 test/lock-handover-crowd.test.ts:26"
long="$long test/vault.test.ts:23 test/rows-changed.test.ts:22 test/view-work.test.ts:21"
long="$long test/profile-rows.test.ts:18 test/core-flows.test.ts:17 test/fill.test.ts:17"
long="$long test/lock-handover.test.ts:16 test/lock-topic-work.test.ts:14 test/downloads.test.ts:13"
long="$long test/views.test.ts:13 test/lock-handover-crowd-reads.test.ts:13 test/station-flows.test.ts:12"
long="$long test/chat-told.test.ts:12 test/vault-replace-recovery.test.ts:12 test/lock-statements.test.ts:12"
long="$long test/kept.test.ts:11 test/lock-pair-faults.test.ts:11 test/lock-statements-made.test.ts:11"
long="$long test/cold-open.test.ts:10 test/lock-admits.test.ts:10 test/lock-pair.test.ts:9"
long="$long test/lock-handover-model.test.ts:9 test/lock-moved-state.test.ts:8 test/screens.test.ts:8"
long="$long test/lock-pair-modes-faults.test.ts:8 test/lock-station-states.test.ts:8 test/vault-tofu.test.ts:8"
long="$long test/chat-open-cost.test.ts:7 test/passwords.test.ts:7 test/station-file-preview.test.ts:7"
long="$long test/lock-pending.test.ts:7 test/cold-start-db.test.ts:6 test/answer-timing.test.ts:6"
long="$long test/cloud-lock-coordination.test.ts:6 test/lock-left-out.test.ts:6 test/composer.test.ts:6"
long="$long test/lock-adopt-new-root.test.ts:5 test/personal-calls-answer.test.ts:5 test/lock-pair-find.test.ts:5"
long="$long test/workspace-vault.test.ts:4 test/data.test.ts:4 test/lock-signs-again.test.ts:4"
long="$long test/reconnect-recovery.test.ts:4 test/lock-state-invariants.test.ts:4"
long="$long test/workspace-vault-join.test.ts:3 test/profiles-part.test.ts:3 test/part-told.test.ts:3"
long="$long test/lock-stations.test.ts:3 test/lock-prompts.test.ts:3 test/lock-calls-answer.test.ts:3 test/core.test.ts:3"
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
