#!/bin/bash
# Unit test for pion/app/scripts/fetch-skydive.sh: SHA-256 mismatch MUST fail closed,
# and unpacked MONOID_SKYDIVE_DIR + missing asset rejection behave cleanly.
set -euo pipefail

D="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FETCH="$D/fetch-skydive.sh"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/skydive-fetch-test.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

# 1. Tampered archive must be rejected with non-zero status and leave dest empty.
mkdir -p "$TMP/bad-src" "$TMP/bad-dest" "$TMP/payload"
printf 'not-real-host' > "$TMP/payload/SkydiveHost"
printf 'not-real-rtc' > "$TMP/payload/libskydive_rtc.dylib"
tar -czf "$TMP/bad-src/skydive-v0.1.0-darwin-arm64.tar.gz" -C "$TMP/payload" SkydiveHost libskydive_rtc.dylib

if MONOID_SKYDIVE_DIR="$TMP/bad-src" SKYDIVE_SKIP_DOWNLOAD=1 bash "$FETCH" darwin-arm64 "$TMP/bad-dest" >"$TMP/err1" 2>&1; then
  echo "FAIL: expected SHA-256 mismatch to exit non-zero for darwin-arm64" >&2
  exit 1
fi
grep -q "SHA-256 mismatch" "$TMP/err1"
[ ! -e "$TMP/bad-dest/SkydiveHost" ]
[ ! -e "$TMP/bad-dest/libskydive_rtc.dylib" ]

# 2. Tampered Windows zip must also fail closed.
mkdir -p "$TMP/win-src" "$TMP/win-dest"
python3 -c '
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], "w") as zf:
    zf.writestr("SkydiveHost.exe", b"tampered")
    zf.writestr("skydive_rtc.dll", b"tampered")
' "$TMP/win-src/skydive-v0.1.0-windows-x64.zip"
if MONOID_SKYDIVE_DIR="$TMP/win-src" SKYDIVE_SKIP_DOWNLOAD=1 bash "$FETCH" windows-x64 "$TMP/win-dest" >"$TMP/err2" 2>&1; then
  echo "FAIL: expected SHA-256 mismatch to exit non-zero for windows-x64" >&2
  exit 1
fi
grep -q "SHA-256 mismatch" "$TMP/err2"
[ ! -e "$TMP/win-dest/SkydiveHost.exe" ]

# 3. Unpacked MONOID_SKYDIVE_DIR copies both helper files cleanly with executable bits.
mkdir -p "$TMP/unpacked-dest"
MONOID_SKYDIVE_DIR="$TMP/payload" SKYDIVE_SKIP_DOWNLOAD=1 bash "$FETCH" darwin-arm64 "$TMP/unpacked-dest" >"$TMP/ok" 2>&1
[ -x "$TMP/unpacked-dest/SkydiveHost" ]
[ -x "$TMP/unpacked-dest/libskydive_rtc.dylib" ]

# 4. Unsupported target must fail.
if bash "$FETCH" freebsd-x64 "$TMP/bad-dest" >"$TMP/err3" 2>&1; then
  echo "FAIL: expected unsupported target to exit non-zero" >&2
  exit 1
fi

# 5. Archive validator must reject path traversal, absolute paths, backslashes, null bytes,
# symlinks, hardlinks, and FIFOs for both .tar.gz and .zip, and extract only target binaries.
EXTRACT="$D/fetch-skydive-extract.py"
python3 - "$EXTRACT" "$TMP" <<'PY'
import io, os, stat, subprocess, sys, tarfile, zipfile

extract_py, tmp = sys.argv[1], sys.argv[2]

def run_extract(archive, host_bin, rtc_lib, dest):
    return subprocess.run(
        [sys.executable, extract_py, archive, host_bin, rtc_lib, dest],
        capture_output=True,
        text=True,
    )

def make_tar(path, entries):
    with tarfile.open(path, "w:gz") as tf:
        for name, kind, payload in entries:
            ti = tarfile.TarInfo(name=name)
            if kind == "reg":
                ti.size = len(payload)
                ti.mode = 0o755
                tf.addfile(ti, io.BytesIO(payload))
            elif kind == "sym":
                ti.type = tarfile.SYMTYPE
                ti.linkname = payload
                tf.addfile(ti)
            elif kind == "lnk":
                ti.type = tarfile.LNKTYPE
                ti.linkname = payload
                tf.addfile(ti)
            elif kind == "fifo":
                ti.type = tarfile.FIFOTYPE
                tf.addfile(ti)

def make_zip(path, entries):
    with zipfile.ZipFile(path, "w") as zf:
        for name, is_sym, payload in entries:
            zi = zipfile.ZipInfo(name)
            if is_sym:
                zi.external_attr = (stat.S_IFLNK | 0o777) << 16
            else:
                zi.external_attr = (stat.S_IFREG | 0o755) << 16
            zf.writestr(zi, payload)

base_tar = [
    ("SkydiveHost", "reg", b"host"),
    ("libskydive_rtc.dylib", "reg", b"rtc"),
]
bad_tars = [
    ("traversal", base_tar + [("../escape", "reg", b"x")]),
    ("abs", base_tar + [("/etc/evil", "reg", b"x")]),
    ("backslash", base_tar + [("a\\b", "reg", b"x")]),
    ("symlink", base_tar + [("link", "sym", "/etc/passwd")]),
    ("hardlink", base_tar + [("hlink", "lnk", "SkydiveHost")]),
    ("fifo", base_tar + [("pipe", "fifo", b"")]),
    ("missing", [("SkydiveHost", "reg", b"host")]),
]
for label, entries in bad_tars:
    arc = os.path.join(tmp, f"bad-{label}.tar.gz")
    dst = os.path.join(tmp, f"dst-tar-{label}")
    make_tar(arc, entries)
    res = run_extract(arc, "SkydiveHost", "libskydive_rtc.dylib", dst)
    assert res.returncode != 0, f"tar {label} should have failed"
    assert not os.path.exists(os.path.join(dst, "escape")), f"tar {label} escaped"

good_tar = os.path.join(tmp, "good.tar.gz")
good_tar_dst = os.path.join(tmp, "dst-tar-good")
make_tar(good_tar, [
    ("sub/SkydiveHost", "reg", b"host-ok"),
    ("sub/libskydive_rtc.dylib", "reg", b"rtc-ok"),
    ("sub/extra.txt", "reg", b"ignore-me"),
])
res = run_extract(good_tar, "SkydiveHost", "libskydive_rtc.dylib", good_tar_dst)
assert res.returncode == 0, f"good tar failed: {res.stderr}"
assert sorted(os.listdir(good_tar_dst)) == ["SkydiveHost", "libskydive_rtc.dylib"]

base_zip = [
    ("SkydiveHost.exe", False, b"host"),
    ("skydive_rtc.dll", False, b"rtc"),
]
bad_zips = [
    ("traversal", base_zip + [("../escape.dll", False, b"x")]),
    ("abs", base_zip + [("/abs/file", False, b"x")]),
    ("backslash", base_zip + [("a\\b.dll", False, b"x")]),
    ("symlink", base_zip + [("link", True, b"/etc/passwd")]),
    ("missing", [("SkydiveHost.exe", False, b"host")]),
]
for label, entries in bad_zips:
    arc = os.path.join(tmp, f"bad-{label}.zip")
    dst = os.path.join(tmp, f"dst-zip-{label}")
    make_zip(arc, entries)
    res = run_extract(arc, "SkydiveHost.exe", "skydive_rtc.dll", dst)
    assert res.returncode != 0, f"zip {label} should have failed"

good_zip = os.path.join(tmp, "good.zip")
good_zip_dst = os.path.join(tmp, "dst-zip-good")
make_zip(good_zip, [
    ("bin/SkydiveHost.exe", False, b"win-host"),
    ("bin/skydive_rtc.dll", False, b"win-rtc"),
    ("bin/README.txt", False, b"ignore-me"),
])
res = run_extract(good_zip, "SkydiveHost.exe", "skydive_rtc.dll", good_zip_dst)
assert res.returncode == 0, f"good zip failed: {res.stderr}"
assert sorted(os.listdir(good_zip_dst)) == ["SkydiveHost.exe", "skydive_rtc.dll"]
PY

# 6. Anonymous download from SKYDIVE_RELEASE_BASE_URL: rejects plain HTTP by default,
# fetches anonymously when SKYDIVE_ALLOW_HTTP_LOCAL=1, still enforces SHA-256, and fails on 404.
if SKYDIVE_RELEASE_BASE_URL="http://127.0.0.1:9/skydive" bash "$FETCH" darwin-arm64 "$TMP/bad-dest" >"$TMP/err4" 2>&1; then
  echo "FAIL: expected non-HTTPS SKYDIVE_RELEASE_BASE_URL to be refused" >&2
  exit 1
fi
grep -q "refusing non-HTTPS" "$TMP/err4"

python3 - "$FETCH" "$TMP" <<'PY'
import functools, http.server, os, subprocess, sys, threading

fetch_sh, tmp = sys.argv[1], sys.argv[2]
serve_dir = os.path.join(tmp, "bad-src")
handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=serve_dir)
class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, format, *args):
        pass
srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Quiet, directory=serve_dir))
port = srv.server_address[1]
th = threading.Thread(target=srv.serve_forever, daemon=True)
th.start()
try:
    env = dict(os.environ)
    env["SKYDIVE_RELEASE_BASE_URL"] = f"http://127.0.0.1:{port}"
    env["SKYDIVE_ALLOW_HTTP_LOCAL"] = "1"
    for k in ("SKYDIVE_RELEASE_TOKEN", "SKYDIVE_TOKEN", "PION_TOKEN", "GH_TOKEN"):
        env.pop(k, None)
    dst = os.path.join(tmp, "http-dest")
    r1 = subprocess.run(["bash", fetch_sh, "darwin-arm64", dst], env=env, capture_output=True, text=True)
    assert r1.returncode != 0, "tampered HTTP download must fail closed"
    assert "SHA-256 mismatch" in r1.stderr, f"unexpected stderr: {r1.stderr}"
    r2 = subprocess.run(["bash", fetch_sh, "linux-x64", dst], env=env, capture_output=True, text=True)
    assert r2.returncode != 0, "missing 404 asset must fail closed"
finally:
    srv.shutdown()
    srv.server_close()
PY

echo "PASS: fetch-skydive-test.sh"
