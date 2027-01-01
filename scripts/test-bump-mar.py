#!/usr/bin/env python3
"""Unit tests for scripts/bump-mar.py (offline, deterministic)."""
from __future__ import annotations

import importlib.util
import pathlib
import unittest

SPEC = importlib.util.spec_from_file_location(
    "bump_mar", pathlib.Path(__file__).resolve().parent / "bump-mar.py"
)
assert SPEC and SPEC.loader
bump_mar = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(bump_mar)

SAMPLE_NATIVE = """\
const MAR_VERSION = "0.1.18";
const MAR_URL = (archive: string) => `https://github.com/AFK-surf/agent-runtime/releases/download/v${MAR_VERSION}/mar-v${MAR_VERSION}-${archive}`;
const MAR: Record<string, { url: string; sha256: string }> = {
  "darwin-arm64": { url: MAR_URL("darwin-arm64.tar.gz"), sha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
  "linux-x64": { url: MAR_URL("linux-x64.tar.gz"), sha256: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" },
  "linux-arm64": { url: MAR_URL("linux-arm64.tar.gz"), sha256: "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc" },
  "win32-x64": { url: MAR_URL("windows-x64.zip"), sha256: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd" },
  "win32-arm64": { url: MAR_URL("windows-arm64.zip"), sha256: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" },
};
"""

SAMPLE_SUMS = """\
1111111111111111111111111111111111111111111111111111111111111111  mar-v0.1.27-darwin-arm64.tar.gz
2222222222222222222222222222222222222222222222222222222222222222  mar-v0.1.27-linux-x64.tar.gz
3333333333333333333333333333333333333333333333333333333333333333  mar-v0.1.27-linux-arm64.tar.gz
4444444444444444444444444444444444444444444444444444444444444444  mar-v0.1.27-windows-x64.zip
5555555555555555555555555555555555555555555555555555555555555555  mar-v0.1.27-windows-arm64.zip
"""


class BumpMarTest(unittest.TestCase):
    def test_updates_version_and_all_five_digests(self) -> None:
        sums = bump_mar.parse_sha256sums("0.1.27", SAMPLE_SUMS)
        out, old, changed = bump_mar.update_native_ts(SAMPLE_NATIVE, "0.1.27", sums)
        self.assertTrue(changed)
        self.assertEqual(old, "0.1.18")
        self.assertIn('const MAR_VERSION = "0.1.27";', out)
        self.assertIn("1" * 64, out)
        self.assertIn("5" * 64, out)

    def test_monotonic_no_downgrade_or_same_version(self) -> None:
        sums = bump_mar.parse_sha256sums("0.1.27", SAMPLE_SUMS)
        same_out, _, same_changed = bump_mar.update_native_ts(SAMPLE_NATIVE, "0.1.18", sums)
        self.assertFalse(same_changed)
        self.assertEqual(same_out, SAMPLE_NATIVE)
        down_out, _, down_changed = bump_mar.update_native_ts(SAMPLE_NATIVE, "0.1.17", sums)
        self.assertFalse(down_changed)
        self.assertEqual(down_out, SAMPLE_NATIVE)

    def test_rejects_missing_platform_checksum(self) -> None:
        partial = "\n".join(SAMPLE_SUMS.splitlines()[:-1])
        with self.assertRaises(RuntimeError):
            bump_mar.parse_sha256sums("0.1.27", partial)


if __name__ == "__main__":
    unittest.main()
