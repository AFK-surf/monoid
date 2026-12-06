#!/bin/sh
# The client core's test files of one slice, I/N (scripts/check.sh's core-tests, CI's check-core), dealt by what each
# costs a runner's cores: the long files at their seconds below, the longest first, then every other file at two, each
# onto the slice with the least so far (the lowest among equals). Run in client/core-ts/.
# Measured across all 311 files on Linux x64 (pvg-office-2, 2026-12-06, each file alone in its own process, four side by
# side, total 1644.0 s): every file of 5 s or more at its rounded seconds, the rest at 2. Updating the table captures
# major test growth since 2026-12-04 (topic-bytes 82 -> 162 s, topic-work 63 -> 79 s, vault-replace-recovery 22 -> 73 s,
# vault-cross-workspace 8 -> 62 s, vault 38 -> 59 s, view-work 18 -> 32 s, views 11 -> 23 s, workspace-vault 7 -> 14 s,
# workspace-vault-join 6 -> 13 s, plus newly added heavy files like visited-chat-open 7 s, passwords 7 s, sync-priority
# 7 s, xshare 5 s, terminals 5 s, web-sql-bounds 5 s, usage-workload 5 s) that previously skewed check-core (2) to
# 252-270 s while slices 0/1 finished in 154-200 s.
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
long="test/topic-bytes.test.ts:162 test/topic-work.test.ts:79 test/vault-replace-recovery.test.ts:73"
long="$long test/real-size-app.test.ts:63 test/vault-cross-workspace.test.ts:62 test/vault.test.ts:59"
long="$long test/mesh.test.ts:46 test/view-work.test.ts:32 test/lock-handover-crowd.test.ts:29"
long="$long test/profile-rows.test.ts:29 test/views.test.ts:23 test/station-flows.test.ts:23"
long="$long test/rows-changed.test.ts:20 test/list-rows.test.ts:20 test/vault-tofu.test.ts:19"
long="$long test/screens.test.ts:17 test/lock-handover.test.ts:16 test/lock-topic-work.test.ts:16"
long="$long test/workspace-vault.test.ts:14 test/lock-pair-faults.test.ts:13 test/workspace-vault-join.test.ts:13"
long="$long test/kept.test.ts:12 test/chat-open-cost.test.ts:11 test/lock-pair-modes-faults.test.ts:11"
long="$long test/answer-timing.test.ts:11 test/downloads.test.ts:11 test/lock-left-out.test.ts:11"
long="$long test/fill.test.ts:11 test/lock-admits.test.ts:10 test/core-flows.test.ts:10"
long="$long test/work.test.ts:9 test/chat-told.test.ts:9 test/lock-handover-crowd-reads.test.ts:9"
long="$long test/writes-answer.test.ts:9 test/lock-statements.test.ts:9 test/personal-calls-answer.test.ts:9"
long="$long test/cold-open.test.ts:8 test/lock-statements-made.test.ts:8 test/lock-station-states.test.ts:8"
long="$long test/cold-start-db.test.ts:8 test/lock-pair.test.ts:8 test/cloud-lock-coordination.test.ts:7"
long="$long test/visited-chat-open.test.ts:7 test/passwords.test.ts:7 test/sync-priority.test.ts:7"
long="$long test/chat-moved.test.ts:7 test/lock-adopt-new-root.test.ts:7 test/lock-moved-state.test.ts:7"
long="$long test/transfers.test.ts:7 test/reconnect-recovery.test.ts:6 test/transcripts-shown.test.ts:6"
long="$long test/lock-pending.test.ts:6 test/profiles-part.test.ts:6 test/station.test.ts:6"
long="$long test/typography-prefs.test.ts:6 test/lock-pair-find.test.ts:5 test/station-file-preview.test.ts:5"
long="$long test/xshare.test.ts:5 test/terminals.test.ts:5 test/composer.test.ts:5"
long="$long test/lock-handover-model.test.ts:5 test/ways.test.ts:5 test/chat-open-lookup.test.ts:5"
long="$long test/web-sql-bounds.test.ts:5 test/part-told.test.ts:5 test/shared-changed.test.ts:5"
long="$long test/lock-state-invariants.test.ts:5 test/lock-signs-again.test.ts:5 test/lock-moved.test.ts:5"
long="$long test/personal-replaced-keepers.test.ts:5 test/usage-workload.test.ts:5"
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
