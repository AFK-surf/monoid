import { tr, type Lang } from "./i18n.ts";

export const TUI_FEED = /^tui\/(beta\/)?latest\.json$/;
export const TUI_ARCHIVE = /^tui\/monoid-tui-[0-9.]+-[0-9a-f]{16}-(darwin-arm64|linux-x64|linux-arm64)\.tar\.gz$/;

export function tuiInstallScript(origin: string, channel: "stable" | "beta" = "stable", lang: Lang = "zh"): string {
  const say = (key: string, args?: Record<string, string>) => tr(lang, `cloud.install.tui.${key}`, args);
  const feedInvalid = say("feedInvalid");
  const defaultOrigin = "'" + origin.replaceAll("'", "'\\''") + "'";
  return `#!/bin/sh
# curl -fsSL <origin>/install-tui.sh | sh
# Choose beta with ?channel=beta or MONOID_TUI_CHANNEL=beta.
set -eu
umask 077

default_origin=${defaultOrigin}
origin="\${MONOID_TUI_ORIGIN:-$default_origin}"
while [ "\${origin%/}" != "$origin" ]; do origin="\${origin%/}"; done
channel="\${MONOID_TUI_CHANNEL:-${channel}}"
install_dir="\${MONOID_TUI_INSTALL_DIR:-$HOME/.local/bin}"
case "$install_dir" in /*) ;; *) install_dir="$PWD/$install_dir" ;; esac
while [ "$install_dir" != / ] && [ "\${install_dir%/}" != "$install_dir" ]; do install_dir="\${install_dir%/}"; done
fail() { printf '%s\\n' "$*" >&2; exit 1; }

case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) platform=darwin-arm64 ;;
  Linux-x86_64) platform=linux-x64 ;;
  Linux-aarch64|Linux-arm64) platform=linux-arm64 ;;
  *) fail "${say("unsupported", { machine: "$(uname -sm)" })}" ;;
esac
case "$channel" in
  stable) feed=tui/latest.json ;;
  beta) feed=tui/beta/latest.json ;;
  *) fail "${say("channel")}" ;;
esac

tmp_root="\${TMPDIR:-/tmp}"
while [ "$tmp_root" != / ] && [ "\${tmp_root%/}" != "$tmp_root" ]; do tmp_root="\${tmp_root%/}"; done
tmp=$(mktemp -d "$tmp_root/monoid-tui.XXXXXX")
stage=
trap 'rm -rf "$tmp"; if [ -n "$stage" ]; then rm -f "$stage"; fi' EXIT
trap 'exit 1' HUP INT TERM

status=$(curl -sSL -w '%{http_code}' -o "$tmp/feed" --max-filesize 65536 -- "$origin/releases/$feed") ||
  fail "${say("feedFailed")}"
if [ "$status" = 404 ] && [ "$channel" = stable ]; then
  fail "${say("noStable", { command: "curl -fsSL '${origin}/install-tui.sh?channel=beta' | MONOID_TUI_CHANNEL=beta sh" })}"
fi
[ "$status" = 200 ] || fail "${say("feedFailed")} (HTTP $status)"

# Read a string at an exact object path. Feed keys and selected values are simple ASCII
# emitted by release-sign.ts. Other JSON strings and nested fields are skipped.
json_string() {
  LC_ALL=C awk -v wanted="$1" '
    function next_token(    token) {
      sub(/^[[:space:]]+/, "", rest)
      if (!match(rest, /^("([^"\\\\]|\\\\.)*"|[{}\\[\\],:]|true|false|null|-?[0-9]+([.][0-9]+)?([eE][-+]?[0-9]+)?)/)) return ""
      token = substr(rest, 1, RLENGTH)
      rest = substr(rest, RLENGTH + 1)
      return token
    }
    function value(path, depth, token,    key, name, sep) {
      if (depth > 24 || token == "") exit 1
      if (path == wanted) {
        if (found++ || token !~ /^"[^"\\\\]*"$/) exit 1
        result = substr(token, 2, length(token) - 2)
      }
      if (token == "{") {
        key = next_token()
        if (key == "}") return
        while (1) {
          if (key !~ /^"/ || next_token() != ":") exit 1
          name = substr(key, 2, length(key) - 2)
          value(path "/" (index(name, "/") ? "?" : name), depth + 1, next_token())
          sep = next_token()
          if (sep == "}") return
          if (sep != ",") exit 1
          key = next_token()
        }
      }
      if (token == "[") {
        key = next_token()
        if (key == "]") return
        while (1) {
          value(path "/[]", depth + 1, key)
          sep = next_token()
          if (sep == "]") return
          if (sep != ",") exit 1
          key = next_token()
        }
      }
      if (token ~ /^[}\\],:]$/) exit 1
    }
    { rest = (NR > 1 ? rest "\\n" : "") $0; if (length(rest) > 65536) { bad = 1; exit 1 } }
    END {
      if (bad || next_token() != "{") exit 1
      value("", 0, "{")
      if (!found || rest !~ /^[[:space:]]*$/) exit 1
      print result
    }
  ' "$2"
}
release=$(json_string /release "$tmp/feed") || fail "${feedInvalid}"
printf '%s' "$release" | base64 -d > "$tmp/release" 2>/dev/null ||
  printf '%s' "$release" | base64 -D > "$tmp/release" 2>/dev/null ||
  fail "${feedInvalid}"

kind=$(json_string /kind "$tmp/release") || fail "${feedInvalid}"
version=$(json_string /version "$tmp/release") || fail "${feedInvalid}"
file=$(json_string "/builds/$platform/file" "$tmp/release") || fail "${feedInvalid}"
sha=$(json_string "/builds/$platform/sha256" "$tmp/release") || fail "${feedInvalid}"
[ "$kind" = monoid-tui-release ] &&
  printf '%s\\n' "$version" | grep -Eq '^0\\.1\\.[1-9][0-9]*$' || fail "${feedInvalid}"
[ "\${#sha}" -eq 64 ] || fail "${feedInvalid}"
case "$sha" in *[!0-9a-f]*) fail "${feedInvalid}" ;; esac
prefix=$(printf '%.16s' "$sha")
[ "$file" = "tui/monoid-tui-$version-$prefix-$platform.tar.gz" ] || fail "${feedInvalid}"

curl -fsSL -o "$tmp/monoid-tui.tar.gz" -- "$origin/releases/$file" || fail "${say("downloadFailed")}"
if command -v sha256sum >/dev/null 2>&1; then
  actual=$(sha256sum < "$tmp/monoid-tui.tar.gz")
elif command -v shasum >/dev/null 2>&1; then
  actual=$(shasum -a 256 < "$tmp/monoid-tui.tar.gz")
else
  fail "${say("noSha")}"
fi
[ "\${actual%% *}" = "$sha" ] || fail "${say("shaMismatch")}"

mkdir -p "$install_dir"
dest="$install_dir/monoid-tui"
[ ! -d "$dest" ] || fail "${say("dirTaken", { path: "${dest}" })}"
stage=$(mktemp "$install_dir/.monoid-tui.XXXXXX")
tar -xzOf "$tmp/monoid-tui.tar.gz" monoid-tui > "$stage" || fail "${say("downloadFailed")}"
chmod 0755 "$stage"
out=$("$stage" --version </dev/null) && [ "$out" = "monoid-tui $version" ] || fail "${say("cannotRun")}"
mv -f "$stage" "$dest"
stage=
printf '%s\\n' "monoid-tui $version" "${say("installed", { path: "${dest}" })}"
case ":$PATH:" in
  *":$install_dir:"*|*":$install_dir/:"*) ;;
  *) printf '%s\\n' "${say("pathHint", { dir: "${install_dir}" })}" ;;
esac
`;
}
