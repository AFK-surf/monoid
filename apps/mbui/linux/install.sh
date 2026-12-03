#!/bin/sh
# still.fail preview on Linux, installed for the person who runs this (nothing of the system's touched, no root):
# installs into an immutable versioned release slot `$XDG_DATA_HOME/fail.still.mbui/releases/<build>/` paired with
# the Pion stub launcher `$XDG_DATA_HOME/fail.still.mbui/stillfail-updater` (never deleting or overwriting the
# currently-running slot in place; previous slots are kept until Boot Commit confirms the new build healthy and
# automatically rolled back if startup fails).
#
# Run from the unpacked archive:
#   ./still.fail-mbui/install.sh
# It needs GTK 4.12 or later: Ubuntu 24.04, Debian 13, Fedora 40 and newer. Pages in messages and sites show where
# WebKitGTK 6.0 is installed (Ubuntu's and Debian's libwebkitgtk-6.0-4, Fedora's webkitgtk6.0); without it the app
# says it cannot show them. PDFs show where poppler's GLib library is installed (most desktops have it). Videos play
# where GStreamer is, its base and good plugins with a decoder of H.264, which most phones' videos are (gst-libav's or
# openh264's); one it cannot play the app says so of.
set -e
from=$(cd "$(dirname "$0")" && pwd)
data=${XDG_DATA_HOME:-$HOME/.local/share}
id=fail.still.mbui
root=$data/$id
app=$root/app
state_dir=$root/updater
releases=$root/releases

ver=$(tr -d ' \t\r\n' < "$from/VERSION")
build=${ver##*.}
case "$build" in
  ''|*[!0-9]*|0) echo "install.sh: invalid VERSION '$ver'" >&2; exit 1 ;;
esac
[ -x "$from/stillfail-updater" ] || { echo "install.sh: missing stillfail-updater in $from" >&2; exit 1; }

mkdir -p "$releases" "$state_dir" "$data/applications" "$data/icons/hicolor/512x512/apps"

# Stage into a brand-new immutable slot directory (never touching any running slot!).
slot_stage="$releases/$build.staging.$$"
slot_final="$releases/$build"
rm -rf "$slot_stage"
mkdir -p "$slot_stage"
# (what is copied is what an update's delta is made from: scripts/release-deltas.ts LINUX_INSTALLED, changed with it)
cp "$from/stillfail" "$from/stillfail-updater" "$from"/lib*.so* "$from/core.hbc" "$from/VERSION" "$slot_stage/"
chmod +x "$slot_stage/stillfail" "$slot_stage/stillfail-updater"

slot_old=""
created_new_slot=0
if [ -d "$slot_final" ]; then
  # Same build already present: swap atomically via side backup so an active slot is never half-written.
  slot_old="$releases/$build.replaced.$$"
  rm -rf "$slot_old"
  mv "$slot_final" "$slot_old"
  if ! mv "$slot_stage" "$slot_final"; then
    mv "$slot_old" "$slot_final" || true
    rm -rf "$slot_stage"
    exit 1
  fi
else
  mv "$slot_stage" "$slot_final"
  created_new_slot=1
fi

# Register and validate the slot BEFORE updating `$root/stillfail-updater` or `$root/app` (computes SHA-256,
# writes `.updater-slot-verified`, enforces monotonic build & `badBuilds` quarantine; preserves previous slot).
if ! "$slot_final/stillfail-updater" stage-slot --root "$root" --state-dir "$state_dir" --build "$build" --exe stillfail; then
  if [ "$created_new_slot" = 1 ]; then
    rm -rf "$slot_final"
  elif [ -n "$slot_old" ] && [ -d "$slot_old" ]; then
    rm -rf "$slot_final"
    mv "$slot_old" "$slot_final" || true
  fi
  exit 1
fi
[ -z "$slot_old" ] || rm -rf "$slot_old"

# Atomically install root `stillfail-updater` binary (POSIX rename preserves any running old inode).
updater_tmp="$root/stillfail-updater.new.$$"
cp "$from/stillfail-updater" "$updater_tmp"
chmod 755 "$updater_tmp"
mv -f "$updater_tmp" "$root/stillfail-updater"

# Seamless migration from legacy flat `$root/app/stillfail`: move legacy dir aside only AFTER the new slot and
# updater are verified, and place a thin compatibility wrapper script at `$root/app/stillfail`.
legacy_moved=""
if [ -d "$app" ] && [ ! -f "$app/.updater-wrapper" ]; then
  legacy_moved="$root/.legacy-app.$$"
  rm -rf "$legacy_moved"
  mv "$app" "$legacy_moved"
fi
mkdir -p "$app"
wrapper_tmp="$app/stillfail.new.$$"
cat > "$wrapper_tmp" <<WRAP
#!/bin/sh
exec "$root/stillfail-updater" launch-slot --root "$root" --state-dir "$state_dir" --exe stillfail --initial-build "$build" -- "\$@"
WRAP
chmod 755 "$wrapper_tmp"
mv -f "$wrapper_tmp" "$app/stillfail"
printf '1\n' > "$app/.updater-wrapper"
[ -z "$legacy_moved" ] || rm -rf "$legacy_moved"

cp "$from/icon.png" "$data/icons/hicolor/512x512/apps/$id.png"
# its machine's builds' feed (x64's linux/mbui, arm64's linux-arm64/mbui: apps/mbui/scripts/beta.sh linux)
feed=linux/mbui
case $(uname -m) in aarch64 | arm64) feed=linux-arm64/mbui ;; esac
desktop_tmp="$data/applications/$id.desktop.new.$$"
cat > "$desktop_tmp" <<ENTRY
[Desktop Entry]
Type=Application
Name=still.fail preview
Comment=still.fail preview
Exec=env MBUI_APP_ID=$id "MBUI_APP_NAME=still.fail preview" MBUI_UPDATE_FEED=$feed MBUI_BETA=1 "$root/stillfail-updater" launch-slot --root "$root" --state-dir "$state_dir" --exe stillfail --initial-build "$build" --
Icon=$id
Terminal=false
Categories=Network;Chat;Development;
StartupWMClass=$id
ENTRY
mv -f "$desktop_tmp" "$data/applications/$id.desktop"
command -v update-desktop-database > /dev/null && update-desktop-database -q "$data/applications" || true
command -v gtk-update-icon-cache > /dev/null && gtk-update-icon-cache -q -t "$data/icons/hicolor" 2> /dev/null || true
echo "still.fail preview $ver installed: $slot_final (in your applications as still.fail preview)"
{ ldconfig -p || /sbin/ldconfig -p; } 2> /dev/null | grep -q "libwebkitgtk-6.0.so.4" ||
  echo "Pages in messages and sites need WebKitGTK 6.0: install libwebkitgtk-6.0-4 (Ubuntu, Debian) or webkitgtk6.0 (Fedora)"
{ ldconfig -p || /sbin/ldconfig -p; } 2> /dev/null | grep -q "libpoppler-glib.so.8" ||
  echo "PDFs need poppler: install libpoppler-glib8t64 (Ubuntu, Debian) or poppler-glib (Fedora)"
# (GStreamer's plugins where the system keeps them: Debian's and Ubuntu's /usr/lib/<arch>/, Fedora's /usr/lib64/)
plugins=$(ls /usr/lib*/gstreamer-1.0 /usr/lib/*/gstreamer-1.0 2> /dev/null || true)
{ echo "$plugins" | grep -q "libgstplayback.so" && echo "$plugins" | grep -qE "libgst(libav|openh264)[.]so"; } ||
  echo "Videos need GStreamer with an H.264 decoder: install gstreamer1.0-plugins-good and gstreamer1.0-libav (Ubuntu, Debian) or gstreamer1-plugins-good and gstreamer1-plugin-openh264 (Fedora)"
