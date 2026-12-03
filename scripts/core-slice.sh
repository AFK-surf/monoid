#!/bin/sh
# The client core's test files of one slice, I/N (scripts/check.sh's core-tests, CI's check-core), dealt by what each
# costs a runner's cores: the long files at their seconds below, the longest first, then every other file at two, each
# onto the slice with the least so far (the lowest among equals). Run in client/core-ts/.
# Measured across all 293 files on Linux x64 (pvg-office-1, 2026-12-03, each file alone in its own process, four side by
# side, 0 failures, total 1300.8 s): every file of 5 s or more at its rounded seconds, the rest at 2. Updating the table
# captures newly added heavy files (such as vault-tofu 17 s, lock-adopt-new-root 10 s, cloud-lock-coordination 9 s,
# workspace-vault 7 s) and grown files (topic-bytes 66 s, topic-work 48 s, mesh 45 s, real-size-app 44 s,
# profile-rows 23 s) so longest-first dealing through test/run-files.mjs keeps all three slices balanced with no
# late-tail stragglers.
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
long="test/topic-bytes.test.ts:66 test/topic-work.test.ts:48 test/mesh.test.ts:45"
long="$long test/real-size-app.test.ts:44 test/lock-handover-crowd.test.ts:40 test/vault.test.ts:34"
long="$long test/list-rows.test.ts:29 test/profile-rows.test.ts:23 test/lock-handover.test.ts:20"
long="$long test/kept.test.ts:18 test/vault-tofu.test.ts:17 test/lock-topic-work.test.ts:16"
long="$long test/lock-pair-modes-faults.test.ts:16 test/core-flows.test.ts:16 test/view-work.test.ts:16"
long="$long test/rows-changed.test.ts:16 test/lock-admits.test.ts:15 test/lock-pair-faults.test.ts:15"
long="$long test/downloads.test.ts:15 test/fill.test.ts:14 test/station-flows.test.ts:14"
long="$long test/lock-left-out.test.ts:14 test/lock-handover-crowd-reads.test.ts:13"
long="$long test/lock-statements-made.test.ts:12 test/screens.test.ts:12 test/cold-start-db.test.ts:12"
long="$long test/lock-statements.test.ts:12 test/lock-station-states.test.ts:10 test/cold-open.test.ts:10"
long="$long test/lock-adopt-new-root.test.ts:10 test/answer-timing.test.ts:10 test/chat-open-cost.test.ts:10"
long="$long test/chat-told.test.ts:10 test/cloud-lock-coordination.test.ts:9 test/views.test.ts:9"
long="$long test/lock-handover-model.test.ts:9 test/lock-moved-state.test.ts:9 test/lock-pair.test.ts:9"
long="$long test/personal-calls-answer.test.ts:8 test/workspace-vault.test.ts:7 test/lock-pending.test.ts:7"
long="$long test/lock-state-invariants.test.ts:7 test/lock-pair-find.test.ts:7 test/composer.test.ts:7"
long="$long test/lock-signs-again.test.ts:6 test/vault-cross-workspace.test.ts:6 test/data.test.ts:6"
long="$long test/lock-calls-answer.test.ts:6 test/lock-moved.test.ts:6 test/chat-moved.test.ts:6"
long="$long test/profiles-part.test.ts:6 test/reconnect-recovery.test.ts:6 test/core.test.ts:5"
long="$long test/lock-prompts.test.ts:5 test/decorate-twice.test.ts:5 test/lock-follows-forks.test.ts:5"
long="$long test/lock-stations.test.ts:5 test/personal-replaced-keepers.test.ts:5 test/font-files.test.ts:5"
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
