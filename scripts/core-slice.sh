#!/bin/sh
# The client core's test files of one slice, I/N (scripts/check.sh's core-tests, CI's check-core), dealt by what each
# costs a runner's cores: the long files at their seconds below, the longest first, then every other file at one, each
# onto the slice with the least so far (the lowest among equals). Run in client/core-ts/.
# Calibrated from the per-file max across live CI `[timing]` runs 47988232582 and 47987296442 on ubuntu-24.04
# (2026-12-08, 334 files): after #11038 (1d968061ad) wired linear_js into inForce(), lock-handover-crowd grew from
# 26 s to 146 s while weighted at 26 s, pushing slice 2/3 to sum=414 s (185 s test / 231 s job on 47988232582 and
# >300 s timeout on 47987296442) vs 316 s on 0/3 and 292 s on 1/3. Reweighting puts topic-work (150 s) on 0/3,
# lock-handover-crowd (146 s) on 1/3, and topic-bytes/real-size-app/mesh on 2/3 (397 s/slice on the two-run max weights;
# live run 47993418075 measured sums 364 / 358 / 325 s and test wall 171 / 179 / 157 s).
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
long="test/topic-work.test.ts:150 test/lock-handover-crowd.test.ts:146 test/topic-bytes.test.ts:49"
long="$long test/real-size-app.test.ts:38 test/mesh.test.ts:36 test/lock-handover-crowd-reads.test.ts:32"
long="$long test/vault.test.ts:27 test/downloads.test.ts:21 test/list-rows.test.ts:20"
long="$long test/profile-rows.test.ts:20 test/view-work.test.ts:18 test/views.test.ts:15"
long="$long test/rows-changed.test.ts:13 test/screens.test.ts:13 test/vault-replace-recovery.test.ts:13"
long="$long test/fill.test.ts:12 test/lock-moved-state.test.ts:12 test/lock-statements-made.test.ts:12"
long="$long test/lock-topic-work.test.ts:12 test/station-flows.test.ts:12 test/answer-timing.test.ts:11"
long="$long test/core-flows.test.ts:11 test/lock-pair-faults.test.ts:11 test/kept.test.ts:10"
long="$long test/lock-admits.test.ts:10 test/lock-handover-model.test.ts:10 test/lock-handover.test.ts:10"
long="$long test/personal-calls-answer.test.ts:9 test/chat-told.test.ts:8 test/cold-open.test.ts:8"
long="$long test/lock-pending.test.ts:8 test/lock-statements.test.ts:8 test/lock-station-states.test.ts:8"
long="$long test/passwords.test.ts:8 test/vault-tofu.test.ts:8 test/composer.test.ts:7"
long="$long test/lock-pair-modes-faults.test.ts:7 test/chat-open-cost.test.ts:6 test/cloud-lock-coordination.test.ts:6"
long="$long test/cold-start-db.test.ts:6 test/lock-adopt-new-root.test.ts:6 test/lock-left-out.test.ts:6"
long="$long test/lock-pair.test.ts:6 test/reconnect-recovery.test.ts:5 test/workspace-vault-join.test.ts:5"
long="$long test/data.test.ts:4 test/font-files.test.ts:4 test/lock-calls-answer.test.ts:4"
long="$long test/lock-pair-find.test.ts:4 test/lock-signs-again.test.ts:4 test/lock-stations.test.ts:4"
long="$long test/plugin-module.test.ts:4 test/station-file-preview.test.ts:4 test/workspace-vault.test.ts:4"
long="$long test/core.test.ts:3 test/pick-stations.test.ts:3 test/profiles-part.test.ts:3"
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
