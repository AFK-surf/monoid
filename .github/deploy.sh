#!/bin/sh
# cloud/deploy.py in CI (.github/workflows/pipeline.yml): its deploy directory made for this run from the
# environment's secrets (removed after); the web build is handed to promote-web as a GitHub Actions artifact,
# and a dropped connection ("fetch failed") tried again, up to three times.
#   sh .github/deploy.sh [--dry-run] PART…
# The secrets, each a file's content (none of them needed for --dry-run): CLOUDFLARE_API_TOKEN (without it, the
# machine's own `wrangler login`), DEPLOY_KEYS_JSON (keys.json), GOOGLE_OAUTH_JSON (google-oauth.json), GCP_TELEMETRY_JSON (gcp-telemetry.json),
# VAPID_JSON, FCM_SERVICE_ACCOUNT_JSON, APNS_JSON (apns.json, the APNs key), FCM_SERVICE_ACCOUNT_MORE_JSON and APNS_MORE_JSON
# (the other product's apps' push credentials), APPLE_JSON (apple.json, Sign in with Apple), AFK_OIDC_JSON (afk-oidc.json, AFK sign-in), L4ES_OAUTH_JSON
# (l4es-oauth.json, the cloud's confidential OAuth client at L4ES: {client_id, client_secret}), L4ES_PLATFORM_JSON
# (l4es-platform.json, platform L4ES pool: {url, org_id, token}), REVIEW_ACCOUNTS_JSON
# (review-accounts.json, App Store review's password sign-in), FEEDBACK_TOKEN (feedback-token, the feedback monitor's: reads bug reports and marks their status), GUEST_GOOGLE_OAUTH_JSON, FORWARD_TO and
# FORWARD_SECRET (one cloud answering as the other product too: cloud/src/guests.ts), MOVING (any value: accounts moving
# between clouds, cloud/src/move.ts). STILLFAIL_CI_NATIVE_R2=on lets monoid CI issue a temporary credential for the CI bucket.
set -eu
cd "$(dirname "$0")/.."
# Refuse publishing enterprise-managed api/admin (or default parts, which include them) from the public core Worker in CI.
if [ "${GITHUB_ACTIONS:-}" = "true" ]; then
  dry_run=0
  check_only=0
  has_part=0
  has_enterprise_part=0
  skip_next=0
  for arg in "$@"; do
    if [ "$skip_next" = 1 ]; then
      skip_next=0
      continue
    fi
    case "$arg" in
      --dry-run) dry_run=1 ;;
      --check) check_only=1 ;;
      --google) skip_next=1 ;;
      -*) ;;
      api|admin) has_part=1; has_enterprise_part=1 ;;
      *) has_part=1 ;;
    esac
  done
  if [ "$dry_run" = 0 ] && [ "$check_only" = 0 ] && { [ "$has_enterprise_part" = 1 ] || [ "$has_part" = 0 ]; }; then
    echo "::error::refusing to deploy enterprise-managed api/admin (or default parts) via .github/deploy.sh in CI; use .github/deploy-enterprise.sh" >&2
    exit 2
  fi
fi
# Only the static builds in deploy.py's static_build_commands need the root install.
needs_root() {
  first=1
  build=0
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --skip-build|--check) return 1 ;;
      --google) [ "$#" -gt 1 ] || return 1; shift ;;
      -*) ;;
      *)
        case "$first:$1" in 1:promote-web|1:refresh-ci-r2-signer) return 1 ;; esac
        case "$1" in web|web-beta|admin|preview) build=1 ;; esac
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
put keys.json "${DEPLOY_KEYS_JSON:-}"
put google-oauth.json "${GOOGLE_OAUTH_JSON:-}"
put gcp-telemetry.json "${GCP_TELEMETRY_JSON:-}"
put vapid.json "${VAPID_JSON:-}"
put fcm-service-account.json "${FCM_SERVICE_ACCOUNT_JSON:-}"
put apns.json "${APNS_JSON:-}"
put fcm-service-account-more.json "${FCM_SERVICE_ACCOUNT_MORE_JSON:-}"
put apns-more.json "${APNS_MORE_JSON:-}"
put apple.json "${APPLE_JSON:-}"
put afk-oidc.json "${AFK_OIDC_JSON:-}"
put l4es-oauth.json "${L4ES_OAUTH_JSON:-}"
put l4es-platform.json "${L4ES_PLATFORM_JSON:-}"
put review-accounts.json "${REVIEW_ACCOUNTS_JSON:-}"
put feedback-token "${FEEDBACK_TOKEN:-}"
put guest-google-oauth.json "${GUEST_GOOGLE_OAUTH_JSON:-}"
put forward-to "${FORWARD_TO:-}"
put forward-secret "${FORWARD_SECRET:-}"
put moving "${MOVING:-}"
umask 022
# (another cloud's builds apart: STILLFAIL_CLOUD, cloud/deploy.py CLOUDS)
builds="$HOME/${STILLFAIL_CLOUD:-stillfail}-deploy/builds"
mkdir -p "$builds"
ln -s "$builds" "$dir/builds"
# The API and relay without keys.json would make new ones: everyone logged out, relay keys mismatched with the API.
need_keys=0
is_dry_or_check=0
skip_next=0
for arg in "$@"; do
  if [ "$skip_next" = 1 ]; then skip_next=0; continue; fi
  case "$arg" in
    --dry-run|--check) is_dry_or_check=1 ;;
    --google) skip_next=1 ;;
    -*) ;;
    api|relay) need_keys=1 ;;
  esac
done
if [ "$is_dry_or_check" = 0 ] && [ "$need_keys" = 1 ] && [ ! -s "$dir/keys.json" ]; then
  echo "DEPLOY_KEYS_JSON is not set: not deploying api/relay" >&2
  exit 1
fi
[ -n "${CLOUDFLARE_API_TOKEN:-}" ] || unset CLOUDFLARE_API_TOKEN
export STILLFAIL_DEPLOY_DIR="$dir"

for try in 1 2 3; do
  (cd cloud && python3 deploy.py "$@") > "$dir/out.txt" 2>&1 && break
  if [ $try = 3 ] || ! grep -q "fetch failed" "$dir/out.txt"; then tail -60 "$dir/out.txt"; exit 1; fi
  echo "network dropped (try $try), trying again"; sleep 10
done
grep -E "^(deploying|deployed|bundling|bundled|kept|check|note|promoting)" "$dir/out.txt" || true
