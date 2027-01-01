#!/bin/sh
# CI wrapper for the public static sites, relay and release tools in cloud/deploy.py.
set -eu
cd "$(dirname "$0")/.."

dry_or_check=0
has_part=0
need_keys=0
for arg in "$@"; do
  case "$arg" in
    --dry-run|--check) dry_or_check=1 ;;
    -*) ;;
    api|admin)
      echo "::error::refusing to deploy api/admin via .github/deploy.sh; use .github/deploy-enterprise.sh" >&2
      exit 2 ;;
    relay) has_part=1; need_keys=1 ;;
    *) has_part=1 ;;
  esac
done
if [ "$has_part" = 0 ]; then
  if [ "${GITHUB_ACTIONS:-}" = true ] && [ "$dry_or_check" = 0 ]; then
    echo "::error::name public parts explicitly in CI; use .github/deploy-enterprise.sh for api/admin" >&2
    exit 2
  fi
  need_keys=1
fi
# Only the static builds in deploy.py's static_build_commands need the root install.
needs_root() {
  first=1
  build=0
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --skip-build|--check) return 1 ;;
      -*) ;;
      *)
        case "$first:$1" in 1:promote-web|1:refresh-ci-r2-signer) return 1 ;; esac
        case "$1" in web|web-beta|preview) build=1 ;; esac
        first=0 ;;
    esac
    shift
  done
  [ "$first" = 1 ] || [ "$build" = 1 ]
}

install_deps() { pnpm install --frozen-lockfile --prefer-offline > /dev/null; }
if needs_root "$@"; then
  install_deps &
  root_pid=$!
  (cd cloud && install_deps) &
  cloud_pid=$!
  status=0
  wait "$root_pid" || status=$?
  wait "$cloud_pid" || status=$?
  [ "$status" = 0 ] || exit "$status"
else
  (cd cloud && install_deps)
fi

dir=$(mktemp -d "${RUNNER_TEMP:-/tmp}/stillfail-deploy.XXXXXX")
trap 'rm -rf "$dir"' EXIT
umask 077
put() { if [ -n "$2" ]; then printf '%s' "$2" > "$dir/$1"; fi; }
if [ "$need_keys" = 1 ] && [ "$dry_or_check" = 0 ]; then
  put keys.json "${DEPLOY_KEYS_JSON:-}"
  if [ ! -s "$dir/keys.json" ]; then
    echo "DEPLOY_KEYS_JSON is not set: not deploying relay" >&2
    exit 1
  fi
fi
umask 022
# (another cloud's builds apart: STILLFAIL_CLOUD, cloud/deploy.py CLOUDS)
builds="$HOME/${STILLFAIL_CLOUD:-stillfail}-deploy/builds"
mkdir -p "$builds"
ln -s "$builds" "$dir/builds"
[ -n "${CLOUDFLARE_API_TOKEN:-}" ] || unset CLOUDFLARE_API_TOKEN
export STILLFAIL_DEPLOY_DIR="$dir"

for try in 1 2 3; do
  (cd cloud && python3 deploy.py "$@") > "$dir/out.txt" 2>&1 && break
  if [ $try = 3 ] || ! grep -q "fetch failed" "$dir/out.txt"; then tail -60 "$dir/out.txt"; exit 1; fi
  echo "network dropped (try $try), trying again"; sleep 10
done
grep -E "^(deploying|deployed|bundling|bundled|kept|check|note|promoting)" "$dir/out.txt" || true
