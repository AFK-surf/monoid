#!/usr/bin/env python3
"""opendropkit.py's test, with no network: the pin read and held to its form, an archive used only at the pin's
SHA-256, its two files alone unpacked (executable), a member outside its folder refusing it whole, and what was
fetched kept and used again."""
import hashlib
import io
import json
import os
import sys
import tarfile
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import opendropkit  # noqa: E402

STEM = "opendropkit-v0.1.4-arm64-apple-darwin"


def tgz(members):
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as t:
        for name, data, kind in members:
            info = tarfile.TarInfo(name)
            if kind == "link":
                info.type = tarfile.SYMTYPE
                info.linkname = "/etc/passwd"
                t.addfile(info)
            elif kind == "dir":
                info.type = tarfile.DIRTYPE
                t.addfile(info)
            else:
                info.size = len(data)
                t.addfile(info, io.BytesIO(data))
    return buf.getvalue()


GOOD = tgz([(f"{STEM}/", b"", "dir"), (f"{STEM}/opendropkit", b"\xcf\xfa\xed\xfe bin", "file"),
            (f"{STEM}/OpenDropKit-LICENSE", b"MIT", "file"), (f"{STEM}/README.md", b"x", "file")])


class Fetch(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = self.tmp.name
        self.calls = 0

    def tearDown(self):
        self.tmp.cleanup()

    def pin(self, data, sha=None):
        p = os.path.join(self.dir, "pin.json")
        with open(p, "w") as f:
            json.dump({"repo": "AFK-surf/OpenDropKit", "tag": "v0.1.4", "archives": {"darwin/arm64": {
                "archive": f"{STEM}.tar.gz", "sha256": sha or hashlib.sha256(data).hexdigest()}}}, f)
        return p

    def downloader(self, data):
        def down(pin, archive, to, token):
            self.calls += 1
            self.assertEqual(archive, f"{STEM}.tar.gz")
            with open(to, "wb") as f:
                f.write(data)
        return down

    def test_the_repos_pin_is_one(self):
        pin = opendropkit.pin_of()
        self.assertEqual(pin["repo"], "AFK-surf/OpenDropKit")
        self.assertIn("darwin/arm64", pin["archives"])

    def test_fetched_unpacked_and_kept(self):
        cache = os.path.join(self.dir, "cache")
        at = opendropkit.fetch(cache, pin_path=self.pin(GOOD), downloader=self.downloader(GOOD))
        self.assertEqual(sorted(os.listdir(at)), ["OpenDropKit-LICENSE", "opendropkit"])
        self.assertTrue(os.access(os.path.join(at, "opendropkit"), os.X_OK))
        again = opendropkit.fetch(cache, pin_path=self.pin(GOOD), downloader=self.downloader(GOOD))
        self.assertEqual(again, at)
        self.assertEqual(self.calls, 1)

    def test_another_sha_refused(self):
        with self.assertRaisesRegex(RuntimeError, "the pin says"):
            opendropkit.fetch(os.path.join(self.dir, "c"), pin_path=self.pin(GOOD, sha="0" * 64), downloader=self.downloader(GOOD))
        self.assertFalse(any(n.startswith(STEM) for n in os.listdir(os.path.join(self.dir, "c"))))

    def test_members_outside_refused(self):
        for bad in ([("../evil", b"x", "file")], [("/abs", b"x", "file")], [(f"{STEM}/opendropkit", b"", "link")]):
            data = tgz(bad + [(f"{STEM}/OpenDropKit-LICENSE", b"MIT", "file")])
            with self.assertRaisesRegex(RuntimeError, "refused member"):
                opendropkit.fetch(os.path.join(self.dir, "c"), pin_path=self.pin(data), downloader=self.downloader(data))

    def test_missing_file_refused(self):
        data = tgz([(f"{STEM}/opendropkit", b"bin", "file")])
        with self.assertRaisesRegex(RuntimeError, "no .*OpenDropKit-LICENSE"):
            opendropkit.fetch(os.path.join(self.dir, "c"), pin_path=self.pin(data), downloader=self.downloader(data))

    def test_pin_form(self):
        p = os.path.join(self.dir, "bad.json")
        with open(p, "w") as f:
            json.dump({"repo": "r", "tag": "t", "archives": {"darwin/arm64": {"archive": "a.tar.gz", "sha256": "xyz"}}}, f)
        with self.assertRaisesRegex(ValueError, "sha256"):
            opendropkit.pin_of(p)


if __name__ == "__main__":
    unittest.main()
