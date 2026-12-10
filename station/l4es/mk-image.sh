#!/usr/bin/env bash
# Builds the Monoid station's L4ES system image (README.md): L4ES's standard x86_64 image, pinned by its published
# sha256 (it carries systemd, OpenSSH, sudo, curl, fuse3 and the pinned juicefs that persistent volumes need, L4ES
# DESIGN §27.3 and §35), with this directory's overlay added, as lz4hc EROFS of 4 KiB blocks followed by a SHA-256
# dm-verity tree without a superblock (L4ES §7.3: hash and data blocks of 4096 bytes, the tree from `data_blocks`, the
# salt the raw image's sha256), compressed by zstd with its content size.
#
#   station/l4es/mk-image.sh <out dir>
#
# Writes <out dir>/monoid-station-<sha256>.erofs.zst (sha256: of that file) and <out dir>/monoid-station.json, the
# manifest the cloud reads (`{file, sha256, verity: {root_hash, salt, data_blocks}}`, cloud/src/l4es.ts). Needs Linux
# (root, or sudo), curl, zstd, erofs-utils 1.8 or later (mkfs.erofs, fsck.erofs with --xattrs: Debian 13's, not Ubuntu
# 24.04's 1.7) and cryptsetup's veritysetup; CI runs it in a Debian 13 container.
set -euo pipefail

# L4ES's standard x86_64 image l4es-debian-aaa7192-r7 (AFK-surf/l4h-sandbox publish-image.yml): the sha256 of the
# published file, and the data blocks before its verity tree.
BASE_SHA256=5fd3e38decf22e237c9f3f0545da74b4f3c3829b04e7a996d1fc9926a4d51154
BASE_DATA_BLOCKS=289038
BASE_URL=https://images.l4es.dev/$BASE_SHA256

here=$(cd "$(dirname "$0")" && pwd)
sudo=sudo
[ "$(id -u)" -ne 0 ] || sudo=
# (Debian keeps veritysetup in /usr/sbin, off a user's PATH)
PATH=$PATH:/usr/sbin:/sbin
out=$(realpath -m "${1:?usage: mk-image.sh <out dir>}")
mkdir -p "$out"
work=$(mktemp -d)
trap '$sudo rm -rf "$work"' EXIT

curl -fsSL --retry 3 "$BASE_URL" -o "$work/base"
echo "$BASE_SHA256  $work/base" | sha256sum -c --quiet -
if [ "$(head -c4 "$work/base" | od -An -tx1 | tr -d ' \n')" = "28b52ffd" ]; then
  zstd -dq --rm "$work/base" -o "$work/base.img"
else
  mv "$work/base" "$work/base.img"
fi
# (the EROFS alone: the verity tree after its data blocks is the base's own)
truncate -s $((BASE_DATA_BLOCKS * 4096)) "$work/base.img"
$sudo fsck.erofs --extract="$work/root" --preserve --xattrs "$work/base.img"
rm -f "$work/base.img"
for f in fusermount3 juicefs curl; do
  $sudo chroot "$work/root" sh -c "command -v $f" > /dev/null || { echo "mk-image.sh: the base image has no $f" >&2; exit 1; }
done
$sudo install -m 755 "$here/monoid-station-start" "$work/root/usr/local/bin/monoid-station-start"
$sudo install -m 644 "$here/monoid-station.service" "$work/root/etc/systemd/system/monoid-station.service"
$sudo install -d -m 755 "$work/root/var/lib/stillfail"
$sudo chroot "$work/root" systemctl enable monoid-station.service

# (-T0: every timestamp the epoch, so one tree makes one image)
$sudo mkfs.erofs --quiet -zlz4hc -b4096 -T0 -Lsbxsystem "$work/image" "$work/root"
$sudo chown "$(id -u):$(id -g)" "$work/image"
size=$(stat -c %s "$work/image")
[ $((size % 4096)) -eq 0 ] || { echo "mk-image.sh: the EROFS image is not whole 4 KiB blocks ($size bytes)" >&2; exit 1; }
data_blocks=$((size / 4096))
salt=$(sha256sum "$work/image" | cut -d' ' -f1)
root_hash=$(veritysetup format --no-superblock --hash=sha256 --data-block-size=4096 --hash-block-size=4096 \
  --data-blocks="$data_blocks" --hash-offset="$size" --salt="$salt" "$work/image" "$work/image" \
  | sed -n 's/^Root hash:[[:space:]]*//p')
[ "${#root_hash}" -eq 64 ] || { echo "mk-image.sh: veritysetup gave no root hash" >&2; exit 1; }
veritysetup verify --no-superblock --hash=sha256 --data-block-size=4096 --hash-block-size=4096 \
  --data-blocks="$data_blocks" --hash-offset="$size" --salt="$salt" "$work/image" "$work/image" "$root_hash"

zstd -q -T0 -10 --content-size "$work/image" -o "$work/image.zst"
sha=$(sha256sum "$work/image.zst" | cut -d' ' -f1)
file=monoid-station-$sha.erofs.zst
mv "$work/image.zst" "$out/$file"
printf '{"file":"l4es/%s","sha256":"%s","verity":{"root_hash":"%s","salt":"%s","data_blocks":%d}}\n' \
  "$file" "$sha" "$root_hash" "$salt" "$data_blocks" > "$out/monoid-station.json"
cat "$out/monoid-station.json"
