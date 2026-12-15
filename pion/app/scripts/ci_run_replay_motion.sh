#!/bin/sh
# Run the graduated sfreplay_flows 60/120fps motion judge suite (extra args forwarded, e.g. --reuse-testbin).
set -eu
shard="$1"
shift
export MBUI_APP_MOD="$PWD/pion/app"
start=$(date +%s)
python3 pion/app/scripts/ci_run_sharded_tests.py pion/app/packages/sfreplay_flows \
  --shard "$shard" \
  --fps 60,120 \
  --weights-file pion/app/scripts/replay-motion-weights.json \
  --include-file bar_going_down_test.pion \
  --include-file drive_lend_test.pion \
  --include-file glass_test.pion \
  --include-file new_chat_test.pion \
  --include-file open_link_test.pion \
  --include-file paste_long_test.pion \
  --include-file places_test.pion \
  --include-file quote_test.pion \
  --include-file wide_switcher_test.pion \
  --include-file settings_vault_item_test.pion \
  --include-file send_card_paced_test.pion \
  --include-file send_text_test.pion \
  --include-file service_page_test.pion \
  --include-file settings_run_settings_test.pion \
  --include-file settings_station_mark_test.pion \
  --include-file share_new_chat_test.pion \
  --include-file sheet_drag_test.pion \
  --include-file sheets_sinking_test.pion \
  --include-file station_rename_test.pion \
  --include-file tapes_test.pion \
  --include-file video_frames_test.pion \
  --include-file viewer_test.pion \
  --include-file wide_new_chat_test.pion \
  --include-file wide_places_test.pion \
  --chunk-size 4 --jobs 4 "$@"
echo "Phase sfreplay_flows motion 60+120fps ($shard): $(( $(date +%s) - start ))s"
