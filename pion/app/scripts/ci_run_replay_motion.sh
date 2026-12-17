#!/bin/sh
# Run the graduated sfreplay_flows 60/120fps motion judge suite.
# Usage:
#   ci_run_replay_motion.sh <shard> [extra ci_run_sharded_tests.py args...]
#   ci_run_replay_motion.sh <shard> --with-normal [extra ci_run_sharded_tests.py args...]
# With --with-normal, runs the full sfreplay_flows normal suite (1/1) and this motion shard
# together in one shared worker pool on a single linked testbin.
set -eu
shard="$1"
shift
with_normal=0
if [ "${1:-}" = "--with-normal" ]; then
  with_normal=1
  shift
fi
export STILLFAIL_APP_MOD="$PWD/pion/app"
start=$(date +%s)
motion_files="
  bar_going_down_test.pion
  drive_lend_test.pion
  glass_test.pion
  new_chat_test.pion
  open_link_test.pion
  paste_long_test.pion
  places_test.pion
  quote_test.pion
  wide_switcher_test.pion
  settings_vault_item_test.pion
  send_card_paced_test.pion
  send_text_test.pion
  service_page_test.pion
  settings_run_settings_test.pion
  settings_station_mark_test.pion
  share_new_chat_test.pion
  sheet_drag_test.pion
  sheets_sinking_test.pion
  station_rename_test.pion
  tapes_test.pion
  video_frames_test.pion
  viewer_test.pion
  wide_new_chat_test.pion
  wide_places_test.pion
"
if [ "$with_normal" -eq 1 ]; then
  set -- --shard 1/1 \
    --weights-file pion/app/scripts/replay-flows-weights.json \
    --chunk-size 2 --jobs 4 \
    --motion-fps 60,120 \
    --motion-shard "$shard" \
    --motion-weights-file pion/app/scripts/replay-motion-weights.json \
    --motion-chunk-size 1 \
    "$@"
  for f in $motion_files; do
    set -- "$@" --motion-include-file "$f"
  done
  python3 pion/app/scripts/ci_run_sharded_tests.py pion/app/packages/sfreplay_flows "$@"
  echo "Phase sfreplay_flows (1/1) + motion 60+120fps ($shard): $(( $(date +%s) - start ))s"
else
  set -- --shard "$shard" \
    --fps 60,120 --judge \
    --weights-file pion/app/scripts/replay-motion-weights.json \
    --chunk-size 1 --jobs 4 \
    "$@"
  for f in $motion_files; do
    set -- "$@" --include-file "$f"
  done
  python3 pion/app/scripts/ci_run_sharded_tests.py pion/app/packages/sfreplay_flows "$@"
  echo "Phase sfreplay_flows motion 60+120fps ($shard): $(( $(date +%s) - start ))s"
fi
