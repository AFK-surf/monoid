#!/usr/bin/env bash
# The lockfiles' git checkouts of the repositories named, whole, as pionc makes them for a repository whose packages
# carry native code (`<git_root>/checkouts/<rev>`: the tree at the locked rev, no .git), each repository and rev in
# parallel, so they are there before pionc is: pion-ui.yml's Windows jobs make invar's while caches restore and
# leave every other repository to `pionc fetch --locked` (pion-packages' revs it cuts to what their locked packages
# read, `sparse/<rev>`). Fails if any clone or checkout does.
#   pion_git_checkouts.sh --repo URL [--repo URL]... [--webview2 LOCK] GIT_ROOT MIRRORS LOCK...
# --webview2 LOCK: run fetch-webview2.sh of each of LOCK's checkouts that has one (invar's Windows host SDK), beside
# the checkouts rather than in series before the build.
set -euo pipefail

REPOS=()
WEBVIEW2_LOCK=""
while [ $# -gt 0 ]; do
  case "$1" in
    --repo) REPOS+=("$2"); shift 2 ;;
    --webview2) WEBVIEW2_LOCK="$2"; shift 2 ;;
    *) break ;;
  esac
done
if [ "${#REPOS[@]}" -eq 0 ] || [ $# -lt 3 ]; then
  echo "usage: $0 --repo URL [--repo URL]... [--webview2 LOCK] GIT_ROOT MIRRORS LOCK..." >&2
  exit 64
fi
GIT_ROOT="$1"
MIRRORS="$2"
shift 2

revs_of() { # url lock... -> the url's locked revs
  u="$1"
  shift
  awk -v u="\"$u\"" '/^git = /{g=$3} /^rev = /{if (g == u) print $3}' "$@" | tr -d '"' | sort -u
}

mkdir -p "$GIT_ROOT/checkouts" "$MIRRORS"
pids=""
for url in "${REPOS[@]}"; do
  (
    set -euo pipefail
    revs="$(revs_of "$url" "$@")"
    if [ -z "$revs" ]; then
      echo "pion_git_checkouts: $url is locked at no rev" >&2
      exit 1
    fi
    missing_revs=""
    for rev in $revs; do
      [[ "$rev" =~ ^[0-9a-f]{40}$ ]] || { echo "invalid locked git revision" >&2; exit 1; }
      if [ ! -d "$GIT_ROOT/checkouts/$rev" ]; then
        missing_revs="$missing_revs $rev"
      fi
    done
    if [ -n "$missing_revs" ]; then
      rpids=""
      for rev in $missing_revs; do
        (
          set -euo pipefail
          tmp="$(mktemp -d "$GIT_ROOT/checkouts/$rev.tmp.XXXXXX")"
          trap 'rm -rf "$tmp"' EXIT
          git init -q "$tmp"
          if ! git -C "$tmp" fetch -q --no-tags --depth 1 -- "$url" "$rev"; then
            # Some servers reject requests for an unadvertised commit.
            echo "Shallow fetch failed for $rev. Fetching the full repository." >&2
            mirror="$(mktemp -d "$MIRRORS/full.XXXXXX")"
            git clone -q --bare -- "$url" "$mirror"
            git -C "$tmp" fetch -q --no-tags "$mirror" "$rev"
          fi
          test "$(git -C "$tmp" rev-parse --verify 'FETCH_HEAD^{commit}')" = "$rev"
          git -C "$tmp" checkout -q --detach "$rev"
          test "$(git -C "$tmp" rev-parse HEAD)" = "$rev"
          git -C "$tmp" diff-index --quiet HEAD --
          rm -rf "$tmp/.git"
          mv "$tmp" "$GIT_ROOT/checkouts/$rev"
        ) &
        rpids="$rpids $!"
      done
      failed=0
      for pid in $rpids; do wait "$pid" || failed=1; done
      [ "$failed" = 0 ] || exit 1
    fi
    if [ -n "$WEBVIEW2_LOCK" ]; then
      sdk_revs="$(revs_of "$url" "$WEBVIEW2_LOCK")"
      for rev in $sdk_revs; do
        [[ "$rev" =~ ^[0-9a-f]{40}$ ]] || exit 1
        f="$GIT_ROOT/checkouts/$rev/packages/host/tools/fetch-webview2.sh"
        if [ -f "$f" ]; then sh "$f"; fi
      done
    fi
  ) &
  pids="$pids $!"
done
rc=0
for pid in $pids; do wait "$pid" || rc=1; done
exit "$rc"
