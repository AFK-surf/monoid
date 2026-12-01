#!/usr/bin/env bash
# Stage or restore an mbui-check test-binary directory through Cloudflare R2 (scripts/native-handoff.mjs).
#
# Producer:
#   bash scripts/mbui-artifact-handoff.sh put <part> <dir> <commit> [--manifest-out <path>]
#   Packs <dir> (when non-empty) into mbui-<slug>-<24hex>.tar.gz in a temporary staging directory and uploads it via
#   native-handoff.mjs put. With --manifest-out <path>, atomically writes natives.r2.json to <path> and leaves <dir>
#   read-only and untouched (so a failure or timeout at any point leaves <dir> intact for fallback artifact upload).
#   Without --manifest-out, replaces <dir> with natives.r2.json only after staging succeeds.
#
# Consumer (every runner):
#   [MBUI_HANDOFF_MANIFEST='[...]'] bash scripts/mbui-artifact-handoff.sh get <dir> <commit>
#   When MBUI_HANDOFF_MANIFEST is non-empty, writes it to <dir>/natives.r2.json first (skipping actions/download-artifact).
#   When <dir>/natives.r2.json is present, downloads and SHA-256-verifies the tarball via native-handoff.mjs get,
#   unpacks it into <dir>, and removes the manifest and tarball. Otherwise exits 0 unchanged (direct artifact).
set -euo pipefail

repo_root="$(cd "$(dirname "$0")/.." && pwd)"
op="${1:-}"

case "$op" in
  put)
    part="${2:?usage: mbui-artifact-handoff.sh put <part> <dir> <commit> [--manifest-out <path>]}"
    dir="${3:?usage: mbui-artifact-handoff.sh put <part> <dir> <commit> [--manifest-out <path>]}"
    commit="${4:?usage: mbui-artifact-handoff.sh put <part> <dir> <commit> [--manifest-out <path>]}"
    manifest_out=""
    if [ "${5:-}" = "--manifest-out" ]; then
      manifest_out="${6:?--manifest-out requires a path}"
      [ "$#" -eq 6 ] || { echo "mbui-artifact-handoff: unexpected arguments" >&2; exit 1; }
    elif [ "$#" -gt 4 ]; then
      echo "mbui-artifact-handoff: unexpected arguments: ${5:-}" >&2
      exit 1
    fi
    if [[ ! "$commit" =~ ^[0-9a-f]{40}$ ]]; then
      echo "mbui-artifact-handoff: invalid commit sha: $commit" >&2
      exit 1
    fi
    if [ ! -d "$dir" ] || [ -z "$(ls -A "$dir")" ]; then
      exit 0
    fi
    slug="${part//_/-}"
    if [[ ! "$slug" =~ ^[a-z0-9-]+$ ]]; then
      echo "mbui-artifact-handoff: invalid part name: $part" >&2
      exit 1
    fi
    archive="mbui-${slug}-${commit:0:24}.tar.gz"
    stage="$(mktemp -d "${RUNNER_TEMP:-/tmp}/mbui-handoff-stage.XXXXXX")"
    manifest_tmp=""
    trap 'rm -rf "$stage" ${manifest_tmp:+"$manifest_tmp"}' EXIT INT TERM
    if command -v pigz >/dev/null 2>&1; then
      tar -cf - -C "$dir" . | pigz -1 > "$stage/$archive"
    else
      GZIP=-1 tar -czf "$stage/$archive" -C "$dir" .
    fi
    GITHUB_SHA="$commit" STILLFAIL_NATIVE_PUT_CONCURRENCY="${STILLFAIL_NATIVE_PUT_CONCURRENCY:-4}" \
      node "$repo_root/scripts/native-handoff.mjs" put "$stage" "$stage/natives.r2.json"
    if [ ! -s "$stage/natives.r2.json" ]; then
      echo "mbui-artifact-handoff: native-handoff.mjs did not write natives.r2.json" >&2
      exit 1
    fi
    if [ -n "$manifest_out" ]; then
      manifest_dir="$(dirname "$manifest_out")"
      mkdir -p "$manifest_dir"
      manifest_tmp="$(mktemp "$manifest_dir/.mbui-handoff-manifest.XXXXXX")"
      cp "$stage/natives.r2.json" "$manifest_tmp"
      mv -f "$manifest_tmp" "$manifest_out"
      manifest_tmp=""
    else
      rm -rf "$dir"
      mkdir -p "$dir"
      mv "$stage/natives.r2.json" "$dir/natives.r2.json"
    fi
    ;;
  get)
    dir="${2:?usage: mbui-artifact-handoff.sh get <dir> <commit>}"
    commit="${3:?usage: mbui-artifact-handoff.sh get <dir> <commit>}"
    if [ -n "${MBUI_HANDOFF_MANIFEST:-}" ]; then
      mkdir -p "$dir"
      printf '%s\n' "$MBUI_HANDOFF_MANIFEST" > "$dir/natives.r2.json"
    fi
    if [ ! -f "$dir/natives.r2.json" ]; then
      exit 0
    fi
    if [[ ! "$commit" =~ ^[0-9a-f]{40}$ ]]; then
      echo "mbui-artifact-handoff: invalid commit sha: $commit" >&2
      exit 1
    fi
    STILLFAIL_NATIVE_CACHE="" node "$repo_root/scripts/native-handoff.mjs" get "$dir" "$commit"
    names="$(node -e '
      const fs = require("node:fs");
      const entries = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      if (!Array.isArray(entries) || entries.length === 0) throw new Error("empty manifest");
      for (const e of entries) {
        if (typeof e?.name !== "string" || !/^mbui-[a-z0-9-]+-[0-9a-f]{24}\.tar\.gz$/.test(e.name)) {
          throw new Error("unexpected mbui archive name: " + String(e?.name));
        }
        console.log(e.name);
      }
    ' "$dir/natives.r2.json")"
    while IFS= read -r name; do
      [ -n "$name" ] || continue
      tar -xzf "$dir/$name" -C "$dir"
      rm -f "$dir/$name"
    done <<< "$names"
    rm -f "$dir/natives.r2.json"
    ;;
  *)
    echo "Usage: mbui-artifact-handoff.sh put <part> <dir> <commit> | get <dir> <commit>" >&2
    exit 1
    ;;
esac
