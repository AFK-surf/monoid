#!/usr/bin/env bash
# Builds the Monoid station's L4ES system image (README.md): L4ES's standard x86_64 image with Antigravity CLI and this
# directory's overlay added, packed for L4ES's custom images (scripts/l4es-image.sh).
#
#   station/l4es/mk-image.sh <out dir>
#
# Writes <out dir>/monoid-station-<sha256>.erofs.zst and <out dir>/monoid-station.json, the manifest the cloud reads
# (cloud/src/l4es.ts). CI runs it in a Debian 13 container (.github/workflows/monoid-station-image.yml).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
. "$here/../../scripts/l4es-image.sh"

# Antigravity CLI's Linux x64 build, as its installer (https://antigravity.google/cli) finds it in
# https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json. Codex and Claude
# Code come with the base image. A station updates each in its home on the volume, ahead of the image's.
AGY_URL=https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.7-6098544143237120/linux-x64/cli_linux_x64.tar.gz
AGY_SHA512=2de21550d8eebf98b21e7c5bbb430dadece3dc66a1ae021cab3feeab2fe42b76fc5729f446f4d7158f645225034b78465dcbdbcda4b7cab20500744de58fba6b

out=$(realpath -m "${1:?usage: mk-image.sh <out dir>}")
l4es_work
root=$L4ES_WORK/root
l4es_standard "$root"
for f in fusermount3 juicefs curl; do
  $sudo chroot "$root" sh -c "command -v $f" > /dev/null || { echo "mk-image.sh: the base image has no $f" >&2; exit 1; }
done
curl -fsSL --retry 3 "$AGY_URL" -o "$L4ES_WORK/agy.tar.gz"
echo "$AGY_SHA512  $L4ES_WORK/agy.tar.gz" | sha512sum -c --quiet -
tar -xzf "$L4ES_WORK/agy.tar.gz" -C "$L4ES_WORK" antigravity
$sudo install -m 755 "$L4ES_WORK/antigravity" "$root/usr/local/bin/agy"
rm "$L4ES_WORK/agy.tar.gz" "$L4ES_WORK/antigravity"
$sudo chroot "$root" env HOME=/nonexistent AGY_CLI_DISABLE_AUTO_UPDATE=true agy --version > /dev/null || { echo "mk-image.sh: agy does not start in the image" >&2; exit 1; }
$sudo install -m 755 "$here/monoid-station-start" "$root/usr/local/bin/monoid-station-start"
$sudo install -m 755 "$here/monoid-station-cleanup" "$root/usr/local/bin/monoid-station-cleanup"
$sudo install -m 644 "$here/monoid-station.service" "$root/etc/systemd/system/monoid-station.service"
# (not enabled by itself: monoid-station.service wants it)
$sudo install -m 644 "$here/monoid-station-cleanup.service" "$root/etc/systemd/system/monoid-station-cleanup.service"
$sudo install -d -m 755 "$root/var/lib/stillfail"
$sudo chroot "$root" systemctl enable monoid-station.service
l4es_pack "$root" monoid-station "$out"
