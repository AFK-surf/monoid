#!/bin/bash
# Unit test for pion/app/scripts/fetch-skydive.sh: SHA-256 mismatch MUST fail closed,
# and unpacked MONOID_SKYDIVE_DIR + missing asset rejection behave cleanly.
set -euo pipefail

D="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FETCH="$D/fetch-skydive.sh"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/skydive-fetch-test.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

# 1. Tampered archive must be rejected with non-zero status and leave dest empty.
mkdir -p "$TMP/bad-src" "$TMP/bad-dest" "$TMP/payload" "$TMP/payload-notices"
printf 'not-real-host' > "$TMP/payload/SkydiveHost"
printf 'not-real-host' > "$TMP/payload-notices/SkydiveHost"
printf 'third-party-notices' > "$TMP/payload-notices/THIRD_PARTY_NOTICES"
chmod 0755 "$TMP/payload-notices/THIRD_PARTY_NOTICES"
tar -czf "$TMP/bad-src/skydive-v0.2.4-darwin-arm64.tar.gz" -C "$TMP/payload-notices" SkydiveHost THIRD_PARTY_NOTICES

if MONOID_SKYDIVE_DIR="$TMP/bad-src" SKYDIVE_SKIP_DOWNLOAD=1 bash "$FETCH" darwin-arm64 "$TMP/bad-dest" >"$TMP/err1" 2>&1; then
  echo "FAIL: expected SHA-256 mismatch to exit non-zero for darwin-arm64" >&2
  exit 1
fi
grep -q "SHA-256 mismatch" "$TMP/err1"
[ ! -e "$TMP/bad-dest/SkydiveHost" ]
[ ! -e "$TMP/bad-dest/THIRD_PARTY_NOTICES" ]

# 2. Tampered Windows zip must also fail closed.
mkdir -p "$TMP/win-src" "$TMP/win-dest"
python3 -c '
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], "w") as zf:
    zf.writestr("SkydiveHost.exe", b"tampered")
    zf.writestr("THIRD_PARTY_NOTICES", b"notices")
' "$TMP/win-src/skydive-v0.2.4-windows-x64.zip"
if MONOID_SKYDIVE_DIR="$TMP/win-src" SKYDIVE_SKIP_DOWNLOAD=1 bash "$FETCH" windows-x64 "$TMP/win-dest" >"$TMP/err2" 2>&1; then
  echo "FAIL: expected SHA-256 mismatch to exit non-zero for windows-x64" >&2
  exit 1
fi
grep -q "SHA-256 mismatch" "$TMP/err2"
[ ! -e "$TMP/win-dest/SkydiveHost.exe" ]
[ ! -e "$TMP/win-dest/THIRD_PARTY_NOTICES" ]

# 3. Unpacked MONOID_SKYDIVE_DIR copies SkydiveHost (0755) alone and with optional THIRD_PARTY_NOTICES (0644).
mkdir -p "$TMP/unpacked-dest" "$TMP/unpacked-notices-dest"
MONOID_SKYDIVE_DIR="$TMP/payload" SKYDIVE_SKIP_DOWNLOAD=1 bash "$FETCH" darwin-arm64 "$TMP/unpacked-dest" >"$TMP/ok1" 2>&1
[ -x "$TMP/unpacked-dest/SkydiveHost" ]
[ ! -e "$TMP/unpacked-dest/THIRD_PARTY_NOTICES" ]
MONOID_SKYDIVE_DIR="$TMP/payload-notices" SKYDIVE_SKIP_DOWNLOAD=1 bash "$FETCH" darwin-arm64 "$TMP/unpacked-notices-dest" >"$TMP/ok2" 2>&1
[ -x "$TMP/unpacked-notices-dest/SkydiveHost" ]
[ -f "$TMP/unpacked-notices-dest/THIRD_PARTY_NOTICES" ]
[ ! -x "$TMP/unpacked-notices-dest/THIRD_PARTY_NOTICES" ]

# 4. Unsupported target must fail.
if bash "$FETCH" freebsd-x64 "$TMP/bad-dest" >"$TMP/err3" 2>&1; then
  echo "FAIL: expected unsupported target to exit non-zero" >&2
  exit 1
fi

# 5. Archive validator must reject path traversal, absolute paths, drive prefixes, backslashes, null bytes,
# symlinks, hardlinks, FIFOs, duplicates, missing/empty host binary for both .tar.gz and .zip,
# and extract SkydiveHost (0755) + optional THIRD_PARTY_NOTICES (0644).
EXTRACT="$D/fetch-skydive-extract.py"
python3 - "$EXTRACT" "$TMP" <<'PY'
import importlib.util, io, os, stat, subprocess, sys, tarfile, zipfile

extract_py, tmp = sys.argv[1], sys.argv[2]

spec = importlib.util.spec_from_file_location("fetch_skydive_extract", extract_py)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

for bad_name in ("", "a\x00b", "a\\b", "/abs", "C:/evil", "C:evil", "../x", "a/../b"):
    try:
        mod.validate_member_name(bad_name)
    except ValueError:
        pass
    else:
        raise AssertionError(f"validate_member_name should reject {bad_name!r}")

def run_extract(archive, host_bin, dest, notice=None):
    cmd = [sys.executable, extract_py, archive, host_bin, dest]
    if notice is not None:
        cmd.append(notice)
    return subprocess.run(cmd, capture_output=True, text=True)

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
    ("THIRD_PARTY_NOTICES", "reg", b"notices"),
]
bad_tars = [
    ("traversal", base_tar + [("../escape", "reg", b"x")]),
    ("abs", base_tar + [("/etc/evil", "reg", b"x")]),
    ("drive", base_tar + [("C:/evil", "reg", b"x")]),
    ("backslash", base_tar + [("a\\b", "reg", b"x")]),
    ("symlink", base_tar + [("link", "sym", "/etc/passwd")]),
    ("hardlink", base_tar + [("hlink", "lnk", "SkydiveHost")]),
    ("fifo", base_tar + [("pipe", "fifo", b"")]),
    ("dup-host", base_tar + [("sub/SkydiveHost", "reg", b"host2")]),
    ("dup-notices", base_tar + [("sub/THIRD_PARTY_NOTICES", "reg", b"notices2")]),
    ("missing", [("THIRD_PARTY_NOTICES", "reg", b"notices")]),
    ("empty-host", [("SkydiveHost", "reg", b"")]),
]
for label, entries in bad_tars:
    arc = os.path.join(tmp, f"bad-{label}.tar.gz")
    dst = os.path.join(tmp, f"dst-tar-{label}")
    make_tar(arc, entries)
    res = run_extract(arc, "SkydiveHost", dst, "THIRD_PARTY_NOTICES")
    assert res.returncode != 0, f"tar {label} should have failed"
    assert not os.path.exists(os.path.join(dst, "escape")), f"tar {label} escaped"
    assert not os.path.exists(os.path.join(dst, "SkydiveHost")), f"tar {label} wrote host"

good_tar = os.path.join(tmp, "good.tar.gz")
good_tar_dst = os.path.join(tmp, "dst-tar-good")
make_tar(good_tar, [
    ("sub/SkydiveHost", "reg", b"host-ok"),
    ("sub/THIRD_PARTY_NOTICES", "reg", b"notices-ok"),
    ("sub/extra.txt", "reg", b"ignore-me"),
])
res = run_extract(good_tar, "SkydiveHost", good_tar_dst, "THIRD_PARTY_NOTICES")
assert res.returncode == 0, f"good tar failed: {res.stderr}"
assert sorted(os.listdir(good_tar_dst)) == ["SkydiveHost", "THIRD_PARTY_NOTICES"]
assert stat.S_IMODE(os.stat(os.path.join(good_tar_dst, "SkydiveHost")).st_mode) == 0o755
assert stat.S_IMODE(os.stat(os.path.join(good_tar_dst, "THIRD_PARTY_NOTICES")).st_mode) == 0o644

solo_tar = os.path.join(tmp, "solo.tar.gz")
solo_tar_dst = os.path.join(tmp, "dst-tar-solo")
make_tar(solo_tar, [
    ("sub/SkydiveHost", "reg", b"host-only"),
    ("sub/extra.txt", "reg", b"ignore-me"),
])
res = run_extract(solo_tar, "SkydiveHost", solo_tar_dst, "THIRD_PARTY_NOTICES")
assert res.returncode == 0, f"solo tar failed: {res.stderr}"
assert os.listdir(solo_tar_dst) == ["SkydiveHost"]
assert stat.S_IMODE(os.stat(os.path.join(solo_tar_dst, "SkydiveHost")).st_mode) == 0o755

base_zip = [
    ("SkydiveHost.exe", False, b"host"),
    ("THIRD_PARTY_NOTICES", False, b"notices"),
]
bad_zips = [
    ("traversal", base_zip + [("../escape.dll", False, b"x")]),
    ("abs", base_zip + [("/abs/file", False, b"x")]),
    ("drive", base_zip + [("C:/evil.dll", False, b"x")]),
    ("backslash", base_zip + [("a\\b.dll", False, b"x")]),
    ("symlink", base_zip + [("link", True, b"/etc/passwd")]),
    ("dup-host", base_zip + [("bin/SkydiveHost.exe", False, b"host2")]),
    ("dup-notices", base_zip + [("bin/THIRD_PARTY_NOTICES", False, b"notices2")]),
    ("missing", [("THIRD_PARTY_NOTICES", False, b"notices")]),
    ("empty-host", [("SkydiveHost.exe", False, b"")]),
]
for label, entries in bad_zips:
    arc = os.path.join(tmp, f"bad-{label}.zip")
    dst = os.path.join(tmp, f"dst-zip-{label}")
    make_zip(arc, entries)
    res = run_extract(arc, "SkydiveHost.exe", dst, "THIRD_PARTY_NOTICES")
    assert res.returncode != 0, f"zip {label} should have failed"
    assert not os.path.exists(os.path.join(dst, "SkydiveHost.exe")), f"zip {label} wrote host"

good_zip = os.path.join(tmp, "good.zip")
good_zip_dst = os.path.join(tmp, "dst-zip-good")
make_zip(good_zip, [
    ("bin/SkydiveHost.exe", False, b"win-host"),
    ("bin/THIRD_PARTY_NOTICES", False, b"win-notices"),
    ("bin/README.txt", False, b"ignore-me"),
])
res = run_extract(good_zip, "SkydiveHost.exe", good_zip_dst, "THIRD_PARTY_NOTICES")
assert res.returncode == 0, f"good zip failed: {res.stderr}"
assert sorted(os.listdir(good_zip_dst)) == ["SkydiveHost.exe", "THIRD_PARTY_NOTICES"]
assert stat.S_IMODE(os.stat(os.path.join(good_zip_dst, "SkydiveHost.exe")).st_mode) == 0o755
assert stat.S_IMODE(os.stat(os.path.join(good_zip_dst, "THIRD_PARTY_NOTICES")).st_mode) == 0o644

solo_zip = os.path.join(tmp, "solo.zip")
solo_zip_dst = os.path.join(tmp, "dst-zip-solo")
make_zip(solo_zip, [("bin/SkydiveHost.exe", False, b"win-only")])
res = run_extract(solo_zip, "SkydiveHost.exe", solo_zip_dst, "THIRD_PARTY_NOTICES")
assert res.returncode == 0, f"solo zip failed: {res.stderr}"
assert os.listdir(solo_zip_dst) == ["SkydiveHost.exe"]
assert stat.S_IMODE(os.stat(os.path.join(solo_zip_dst, "SkydiveHost.exe")).st_mode) == 0o755

bad_arg_dst = os.path.join(tmp, "dst-bad-args")
assert run_extract(solo_tar, "../SkydiveHost", bad_arg_dst).returncode == 2
assert run_extract(solo_tar, "SkydiveHost", bad_arg_dst, "SkydiveHost").returncode == 2
PY

# 6. Anonymous download from SKYDIVE_RELEASE_BASE_URL: rejects plain HTTP by default,
# fetches anonymously when SKYDIVE_ALLOW_HTTP_LOCAL=1, still enforces SHA-256,
# retries transient HTTP 503 before verifying SHA-256, and fails on 404 without retrying.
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

lock = threading.Lock()
counts = {}
tampered_archive = os.path.join(serve_dir, "skydive-v0.2.4-darwin-arm64.tar.gz")
with open(tampered_archive, "rb") as f:
    tampered_bytes = f.read()

class RetryHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        pass

    def do_GET(self):
        with lock:
            counts[self.path] = counts.get(self.path, 0) + 1
            n = counts[self.path]
        if self.path == "/skydive-v0.2.4-darwin-arm64.tar.gz":
            if n <= 2:
                self.send_response(503)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            self.send_response(200)
            self.send_header("Content-Length", str(len(tampered_bytes)))
            self.end_headers()
            self.wfile.write(tampered_bytes)
            return
        self.send_response(404)
        self.send_header("Content-Length", "0")
        self.end_headers()

retry_srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), RetryHandler)
retry_port = retry_srv.server_address[1]
retry_th = threading.Thread(target=retry_srv.serve_forever, daemon=True)
retry_th.start()
try:
    env = dict(os.environ)
    env["SKYDIVE_RELEASE_BASE_URL"] = f"http://127.0.0.1:{retry_port}"
    env["SKYDIVE_ALLOW_HTTP_LOCAL"] = "1"
    for k in ("SKYDIVE_RELEASE_TOKEN", "SKYDIVE_TOKEN", "PION_TOKEN", "GH_TOKEN"):
        env.pop(k, None)
    dst = os.path.join(tmp, "http-retry-dest")

    # a) 503 twice then 200 (tampered archive): retries to 3rd attempt and fails SHA-256 check.
    r3 = subprocess.run(["bash", fetch_sh, "darwin-arm64", dst], env=env, capture_output=True, text=True)
    assert r3.returncode != 0, "tampered download after 503 retries must fail closed"
    assert "SHA-256 mismatch" in r3.stderr, f"unexpected stderr: {r3.stderr}"
    assert counts.get("/skydive-v0.2.4-darwin-arm64.tar.gz") == 3, (
        f"expected exactly 3 requests for 503->503->200, got {counts}"
    )

    # b) 404 missing asset: fails immediately without retrying.
    r4 = subprocess.run(["bash", fetch_sh, "linux-x64", dst], env=env, capture_output=True, text=True)
    assert r4.returncode != 0, "missing 404 asset must fail closed"
    assert counts.get("/skydive-v0.2.4-linux-x64.tar.gz") == 1, (
        f"expected exactly 1 request for 404, got {counts}"
    )
finally:
    retry_srv.shutdown()
    retry_srv.server_close()
PY

echo "PASS: fetch-skydive-test.sh"
