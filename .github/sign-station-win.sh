#!/bin/sh
# Signs the station's Windows PE parts (.exe, .dll, .node; called by scripts/station-bundle.sh in the station release
# job) with Authenticode via Azure Artifact Signing (jsign --storetype TRUSTEDSIGNING) and an RFC 3161 timestamp
# (http://timestamp.acs.microsoft.com/, jsign's default for TRUSTEDSIGNING). Signing runs on the station bundle host
# (macos-26 or ubuntu-24.04) with no Windows runner required, so Windows Defender ASR (e.g. C1DB55AB) and SmartScreen
# recognize AFK AI, Inc.'s Public Trust publisher identity on stillfail-cli.exe / stillfail-job.exe and every shipped
# station binary.
#
# Credentials come from the standard Azure environment variables read directly by jsign 7.7's AzureCredentials
# (AZURE_TENANT_ID, AZURE_CLIENT_ID, AZURE_CLIENT_SECRET) — never passed on argv — alongside the Artifact Signing
# target (AZURE_TRUSTED_SIGNING_ENDPOINT, AZURE_TRUSTED_SIGNING_ACCOUNT, AZURE_TRUSTED_SIGNING_CERT_PROFILE).
# With STILLFAIL_SIGN_WIN_RECORD nothing is signed: the file paths are written there, NUL-separated, for tests and
# dry-run verification (mirroring .github/sign-station.sh's STILLFAIL_SIGN_RECORD).
#   sign-station-win.sh FILE [FILE]…
set -eu
[ $# -ge 1 ] || { echo "usage: sign-station-win.sh FILE [FILE]…" >&2; exit 2; }
if [ -n "${STILLFAIL_SIGN_WIN_RECORD:-}" ]; then printf '%s\0' "$@" > "$STILLFAIL_SIGN_WIN_RECORD"; exit 0; fi
missing=""
for v in AZURE_TRUSTED_SIGNING_ENDPOINT AZURE_TRUSTED_SIGNING_ACCOUNT AZURE_TRUSTED_SIGNING_CERT_PROFILE \
         AZURE_TENANT_ID AZURE_CLIENT_ID AZURE_CLIENT_SECRET; do
  eval "val=\${$v:-}"
  [ -n "$val" ] || missing="$missing $v"
done
[ -z "$missing" ] || { echo "sign-station-win.sh: missing required environment variable(s):$missing" >&2; exit 1; }
command -v java >/dev/null 2>&1 || { echo "sign-station-win.sh: java is required to run jsign" >&2; exit 1; }
# Route every JAR override (STILLFAIL_JSIGN_JAR or JSIGN_JAR) through jsign.sh so the pinned SHA-256 is always verified.
jar_override="${STILLFAIL_JSIGN_JAR:-${JSIGN_JAR:-}}"
jsign_jar=$(STILLFAIL_JSIGN_JAR="$jar_override" sh "$(dirname "$0")/jsign.sh")
cleanup_jar=""
if [ -z "$jar_override" ]; then cleanup_jar=$(dirname "$jsign_jar"); fi
trap '[ -z "$cleanup_jar" ] || rm -rf "$cleanup_jar"' EXIT
java -jar "$jsign_jar" \
  --storetype TRUSTEDSIGNING \
  --keystore "$AZURE_TRUSTED_SIGNING_ENDPOINT" \
  --alias "$AZURE_TRUSTED_SIGNING_ACCOUNT/$AZURE_TRUSTED_SIGNING_CERT_PROFILE" \
  --alg SHA-256 \
  --replace \
  --name "still.fail" \
  --url "https://still.fail" \
  "$@"
