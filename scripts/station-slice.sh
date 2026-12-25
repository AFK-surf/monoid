#!/bin/sh
# The station's test files of one slice, I/N (scripts/check.sh's station-tests, CI's check-station), dealt by what
# each costs a runner's cores: the long files at their seconds below, the longest first, then every other file at two
# (a slice of some 108 of them took 200 core-seconds on Studio), each onto the slice with the least so far (the lowest
# among equals). Dealt one long file to a slice by place, rules-fork (125 core-seconds, its model's draws on four
# workers) took 2 in its slice beside its share of the rest, check-station (2) 148-218 s where the others were 73-171,
# eight runs of 2026-11-14. Seconds are user and system time alone on Studio with four workers (LOCK_FORK_WORKERS=4,
# as CI's runners have), 2026-11-14. On CI those two model runners cost more than that beside a slice's other files:
# dealt at 125 and 46, check-station (0) with rules-fork was 145-187 s and (1) with lock-roster4 127-152, the others
# 79-137 (fork-pr-6238 43593595033, ci/film-macos-oldest 43593584773, 43593193529), so they count 230
# and 90, what those runs make of them. A file named here and gone is skipped; one grown long is added.
# Measured again file by file (each alone, four side by side, Studio, 2026-11-14): every file of 5 s or more at
# its seconds, rules-fork and lock-roster4 kept at what CI makes of their models' workers. Dealt with the old list's
# nine long files and 2 for the rest, slice 3 held 322 measured seconds where the others held 215-288, and was
# check-station (3) 184-204 s on every push for hours (comma-stats 27 s, replica-retire 20, mb-reader-timeline 18,
# mb-replica 16, autoarchive-last-bounded 14, accounts-routes 12, counted 2 each); dealt by these, 241-259 and
# rules-fork's slice 297. A file grown long is added, one named here and gone skipped.
# Measured again (every file, six side by side, Studio, 2026-11-16), after the lock models kept the signatures they had
# checked (lock-world-sim.ts) and the Comma statistics' tests stopped waiting 5 s a try on a database they hold
# (stats.ts `BUSY_MS`): each file at the larger of its core-seconds and its seconds, as its slot is held that long;
# rules-fork and lock-roster4 at what CI made of them before (230 and 90) times what their own time came to (129 core-s
# of 177, 27 of 63); cold-routes at its core-seconds (its 31 s are a Mac's qlmanage over a video that is none).
# Check-station (0) with rules-fork had been 119-187 s and (1) 127-190 where the others were 93-169 (2026-11-16).
# Measured again (2026-11-23, Linux x64, the 848 files each alone in its own process, four side by side as CI's
# runners have, LOCK_FORK_WORKERS=4): every file of 5 s or more at its seconds, the rest at 2 (those averaged 2.1). The
# list had stopped at 2026-11-16's 85 files while the files grew to 848: the MoonBit stations' live, e2e and fault
# files came at 2, and check-station (0) and (3) neared their 5 minutes (p90 271 and 254 s, the others 212-222, main's
# 34 runs of 2026-11-22). The list is dealt longest first whatever its order (the awk below sorts it), so a file added
# at its end is dealt in its place; dealt by these, the six slices hold within a few seconds of each other.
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
# Measured again on CI's own runners (2026-11-25, two runs of all seven slices of 45696584284 and 45698095993, each file
# timed from its start to its end four at a time in its slice's order, as run-files.mjs runs them): every file of 5 s
# or more at the mean of its two seconds, the rest at 2 (those averaged 1.8). Timed so on the runners, each file's
# seconds already hold what its slice's other files cost it, the lock models' four workers too, so no file is set by
# hand. The rules had gone through Pion's Wasm 4.8 times faster (#8402): rules-fork-person-a, -b and -c took 25-54 s
# and rules-fork 41 where they were dealt at 340 and 180, while legacy-agent-build, comma-stats-age-fair,
# projects-jsonl-and-sync and others of 20-45 s came at 2, so check-station (5) and (6) took 238-290 s where (0) and
# (2) took 164-192. Dealt by these, the seven slices of those runs come to 154-168 s, (0) with mb-fault-replica-retire
# alone at its 168.
# mb-fault-replica-retire's three tests are three files since (2026-11-26), its 168 shared by what each took alone on
# afk-ap-pool-eqk7e8 (Linux x64, two runs each, means 8.3, 38.5 and 106.2 s): the copies 9, the move 42, the faults 117.
# Recalibrated (2026-11-29): the seven LOCK_FORK_WORKERS=4 model files burn 3.4-4.1x CPU (measured via wait4 on
# afk-ap-pool-eqk7e8: rules-fork 97.4 core-s, rules-fork-person-a 74.5, lock-roster4 68.6, rules-fork-person-c 62.3,
# rules-fork-person-b 60.8, lock-fork-choice 21.3, lock-roster 9.7). Weighted only by wall time after #8770, slice 5
# drew rules-fork + lock-roster4 and slice 3 drew rules-fork-person-b/c + lock-fork-choice while slices 0-2 drew none,
# pushing check-station (5) to 211 s mean / 254-304 s max (timeout on fork-pr-9354 #46266763055) where slice 2 was
# 161 s. Those seven are now weighted at their CI-scaled core-seconds (1.75x eqk7e8 core-s, giving r=0.97 against
# 8 recent CI runs); grown files (mb-dirsync, agy, replica-stations, chat-handover-told) and 30 newly >= 5 s unlisted
# files from a uniform 951-file Linux x64 sweep are updated; shrunk comma-surface-scope (1.4 s) drops back to 2, and
# fsync-fixed legacy-edits-build (20.3 s -> 5.7 s solo) is set to 5. Each of the five heavy 4-worker files now lands on
# its own slice (814-816 units).
# Measured again on CI's runners (2026-12-10, two runs of all eight slices, each file's top-level tests summed as
# run-files.mjs reports them on every run now, the median of the two): every file of 5 s or more at its median, the rest
# at 2; the seven LOCK_FORK_WORKERS=4 model files keep their CI-scaled core-seconds above (what they cost a slice's
# other files beside their own wall). The list had stopped at 951 files while they grew to 1016: 21 of 5 s or more
# were unlisted or off by more than twice (mb-reader-usage-page 151 s dealt at 57, move-plan-bounded 47 at 23,
# workspace-connects 35 at 17), and the slices of today's runs ran 105-215 s. mb-reader-usage-page alone holds a
# slice at 114-189 s whatever the deal. run-files.mjs's `[timing]` lines name each run's files off this list by more
# than twice.
# Measured again on CI's runners (2026-12-13, three green eight-slice runs 49033735789, 49044860250 and
# 49075211846, 24 slices across 1082 test files): every file of 5 s or more at its three-run recalibrated
# seconds, the rest at 2; the seven LOCK_FORK_WORKERS=4 core_weighted files are recalibrated at 1.4x their
# three-run mean from 24-slice regression (r=0.918), and scale-reads (25 s) and scale-propagate (20 s) live here.
# Recalibrated on CI runners with Linux /dev/shm tmpfs scratch (2026-12-16, run 49727799116, 8 slices across 1125
# test files): updated all >= 5 s non-core files and dropped files shrunk below 5 s; core_weighted stays unchanged.
# Recalibrated on 5 green post-tmpfs CI runs (2026-12-16, runs 49748224452, 49750247664, 49750498365,
# 49752782885 and 49753029723, 40 slices across 1115 test files): 5-run medians for all >= 5 s non-core
# files, 1.6x 5-run wall medians for the 7 LOCK_FORK_WORKERS=4 core_weighted files (keeping all 5 heavy
# 4-worker files on separate shards), and 4-core proportional weights for the 6 split test pairs.
# Recalibrated on 5 green eight-slice merge-queue runs (2026-12-16, 49909396862, 49910920887, 49916044820,
# 49917479191 and 49917602126): 5-run medians (a run not listing a file counts it at 2) for every >= 5 s non-core file,
# the rest at 2; the 7 core_weighted files at 1.5x their 5-run wall medians (1.6x put lock-roster4 and
# rules-fork-person-c on one slice; 1.5x keeps the 5 heavy 4-worker files on 5 slices). Those runs' slices summed
# 274-608 s; dealt by these, the largest slice of each run comes to 385-487 (was 440-594), within 37-72 s of its
# smallest (was 154-279).
# Six green runs after the SQLite and Node cache changes (2026-12-17, 49985792778, 49985059504,
# 49985019605, 49984553383, 49984318407 and 49982040580). Use median seconds from 5 up, still
# counting the seven model files at 1.5 times their medians (at least 2 before scaling). Attribute lock-world-sim.ts to the
# lock-world-{1,2,3} entry on each slice. repo-branch-cleanup took 43-64 seconds, up from 21.
# Five green runs on 2026-12-17 (50071952171, 50073551262, 50073785268, 50075066736, 50079238929).
# Use the median from 5 s up, counting unreported files at 2. Split the old lock-world-sim total equally
# between parts 2 and 3 on slice 3. Part 1 ran alone on slice 7.
# Fit test step seconds against the sum of test seconds and the seven models' share across 40 slices.
# The slopes were 0.333 and -0.097. Count model seconds at (0.333 - 0.097) / 0.333 = 0.71 because the
# other files already include time waiting for the models' workers. Exclude these weights from drift warnings.
# Recalibrated (2026-12-19, Wave 182) from MQ run 50426697657 `[timing]` and 4-core A/B/B/A after fixing the Wasm
# lock-handle leak in rules-fork-check/lock-roster4-model (-49%..-60% wall/CPU across rules-fork* and lock-roster4),
# memoizing rules-lock (-78%), and speeding up repo-branch-cleanup (-52%): updated top stale non-core weights to
# MQ 50426697657 seconds and scaled the 7 sped-up files proportionally (keeping the 5 heavy 4-worker core_weighted
# files on separate shards).
# Recalibrated (2026-12-19, Wave 185) from MQ run 50435128063 `[timing]` and 4-core A/B/B/A after batching SQLite
# writes + template DB reuse in usage-cache (-78%), tmpfs/backoff/parallelism in agy (-49%) and agy-lifecycle, and
# MEMORY-journal seeding in move-world officeShape (move-plan-bounded -40%): updated top stale non-core weights to
# MQ 50435128063 seconds and scaled the sped-up files proportionally (keeping the 5 heavy 4-worker core_weighted
# files on separate shards).
# Linux merge queue 50487051470, 50487738525 and 50487856603 (2026-12-19): refresh the listed non-model
# files whose median reached 12 s. Keep the shorter files' weights and pool eligibility, and the models'
# core weights. The five largest models still land on separate slices.
# Linux merge queue 50525377590, 50525728980 and 50526626496 (2026-12-19): refresh listed non-model
# files with a median of at least 25 s. Keep pool eligibility and the five large models on separate slices.
# On 50529430493 the replayed spread fell from 120 to 47 s (sum of file seconds, unreported files at 2).
# Linux merge queue 50558884530 (2026-12-20). Update listed non-model files at 15 s or more, plus those off by
# more than 2x. Count chat-list-home-interleaved at 23 s (31 s times 0.73 in four-core ABBA runs).
# Add store (11 s, already isolated by its after hook). Keep pool eligibility and the five largest models apart.
# Linux merge queue 50615560407, 50616156628 and 50617574068 (2026-12-20). Use the median for listed
# non-model files whose old weight or median reached 25 s. Keep the five largest models on separate slices.
# Scale usage-15m by its four-core test time ratio (27 x 0.41). After the tab event, browser-headful-config
# takes less than a second. Keep it listed at 2 to preserve isolation. Both workload fixtures now fit at 2.
# Scale move-plan-bounded (32 x 0.66) and replica-s3 (33 x 0.79) by their mean wall time ratios on four cores.
# Scale cloud-archive-upkeep by its mean wall time ratio on four cores (44 x 0.89).
# Scale replica-heap-bounded by its mean four-core wall time ratio after the fold and restore changes (56 x 0.75).
# Linux merge_group runs 50825861380, 50824666292, 50820221437, 50818338636 and 50813176775
# (2026-12-21, 1,166 files). Use the five-run mean for listed files, with 2.5 s for each missing time.
# Multiply the seven core_weighted means by 1.20 to keep the five largest models on separate slices.
# Keep all 82 previous entries at 2 or more for isolation. Add 14 files that averaged at least 5 s.
# Linux main runs 51186381332 and 51185142670 (2026-12-22, 1,175 files, 8 slices). Use the two-run mean for
# reported files (>= 5 s or listed), counting an unreported run at the rest mean (0.73 s; 51186381332 0.721 s,
# 51185142670 0.730 s), and change the default weight for unlisted files from 2 to 1. Multiply the seven
# core_weighted means by 1.60 to keep all five heavy 4-worker models on separate slices (1.20 and 1.40 collided).
# Keep all 96 previous entries at 2 or more for isolation. Add 6 files averaging >= 5 s.
# Measured again (2026-12-23, 3 runs x 8 slices = 24 slices from 51211196679, 51210601249, 51209421135): normalized
# each slice's file seconds by its runner speed ratio (observed 0.68x-1.52x across runners) to separate true weight
# skew (116.5 s spread, s6=318.0 s vs s0=201.5 s) from runner CPU variance. Updated all observed entries to their
# speed-normalized 3-run medians (rules-fork dropped 64 -> 24, memory-sync-random-2 rose 26 -> 44, lock-world-2
# 16 -> 29, cloud-archive 28 -> 40), kept unseen entries unchanged for isolation, added 5 newly observed >= 4 s files,
# and scaled the 7 core_weighted files by 1.1x (keeps all 5 heavy 4-worker models on 5 separate slices while cutting
# simulated slice sum spread to 12.2 s).
# Measured again (2026-12-23, 3 complete MQ runs x 8 slices = 24 slices from 51272487902, 51271281103, 51266987419):
# normalized each slice's file seconds by its runner speed ratio (rest mean 0.559-0.854 s, 1.53x across runners)
# to separate true weight skew (63.4 s simulated spread, s2=296.1 s vs s6=232.8 s; observed norm avg s2=293.5 s,
# s3=289.4 s vs s6=226.8 s) from runner CPU variance. Updated all observed entries to their speed-normalized 3-run
# medians (unreported runs in 1/3 or 2/3 files imputed at 3.5 s raw normalized; unseen entries kept unchanged for
# isolation), added 3 newly observed >= 5 s files (context, feishu, jobs at 4), and scaled the 7 core_weighted files
# by 1.55x (places all 7 core_weighted files, including all 5 heavy 4-worker models, on 7 separate slices and cuts
# simulated slice sum spread from 63.4 s to 14.1 s).
# Measured again (2026-12-23, 5 complete Linux CI runs x 8 slices = 40 slices from 51330061045, 51333696836,
# 51333768455, 51336709745, 51336928114): normalized each slice's file seconds by its runner speed ratio
# (rest mean 0.572-0.867 s, med 0.695 s, 1.51x across runners). Updated all observed entries to their
# speed-normalized 5-run medians (missing runs imputed at 3.5 s, clamped to >= 4 for previously >= 4 listed
# files observed 1-2/5; 9 unseen listed entries kept at their prior weights; added comma-cmft-turn-tokens:6
# observed 4/5 at 5.5-7.0 s). Scaled the 7 core_weighted files by 1.35x their observed medians (places all
# 7 core_weighted files on 7 separate slices, load spread 1 s at 302-303; 5-run replay cuts avg spread
# 94.6 -> 25.4 s (-73.2%), mean slice spread 69.5 -> 13.9 s, and avg max 313.7 -> 267.6 s).
# Measured again (2026-12-23, 5 complete Linux MQ runs x 8 slices = 40 slices from
# 51431308433, 51426748124, 51426069546, 51426065847, 51425193014): normalized each slice's file seconds by its runner speed ratio
# (rest mean 0.554-0.891 s, med 0.725 s, 1.61x across runners).
# Updated observed entries to speed-normalized 5-run medians (missing runs imputed at 3.5 s, clamped >= 4
# for previously >= 4 entries observed 1-2/5; 10 unseen listed entries kept unchanged for isolation;
# added 11 newly observed >= 4 s files). Scaled the 7 core_weighted files by 1.20x (keeps all
# 5 heavy 4-worker models on 5 separate slices; 5-run direct replay cuts avg spread 91.1 -> 25.7 s (-71.8%),
# avg max 306.0 -> 267.2 s (-12.7%), median-runner bill 17.20 -> 16.00 m/run).
# Measured again (2026-12-24, 4 complete post-#15518/#15519 Linux MQ runs x 8 slices = 32 slices from
# 51533932711 [also includes #15531], 51533480141, 51531593836, 51531587374): normalized each slice's file
# seconds within its own shard (sum_s / shard_med_sum, 0.75x-1.28x) to avoid core_weighted contention bias
# in cross-shard rest_mean. Updated observed entries to within-shard-normalized 4-run medians (missing runs in
# 1-2/4 entries imputed at 3.5 s, clamped >= 4; unseen listed entries kept >= 2 for isolation; added
# test/screens.test.ts:5 observed once at 5 s raw). Scaled the 7 core_weighted files by 1.15x (keeps all 5 heavy
# 4-worker models on separate slices); kept cloud-archive-upkeep at 27 (pr-15531 norm 27.3) and set
# cloud-archive to 22 (4-run med 22.5, pr-15531 20.2). Kept N=8 (7 slices pushed P(maxJ>120s) to 56-58%).
core_weighted="test/rules-fork.test.ts test/rules-fork-person-a.test.ts test/lock-roster4.test.ts test/rules-fork-person-c.test.ts test/rules-fork-person-b.test.ts test/lock-fork-choice.test.ts test/lock-roster.test.ts"
long="test/rules-fork.test.ts:46 test/hub.test.ts:31 test/move-accounts.test.ts:29"
long="$long test/replica-heap-bounded.test.ts:29 test/replica-stations.test.ts:28 test/cloud-archive-upkeep.test.ts:27"
long="$long test/chat-handover-back.test.ts:25 test/lock-roster4.test.ts:25 test/mb-reader-timeline.test.ts:25"
long="$long test/chat-handover.test.ts:24 test/replica-retire.test.ts:24 test/chat-handover-moves.test.ts:23"
long="$long test/cloud-archive.test.ts:22 test/memory-sync-random-2.test.ts:22 test/memory-sync-random.test.ts:22"
long="$long test/mb-reader-search-chats.test.ts:20 test/scale-reads.test.ts:20 test/rules-fork-person-c.test.ts:19"
long="$long test/cas-image.test.ts:18 test/rules-fork-person-a.test.ts:18 test/chat-handover-steps.test.ts:17"
long="$long test/rules-fork-person-b.test.ts:17 test/builders-replica.test.ts:15 test/dirsync.test.ts:15"
long="$long test/lock-world-2.test.ts:15 test/mb-dirsync.test.ts:15 test/lock-world-1.test.ts:14"
long="$long test/replica-transcript.test.ts:14 test/hub-e2e.test.ts:13 test/lock-fork-choice.test.ts:13"
long="$long test/lock-world-3.test.ts:13 test/chat-handover-pause.test.ts:12 test/chat-handover-told.test.ts:12"
long="$long test/scale-propagate.test.ts:12 test/agy-lifecycle.test.ts:11 test/hub-routes.test.ts:11"
long="$long test/hub-tools.test.ts:11 test/mb-replica-fold.test.ts:11 test/move-plan-bounded.test.ts:11"
long="$long test/repo-branch-cleanup.test.ts:11 test/vault-mine-authors-bounded.test.ts:11 test/agy.test.ts:10"
long="$long test/mb-replica.test.ts:10 test/store.test.ts:10 test/thumbs.test.ts:10"
long="$long test/usage-cache.test.ts:10 test/agent-start-errors.test.ts:9 test/codex.test.ts:9"
long="$long test/garden-chat-sync.test.ts:9 test/json-startup.test.ts:9 test/mb-packed.test.ts:9"
long="$long test/reader-serve.test.ts:9 test/replica-s3.test.ts:9 test/usage-15m.test.ts:9"
long="$long test/lock-moved-model.test.ts:8 test/mb-reader-shared-rows-perf.test.ts:8 test/mb-reader-threads.test.ts:8"
long="$long test/mb-recent-chat.test.ts:8 test/card-answers-window.test.ts:7 test/chat-list-home-interleaved.test.ts:7"
long="$long test/comma-cmft-v2.test.ts:7 test/comma-router-once.test.ts:7 test/lock-roster.test.ts:7"
long="$long test/override-replace.test.ts:7 test/p0-privacy-delete-archive.test.ts:7 test/share-pool-login.test.ts:7"
long="$long test/subagent-hook.test.ts:7 test/w10-0-station-pion-guards.test.ts:7 test/workspace-connects.test.ts:7"
long="$long test/accounts-login.test.ts:6 test/accounts-routes.test.ts:6 test/autoarchive-unread-bounded.test.ts:6"
long="$long test/builders-recent.test.ts:6 test/cold-hub.test.ts:6 test/comma-cmft-turn-tokens.test.ts:6"
long="$long test/delete-marks-bounded.test.ts:6 test/feishu.test.ts:6 test/hermes.test.ts:6"
long="$long test/jobs-logs.test.ts:6 test/mb-reader-session-place.test.ts:6 test/mb-reader-shared-chats.test.ts:6"
long="$long test/mb-replica-carry.test.ts:6 test/new-account-cap.test.ts:6 test/projects-jsonl-and-sync.test.ts:6"
long="$long test/reader-contract-packed.test.ts:6 test/reader-line.test.ts:6 test/remote.test.ts:6"
long="$long test/session-folder-bounded.test.ts:6 test/signed.test.ts:6 test/browser-signin-revocation.test.ts:5"
long="$long test/chat-list-search-bounded.test.ts:5 test/comma-adaptive-page.test.ts:5 test/mb-session-backfill.test.ts:5"
long="$long test/pion-refusal-calls.test.ts:5 test/screens.test.ts:5 test/sending-pack.test.ts:5"
long="$long test/telegram.test.ts:5 test/transcripts.test.ts:5 test/updates.test.ts:5"
long="$long test/accounts-quota.test.ts:4 test/builders-stateful.test.ts:4 test/chat-marks-bounded.test.ts:4"
long="$long test/cold-compat.test.ts:4 test/context.test.ts:4 test/handover-bounded.test.ts:4"
long="$long test/jobs.test.ts:4 test/legacy-said-store.test.ts:4 test/legacy-said-write-bounded.test.ts:4"
long="$long test/mb-outflow-chats.test.ts:4 test/mb-search.test.ts:4 test/mb-usage-counter.test.ts:4"
long="$long test/memory-home-switch.test.ts:4 test/move-sizes.test.ts:4 test/reclaim-storage.test.ts:4"
long="$long test/search-scope-lifecycle.test.ts:4 test/share-pool.test.ts:4 test/shared-upload-delete.test.ts:4"
long="$long test/usage-compact-source.test.ts:4 test/browser-headful-config.test.ts:2 test/chat-handover-usage.test.ts:2"
long="$long test/claude-setup-token.test.ts:2 test/mb-legacy.test.ts:2 test/rules-lock.test.ts:2"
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
    for (r = 1; r <= NR; r++) if (!(all[r] in want)) put(all[r], 1)
  }'
