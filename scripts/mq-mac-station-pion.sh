#!/usr/bin/env bash
# The host calls build.sh directly. Apply native.ts's post-build check before
# packing and before publishing (older queue runs did not check alignment).
set -euo pipefail
verify() {
  node --input-type=module - "$1" <<'JS'
import { readFileSync } from "node:fs";
import { verifyMachOLinkeditAlignment } from "./scripts/native.ts";
verifyMachOLinkeditAlignment(readFileSync(process.argv[2]), "station-pion");
JS
}

case "$1" in
  verify) verify "$2" ;;
  bundle)
    # Only the dependent bundle can take this run's artifact. It must not
    # search earlier runs or silently build a different binary on a miss.
    key="$(node scripts/native.ts key station-pion darwin-arm64)"
    dir="$RUNNER_TEMP/mq-station-pion"
    bash scripts/download-artifact.sh "$GITHUB_RUN_ID" "mq-native-station-pion-darwin-arm64-$key" "$dir"
    python3 - "$dir" "$key" "$STILLFAIL_NATIVE_INBOX" <<'PY'
from pathlib import Path
import sys
from scripts import ci_mq_native_artifact as mq

directory, key, inbox = sys.argv[1:]
mq.verify_extracted_dir(Path(directory), "station-pion", "darwin-arm64", key)
mq.write_native_inbox_tarball(Path(directory) / mq.BIN_NAME, part="station-pion",
                              target="darwin-arm64", native_key=key, inbox_dir=Path(inbox))
PY
    ;;
  publish)
    export STILLFAIL_NATIVE_INBOX="$RUNNER_TEMP/mq-native-inbox"
    key="$(node scripts/native.ts key station-pion darwin-arm64)"
    result="$(python3 scripts/ci_mq_native_artifact.py fetch \
      --part station-pion --target darwin-arm64 --native-key "$key" \
      --inbox-dir "$STILLFAIL_NATIVE_INBOX" --timeout 30)"
    printf '%s\n' "$result"
    if ! grep -qx 'hit=true' <<< "$result"; then
      echo 'published=false' >> "$GITHUB_OUTPUT"
      exit 0
    fi
    dir="$(node scripts/native.ts fetch station-pion darwin-arm64)"
    verify "$dir/stillfail-station-pion"
    node scripts/native.ts ensure --publish station-pion:darwin-arm64
    echo 'published=true' >> "$GITHUB_OUTPUT"
    ;;
  *) exit 2 ;;
esac
