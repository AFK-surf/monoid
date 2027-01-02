#!/bin/sh
# Assemble AFK-surf/monoid-enterprise with the current AFK-surf/monoid checkout in a private
# temporary directory and deploy api, admin, or org without exposing private repository logs.
#   sh .github/deploy-enterprise.sh [--dry-run] [--ref <enterprise_ref>] <api|admin|org>
set -eu

dry_run=0
ent_ref=main
part=""

usage() {
  echo "usage: sh .github/deploy-enterprise.sh [--dry-run] [--ref <enterprise_ref>] <api|admin|org>" >&2
  exit 2
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run)
      dry_run=1
      ;;
    --ref)
      [ "$#" -ge 2 ] || usage
      [ -n "$2" ] || usage
      ent_ref=$2
      shift
      ;;
    --ref=*)
      ent_ref=${1#--ref=}
      [ -n "$ent_ref" ] || usage
      ;;
    --*)
      usage
      ;;
    api|admin|org)
      [ -z "$part" ] || usage
      part=$1
      ;;
    *)
      usage
      ;;
  esac
  shift
done

[ -n "$part" ] || usage
case "$ent_ref" in ""|-*|*..*|*[!A-Za-z0-9._/-]*) usage ;; esac

# Refuse custom repo URL overrides in GitHub Actions so credential and origin checks cannot be bypassed.
if [ "${GITHUB_ACTIONS:-}" = "true" ] && [ -n "${ENTERPRISE_REPO_URL:-}" ]; then
  echo "::error::ENTERPRISE_REPO_URL is forbidden when GITHUB_ACTIONS=true" >&2
  exit 2
fi

# Guard against deploying api without DEPLOY_KEYS_JSON before touching the network or private repo.
if [ "$dry_run" = 0 ] && [ "$part" = api ] && [ -z "${DEPLOY_KEYS_JSON:-}" ]; then
  echo "DEPLOY_KEYS_JSON is not set: not deploying the API" >&2
  exit 1
fi

# Resolve a relative local ENTERPRISE_REPO_URL before moving to the repository root.
repo_url="${ENTERPRISE_REPO_URL:-}"
is_local=0
case "$repo_url" in
  "") ;;
  file://*|/*) is_local=1 ;;
  ./*|../*)
    is_local=1
    repo_url="$PWD/$repo_url"
    ;;
  *)
    if [ -d "$repo_url" ]; then
      is_local=1
      repo_url="$PWD/$repo_url"
    fi
    ;;
esac

cd "$(dirname "$0")/.."
core_root=$PWD

# Clear inherited git redirection variables and GitHub Actions job-command files before any tool runs.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_COMMON_DIR
unset GITHUB_STEP_SUMMARY GITHUB_ENV GITHUB_PATH GITHUB_OUTPUT GITHUB_STATE

old_umask=$(umask)
umask 077
work=$(mktemp -d "${RUNNER_TEMP:-/tmp}/enterprise-deploy.XXXXXX")
cleanup() {
  rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

ent="$work/ent"
deploy_dir="$work/deploy"
log="$work/out.log"
ssh_key=""
known_hosts=""
mkdir -p "$ent" "$deploy_dir"
: > "$log"

verbose_dump() {
  if [ "${ENTERPRISE_DEPLOY_VERBOSE:-}" = 1 ] && [ "${GITHUB_ACTIONS:-}" != true ]; then
    cat "$log" >&2 || true
  fi
}

is_transient() {
  grep -qiE 'fetch failed|\[code: (5[0-9][0-9]|10013|10500)\]|(internal|authorization) server error|API returned a 5[0-9][0-9]|Transient Cloudflare error|Cloudflare failed, asked again' "$log"
}

fail_step() {
  label=$1
  rc=$2
  if is_transient; then
    echo "::error::enterprise $label failed (exit $rc; transient network/Cloudflare error)" >&2
  else
    echo "::error::enterprise $label failed (exit $rc) — reproduce in private repo CI" >&2
  fi
  verbose_dump
  exit "$rc"
}

print_safe_log() {
  grep -E '^(deploying|deployed|bundling|bundled|kept|check |note:|promoting|stillfail-org )' "$log" \
    | grep -vE '(/tmp/|RUNNER_TEMP|_temp/|enterprise-deploy\.|monoid-enterprise|/src/)' \
    | grep -vF -- "$work" \
    | grep -vF -- "$core_root" \
    | { if [ -n "${RUNNER_TEMP:-}" ]; then grep -vF -- "$RUNNER_TEMP"; else cat; fi; } || true
}

sh_quote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

# Strip production and enterprise credentials from package-manager subprocesses.
strip_deploy_secrets() {
  unset CLOUDFLARE_API_TOKEN DEPLOY_KEYS_JSON GOOGLE_CLIENT_SECRET SMTP_PASSWORD \
    RESEND_API_KEY TURNSTILE_SECRET SENTRY_DSN CLOUD_FORWARD_SECRET VAPID_JSON \
    L4ES_OAUTH_JSON L4ES_PLATFORM_JSON REPLICA_R2_JSON AFK_OIDC_PRIMARY \
    STILLFAIL_DEPLOY_DIR RELAY_TURN_SECRET CLOUDFLARE_TURN_TOKEN R2_ACCESS_KEY_ID \
    R2_SECRET_ACCESS_KEY MONOID_ENTERPRISE_DEPLOY_KEY PION_TOKEN \
    GOOGLE_OAUTH_JSON GCP_TELEMETRY_JSON FCM_SERVICE_ACCOUNT_JSON APNS_JSON \
    FCM_SERVICE_ACCOUNT_MORE_JSON APNS_MORE_JSON APPLE_JSON AFK_OIDC_JSON REVIEW_ACCOUNTS_JSON \
    FEEDBACK_TOKEN STRIPE_CONFIG_JSON AFK_CAN_DELETE_TOKEN GUEST_GOOGLE_OAUTH_JSON FORWARD_TO FORWARD_SECRET MOVING \
    STILLFAIL_ADMIN_EMAIL
}

clone_url=""
clone_mode=""
if [ "$is_local" = 1 ]; then
  clone_mode=local
  clone_url=$repo_url
elif [ -n "${MONOID_ENTERPRISE_DEPLOY_KEY:-}" ]; then
  clone_mode=ssh
  clone_url="${repo_url:-git@github.com:AFK-surf/monoid-enterprise.git}"
  ssh_key="$work/ssh_key"
  known_hosts="$work/known_hosts"
  printf '%s\n' "$MONOID_ENTERPRISE_DEPLOY_KEY" | tr -d '\r' > "$ssh_key"
  chmod 600 "$ssh_key"
  printf '%s\n' 'github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl' > "$known_hosts"
  chmod 600 "$known_hosts"
elif [ -n "${PION_TOKEN:-}" ]; then
  clone_mode=token
  clone_url="${repo_url:-https://github.com/AFK-surf/monoid-enterprise.git}"
else
  echo "::error::Missing enterprise read credential (set MONOID_ENTERPRISE_DEPLOY_KEY or grant PION_TOKEN read access to monoid-enterprise)" >&2
  exit 1
fi

run_clone_git() {
  case "$clone_mode" in
    ssh)
      ssh_cmd="ssh -i $(sh_quote "$ssh_key") -o IdentitiesOnly=yes -o UserKnownHostsFile=$(sh_quote "$known_hosts") -o StrictHostKeyChecking=yes -o BatchMode=yes -o ConnectTimeout=20 -o ServerAliveInterval=15 -o ServerAliveCountMax=3"
      GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND="$ssh_cmd" git "$@" >> "$log" 2>&1
      ;;
    token)
      auth=$(printf 'x-access-token:%s' "$PION_TOKEN" | base64 | tr -d '\n\r')
      GIT_TERMINAL_PROMPT=0 \
      GIT_HTTP_LOW_SPEED_LIMIT=1024 \
      GIT_HTTP_LOW_SPEED_TIME=20 \
      GIT_CONFIG_COUNT=1 \
      GIT_CONFIG_KEY_0=http.https://github.com/.extraheader \
      GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $auth" \
      git "$@" >> "$log" 2>&1
      ;;
    local)
      GIT_TERMINAL_PROMPT=0 git "$@" >> "$log" 2>&1
      ;;
  esac
}

clear_clone_creds() {
  if [ -n "$ssh_key" ]; then
    rm -f "$ssh_key"
  fi
  if [ -n "$known_hosts" ]; then
    rm -f "$known_hosts"
  fi
  unset MONOID_ENTERPRISE_DEPLOY_KEY
}

# Fetch full main history (private repo is small) so rollback SHAs on main can be verified as ancestors.
clone_rc=0
: > "$log"
(
  run_clone_git init -q "$ent" &&
  run_clone_git -C "$ent" remote add origin "$clone_url" &&
  run_clone_git -C "$ent" fetch -q --no-tags --no-recurse-submodules origin refs/heads/main:refs/remotes/origin/main
) || clone_rc=$?
if [ "$clone_rc" -ne 0 ]; then
  clear_clone_creds
  echo "::error::enterprise clone failed (exit $clone_rc) — verify MONOID_ENTERPRISE_DEPLOY_KEY or PION_TOKEN read access to private repo" >&2
  verbose_dump
  exit "$clone_rc"
fi

main_sha=""
rc=0
main_sha=$(git -C "$ent" rev-parse --verify 'refs/remotes/origin/main^{commit}' 2>>"$log") || rc=$?
if [ "$rc" -ne 0 ]; then
  clear_clone_creds
  echo "::error::enterprise clone failed (exit $rc) — verify MONOID_ENTERPRISE_DEPLOY_KEY or PION_TOKEN read access to private repo" >&2
  verbose_dump
  exit "$rc"
fi
if ! printf '%s\n' "$main_sha" | grep -qE '^[0-9a-f]{40}$'; then
  clear_clone_creds
  echo "enterprise-deploy: ref must resolve to a commit SHA on main" >&2
  exit 1
fi

target_sha=""
if [ "$ent_ref" = main ]; then
  target_sha=$main_sha
else
  rc=0
  run_clone_git -C "$ent" fetch -q --no-tags --no-recurse-submodules origin -- "$ent_ref" || rc=$?
  if [ "$rc" -ne 0 ]; then
    clear_clone_creds
    echo "::error::enterprise clone failed (exit $rc) — verify MONOID_ENTERPRISE_DEPLOY_KEY or PION_TOKEN read access to private repo" >&2
    verbose_dump
    exit "$rc"
  fi
  rc=0
  target_sha=$(git -C "$ent" rev-parse --verify 'FETCH_HEAD^{commit}' 2>>"$log") || rc=$?
  if [ "$rc" -ne 0 ]; then
    clear_clone_creds
    echo "::error::enterprise clone failed (exit $rc) — verify MONOID_ENTERPRISE_DEPLOY_KEY or PION_TOKEN read access to private repo" >&2
    verbose_dump
    exit "$rc"
  fi
  anc_rc=0
  git -C "$ent" merge-base --is-ancestor "$target_sha" "$main_sha" >> "$log" 2>&1 || anc_rc=$?
  if [ "$anc_rc" -ne 0 ]; then
    clear_clone_creds
    echo "enterprise-deploy: ref must be on main" >&2
    exit 1
  fi
fi

# Delete the temporary SSH key immediately after fetch, before checkout or any build/deploy runs.
clear_clone_creds

if ! printf '%s\n' "$target_sha" | grep -qE '^[0-9a-f]{40}$'; then
  echo "enterprise-deploy: ref must resolve to a commit SHA on main" >&2
  exit 1
fi

co_rc=0
git -C "$ent" checkout -q --detach "$target_sha" >> "$log" 2>&1 || co_rc=$?
if [ "$co_rc" -ne 0 ]; then
  echo "::error::enterprise clone failed (exit $co_rc) — verify MONOID_ENTERPRISE_DEPLOY_KEY or PION_TOKEN read access to private repo" >&2
  verbose_dump
  exit "$co_rc"
fi
echo "enterprise-deploy: enterprise_commit=$target_sha"

# Populate the deploy secrets directory while umask is still 077.
put() {
  if [ -n "$2" ]; then
    printf '%s' "$2" > "$deploy_dir/$1"
  fi
}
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
# The API reads primary as a JSON boolean. An unset override preserves the existing setting.
if [ "$part" = api ] && [ -n "${AFK_OIDC_PRIMARY:-}" ]; then
  python3 - "$deploy_dir/afk-oidc.json" <<'PY'
import json, os, sys
from pathlib import Path

path = Path(sys.argv[1])
flag = os.environ["AFK_OIDC_PRIMARY"].lower()
if flag not in ("1", "0", "true", "false"):
    sys.exit("AFK_OIDC_PRIMARY must be 1, 0, true or false")
try:
    config = json.loads(path.read_text())
except (OSError, ValueError):
    sys.exit("AFK_OIDC_PRIMARY requires AFK_OIDC_JSON")
if not isinstance(config, dict):
    sys.exit("AFK_OIDC_JSON must be a JSON object")
config["primary"] = flag in ("1", "true")
path.write_text(json.dumps(config))
PY
fi
put l4es-oauth.json "${L4ES_OAUTH_JSON:-}"
put l4es-platform.json "${L4ES_PLATFORM_JSON:-}"
put replica-r2.json "${REPLICA_R2_JSON:-}"
put review-accounts.json "${REVIEW_ACCOUNTS_JSON:-}"
put feedback-token "${FEEDBACK_TOKEN:-}"
put stripe-config.json "${STRIPE_CONFIG_JSON:-}"
put afk-can-delete-token "${AFK_CAN_DELETE_TOKEN:-}"
put guest-google-oauth.json "${GUEST_GOOGLE_OAUTH_JSON:-}"
put forward-to "${FORWARD_TO:-}"
put forward-secret "${FORWARD_SECRET:-}"
put moving "${MOVING:-}"

if [ "$dry_run" = 0 ] && [ "$part" = api ] && [ ! -s "$deploy_dir/keys.json" ]; then
  echo "DEPLOY_KEYS_JSON is not set: not deploying the API" >&2
  exit 1
fi

umask "$old_umask"

# main's head is assembled with this checkout, so a public change reaches the next deploy. A rollback (an older commit
# of enterprise main) is assembled with the public commit it pins instead, which has what that version imports (this
# checkout may have dropped it), and only when that commit is in this checkout's history.
core_source=$core_root
if [ "$target_sha" != "$main_sha" ]; then
  pinned_core=$(git -C "$ent" ls-tree "$target_sha" monoid 2>>"$log" | awk '$1 == "160000" && $2 == "commit" { print $3 }')
  if ! printf '%s\n' "$pinned_core" | grep -qE '^[0-9a-f]{40}$'; then
    echo "enterprise-deploy: enterprise commit $target_sha pins no public commit" >&2
    exit 1
  fi
  core_source="$work/core"
  stray="$work/core-not-in-history"
  : > "$log"
  rc=0
  # Every git run here may fetch (a partial checkout fetches the blobs it lacks as it reads them), so none sees the
  # deploy credentials.
  (
    strip_deploy_secrets
    cd "$core_root" &&
    # Its files first, whole (a shallow fetch of one commit), then the history above it without files.
    if ! git cat-file -e "$pinned_core^{commit}" 2>/dev/null; then
      git fetch -q --no-tags --depth=1 origin "$pinned_core"
    fi &&
    if [ "$(git rev-parse --is-shallow-repository)" = true ]; then
      bash scripts/git-history.sh
    fi || exit
    if ! git merge-base --is-ancestor "$pinned_core" HEAD; then
      : > "$stray"
      exit 1
    fi
    mkdir -p "$core_source" &&
    git archive --format=tar -o "$work/core.tar" "$pinned_core" &&
    tar -xf "$work/core.tar" -C "$core_source" &&
    rm -f "$work/core.tar"
  ) >> "$log" 2>&1 || rc=$?
  if [ -e "$stray" ]; then
    echo "enterprise-deploy: public commit $pinned_core is not in this checkout's history" >&2
    exit 1
  fi
  if [ "$rc" -ne 0 ]; then
    fail_step "$part rollback public commit" "$rc"
  fi
  echo "enterprise-deploy: rollback_core_commit=$pinned_core"
fi

# The enterprise checkout supplies its own API, console and Cloud toolchain.
rm -rf "$ent/monoid"
mkdir -p "$ent/monoid"

copy_entry() {
  src=$1
  dst=$2
  if ! cp -al "$src" "$dst" 2>/dev/null; then
    rm -rf "$dst"
    cp -a "$src" "$dst"
  fi
}

# The API runs the public cloud modules and reads the relay limits and counters; its self-hosted runtime, migrations
# and side tests are the public ones as well. Only the directories present at checkout are copied.
copy_cloud_sources() (
  strip_deploy_secrets
  python3 - "$core_source/cloud" "$ent/monoid/cloud" <<'PY'
import shutil, sys
from pathlib import Path

source, target = map(Path, sys.argv[1:])
for name in ("src", "relay", "selfhost", "migrations", "side"):
    directory = source / name
    if directory.is_dir() and not directory.is_symlink():
        shutil.copytree(directory, target / name, symlinks=True, ignore=shutil.ignore_patterns("node_modules"))
PY
)

for entry in "$core_source"/* "$core_source"/.[!.]* "$core_source"/..?*; do
  [ -e "$entry" ] || [ -L "$entry" ] || continue
  name=${entry##*/}
  case "$name" in
    .git|node_modules|dist) continue ;;
    cloud) copy_cloud_sources > "$log" 2>&1 || fail_step "$part public sources" "$?" ;;
    *) copy_entry "$entry" "$ent/monoid/$name" ;;
  esac
done

if [ "$part" = admin ]; then
  # Only main's head reuses this checkout's install: its packages link into this checkout (`link:` ones), so a
  # rollback's public commit installs its own.
  if [ -d "$core_root/node_modules" ] && [ "$core_source" = "$core_root" ]; then
    ln -s "$core_root/node_modules" "$ent/monoid/node_modules"
  else
    : > "$log"
    rc=0
    (
      strip_deploy_secrets
      cd "$ent/monoid" &&
      pnpm install --frozen-lockfile --prefer-offline --ignore-scripts
    ) >> "$log" 2>&1 || rc=$?
    if [ "$rc" -ne 0 ]; then
      fail_step "$part dependencies" "$rc"
    fi
  fi
fi

# Verify the assembled monoid + monoid-enterprise combination before exposing deploy secrets.
pre_deploy_check="$ent/scripts/pre-deploy-check.sh"
if [ ! -f "$pre_deploy_check" ]; then
  echo "::error::enterprise $part pre-deploy check missing — reproduce in private repo CI" >&2
  exit 1
fi
: > "$log"
rc=0
(
  strip_deploy_secrets
  cd "$ent" &&
  sh "./scripts/pre-deploy-check.sh" "$part"
) >> "$log" 2>&1 || rc=$?
if [ "$rc" -ne 0 ]; then
  fail_step "$part pre-deploy check" "$rc"
fi

export STILLFAIL_DEPLOY_DIR="$deploy_dir"
if [ -z "${CLOUDFLARE_API_TOKEN:-}" ]; then
  unset CLOUDFLARE_API_TOKEN
fi

run_with_retry() {
  label=$1
  shift
  try=1
  while :; do
    : > "$log"
    if "$@" >> "$log" 2>&1; then
      break
    else
      rc=$?
    fi
    if [ "$try" = 3 ] || ! grep -q "fetch failed" "$log"; then
      fail_step "$label" "$rc"
    fi
    echo "network dropped (try $try), trying again"
    sleep 10
    try=$((try + 1))
  done
  print_safe_log
}

case "$part" in
  api|admin)
    unset PION_TOKEN
    if [ "$dry_run" = 1 ]; then
      run_with_retry "$part" python3 "$ent/cloud/deploy.py" --dry-run "$part"
    else
      run_with_retry "$part" python3 "$ent/cloud/deploy.py" "$part"
    fi
    ;;
  org)
    if [ -z "${STILLFAIL_ORG_OUT:-}" ] || [ ! -f "$STILLFAIL_ORG_OUT/index.html" ]; then
      tools_temp="${RUNNER_TEMP:-$work/runner-temp}"
      mkdir -p "$tools_temp"
      : > "$log"
      rc=0
      (
        cd "$ent" &&
        RUNNER_TEMP="$tools_temp" bash -euo pipefail -c '
          bash scripts/web-tools.sh
          source "$RUNNER_TEMP/org-tools/env"
          unset STILLFAIL_ORG_OUT
          bash org-console/scripts/build-web.sh
        '
      ) >> "$log" 2>&1 || rc=$?
      if [ "$rc" -ne 0 ]; then
        fail_step "org build" "$rc"
      fi
      if [ -n "${STILLFAIL_ORG_OUT:-}" ]; then
        mkdir -p "$STILLFAIL_ORG_OUT"
        cp -R "$ent/dist/cloud-org/." "$STILLFAIL_ORG_OUT/"
      fi
    fi
    unset PION_TOKEN
    # Use the same frozen Wrangler install as the API and admin.
    : > "$log"
    rc=0
    (
      strip_deploy_secrets
      cd "$ent" &&
      python3 -c 'from cloud.deploy import ensure_dependencies; ensure_dependencies()'
    ) >> "$log" 2>&1 || rc=$?
    if [ "$rc" -ne 0 ]; then
      fail_step "org worker dependencies" "$rc"
    fi
    mkdir -p "$ent/org-console/worker"
    rm -rf "$ent/org-console/worker/node_modules"
    ln -s "$ent/cloud/node_modules" "$ent/org-console/worker/node_modules"
    if [ ! -x "$ent/org-console/worker/node_modules/.bin/wrangler" ]; then
      echo "::error::enterprise org worker missing wrangler in cloud/node_modules" >&2
      exit 1
    fi
    if [ "$dry_run" = 1 ]; then
      run_with_retry "org" python3 "$ent/org-console/worker/deploy-org.py" --skip-build --dry-run
    else
      run_with_retry "org" python3 "$ent/org-console/worker/deploy-org.py" --skip-build
    fi
    ;;
esac
