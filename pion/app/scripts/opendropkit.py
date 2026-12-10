#!/usr/bin/env python3
"""The OpenDropKit release the Mac app carries for AirDrop (pion/app/macos/opendropkit-release.json's pin), fetched,
held to its pin's SHA-256 and unpacked, for mac-app.sh to put in Contents/Resources (`opendropkit`,
`OpenDropKit-LICENSE`) and sign with the app.

AFK-surf/OpenDropKit is private: with OPENDROPKIT_RELEASE_TOKEN the release's asset is found through GitHub's API
(GET /repos/<repo>/releases/tags/<tag>, then /releases/assets/<id> as application/octet-stream, its redirect followed
without the token), else the public download URL is tried
(https://github.com/<repo>/releases/download/<tag>/<archive>). What comes is used only when its SHA-256 is the pin's;
an archive's member that would land outside its folder (absolute, `..`, a link) refuses it whole.

  python3 pion/app/scripts/opendropkit.py fetch <cache-dir> [--arch darwin/arm64]
      prints the folder holding `opendropkit` and `OpenDropKit-LICENSE` (kept in <cache-dir> by the pin's tag and
      SHA-256, fetched again only where it is not there); exit 1, saying why, where it cannot be had
"""
import hashlib
import json
import os
import shutil
import sys
import tarfile
import tempfile
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
PIN = os.path.join(HERE, "..", "macos", "opendropkit-release.json")
FILES = ("opendropkit", "OpenDropKit-LICENSE")


def pin_of(path=PIN):
    with open(path, encoding="utf-8") as f:
        pin = json.load(f)
    for k in ("repo", "tag", "archives"):
        if k not in pin:
            raise ValueError(f"{path}: no {k}")
    for arch, a in pin["archives"].items():
        sha = a.get("sha256", "")
        if len(sha) != 64 or any(c not in "0123456789abcdef" for c in sha):
            raise ValueError(f"{path}: {arch}'s sha256 is not one")
        if not a.get("archive", "").endswith(".tar.gz") or "/" in a["archive"]:
            raise ValueError(f"{path}: {arch}'s archive is not a .tar.gz name")
    return pin


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def get(url, headers=None, follow=True):
    req = urllib.request.Request(url, headers=headers or {})
    opener = urllib.request.build_opener() if follow else urllib.request.build_opener(NoRedirect)
    try:
        return opener.open(req, timeout=60)
    except urllib.error.HTTPError as e:
        if not follow and e.code in (301, 302, 303, 307, 308):
            return e
        raise


def download(pin, archive, to, token):
    """The release's `archive` written to `to`: through the API with `token`, else from the public URL."""
    repo, tag = pin["repo"], pin["tag"]
    if token:
        auth = {"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json", "User-Agent": "monoid-mac-app"}
        with get(f"https://api.github.com/repos/{repo}/releases/tags/{tag}", auth) as r:
            release = json.load(r)
        asset = next((a for a in release.get("assets", []) if a.get("name") == archive), None)
        if not asset:
            raise RuntimeError(f"{repo} {tag} has no asset {archive}")
        r = get(f"https://api.github.com/repos/{repo}/releases/assets/{asset['id']}",
                {**auth, "Accept": "application/octet-stream"}, follow=False)
        location = r.headers.get("Location")
        # (the asset's storage, signed in its address: the token never goes there)
        src = get(location, {"User-Agent": "monoid-mac-app"}) if location else r
    else:
        src = get(f"https://github.com/{repo}/releases/download/{tag}/{archive}", {"User-Agent": "monoid-mac-app"})
    with src, open(to, "wb") as out:
        shutil.copyfileobj(src, out)


def sha256_of(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def unpack(tgz, into, stem):
    """`tgz`'s `<stem>/opendropkit` and `<stem>/OpenDropKit-LICENSE` put in `into`, nothing else of it; refused whole
    where a member would land outside the archive's folder or is anything but a file or a folder."""
    with tarfile.open(tgz, "r:gz") as t:
        members = t.getmembers()
        for m in members:
            name = m.name
            parts = name.split("/")
            if name.startswith("/") or ".." in parts or not (m.isfile() or m.isdir()):
                raise RuntimeError(f"{os.path.basename(tgz)}: refused member {name!r}")
        by = {m.name.rstrip("/"): m for m in members}
        os.makedirs(into, exist_ok=True)
        for f in FILES:
            m = by.get(f"{stem}/{f}") or by.get(f"./{stem}/{f}")
            if m is None or not m.isfile():
                raise RuntimeError(f"{os.path.basename(tgz)}: no {stem}/{f}")
            with t.extractfile(m) as src, open(os.path.join(into, f), "wb") as out:
                shutil.copyfileobj(src, out)
    os.chmod(os.path.join(into, "opendropkit"), 0o755)
    os.chmod(os.path.join(into, "OpenDropKit-LICENSE"), 0o644)


def fetch(cache, arch="darwin/arm64", pin_path=PIN, token=None, downloader=download):
    pin = pin_of(pin_path)
    a = pin["archives"].get(arch)
    if not a:
        raise RuntimeError(f"the pin has no {arch}")
    stem = a["archive"][: -len(".tar.gz")]
    into = os.path.join(cache, f"{stem}-{a['sha256'][:12]}")
    if all(os.path.isfile(os.path.join(into, f)) for f in FILES):
        return into
    os.makedirs(cache, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=cache) as tmp:
        tgz = os.path.join(tmp, a["archive"])
        downloader(pin, a["archive"], tgz, token)
        got = sha256_of(tgz)
        if got != a["sha256"]:
            raise RuntimeError(f"{a['archive']}: sha256 {got}, the pin says {a['sha256']}")
        part = os.path.join(tmp, "unpacked")
        unpack(tgz, part, stem)
        shutil.rmtree(into, ignore_errors=True)
        os.replace(part, into)
    return into


def main(argv):
    if len(argv) < 2 or argv[0] != "fetch":
        print(__doc__.strip(), file=sys.stderr)
        return 2
    arch = "darwin/arm64"
    if "--arch" in argv:
        arch = argv[argv.index("--arch") + 1]
    try:
        print(fetch(argv[1], arch, token=os.environ.get("OPENDROPKIT_RELEASE_TOKEN") or None))
    except Exception as e:  # noqa: BLE001 (said whole, for the build's log)
        print(f"opendropkit.py: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
