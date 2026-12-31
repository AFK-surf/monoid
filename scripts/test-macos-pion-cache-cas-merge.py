#!/usr/bin/env python3
"""Unit tests for scripts/macos-pion-cache-cas-merge.py."""
from __future__ import annotations

import errno
import importlib.util
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPT = Path(__file__).resolve().parent / "macos-pion-cache-cas-merge.py"
SPEC = importlib.util.spec_from_file_location("cas_merge", SCRIPT)
assert SPEC is not None and SPEC.loader is not None
cas_merge = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(cas_merge)


def _write(path: Path, text: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return path


class CasMergeTest(unittest.TestCase):
    def test_snapshot_extract_and_overlay_hardlinks_and_skips_ephemeral(self) -> None:
        with tempfile.TemporaryDirectory(prefix="cas-merge-test-") as tmp:
            root = Path(tmp)
            cas_a = root / "cas-a"
            cas_b = root / "cas-b"
            manifest = root / "before.json"
            delta = root / "delta-a"

            # Pre-existing files in cas-a before compilation.
            _write(cas_a / "obj" / "old.o", "old-obj")
            _write(cas_a / "sig" / "old.pionsig", "old-sig")
            _write(cas_a / "testbin" / "old-tb", "old-tb")
            _write(
                cas_a / "index.tsv",
                "old\t7\t1000\n"
                "testbin:old-tb\t6\t1000\n",
            )

            self.assertEqual(cas_merge.snapshot_manifest(str(cas_a), str(manifest)), 0)
            data = json.loads(manifest.read_text(encoding="utf-8"))
            self.assertEqual(data["version"], 1)
            self.assertEqual(data["files"], ["obj/old.o", "sig/old.pionsig"])

            # Simulate compilation adding allowed and skipped files.
            new_obj = _write(cas_a / "obj" / "p1234.o", "new-obj")
            _write(cas_a / "obj" / "p1234.cmeta", "new-meta")
            _write(cas_a / "obj" / "cstub_abcd.o", "cstub-obj")
            _write(cas_a / "obj" / "cstub_dep_ef01.deps", "deps")
            _write(cas_a / "obj" / "p1234.osha.tmp.999_abc", "temp-osha")
            _write(cas_a / "obj" / "bad.lock", "lock")
            _write(cas_a / "obj" / ".hidden", "hidden")
            _write(cas_a / "sig" / "p1234.pionsig", "new-sig")
            _write(cas_a / "ccver" / "v1.txt", "clang-26")
            _write(cas_a / "hstat" / "h1.tsv", "hstat")
            _write(cas_a / "reachfp" / "rfp1", "reachfp")
            _write(cas_a / "bin" / "codecgen_bin", "bin")
            _write(cas_a / "rt" / "rt.o", "rt")
            _write(cas_a / "prov" / "p.json", "{}")
            _write(cas_a / "testmeta" / "tm1.tsv", "tm")
            _write(cas_a / "testmeta" / "tm2.tsv.tmp.123", "tm-tmp")
            # Directories that must never enter deltas:
            _write(cas_a / "testbin" / "new-tb", "tb")
            _write(cas_a / "ssa" / "p1234.0.pack", "ssa")
            _write(cas_a / "pins" / "pin1", "pin")
            _write(cas_a / "inflight" / "inf1", "inf")
            _write(cas_a / "ssa_tmp" / "st1", "st")
            _write(cas_a / "ws_stage" / "ws1", "ws")
            _write(cas_a / "usig" / "p1234.rec", "rec")
            _write(cas_a / "index.tsv.lock", "")
            _write(
                cas_a / "index.tsv",
                "old\t7\t2000\n"
                "p1234\t7\t3000\n"
                "cstub_abcd\t9\t3001\n"
                "cstub_dep_ef01\t4\t3002\n"
                "reachfp:rfp1\t7\t3003\n"
                "nativebin:codecgen_bin\t3\t3004\n"
                "testmeta:tm1.tsv\t2\t3005\n"
                "testbin:new-tb\t2\t3006\n"
                "pack:p1234.0\t3\t3007\n"
                "usig:p1234\t3\t3008\n"
                "testres:x\t1\t3009\n",
            )

            self.assertEqual(cas_merge.extract_delta(str(cas_a), str(manifest), str(delta)), 0)

            expected_files = sorted([
                "bin/codecgen_bin",
                "ccver/v1.txt",
                "hstat/h1.tsv",
                "index.tsv",
                "obj/cstub_abcd.o",
                "obj/cstub_dep_ef01.deps",
                "obj/p1234.cmeta",
                "obj/p1234.o",
                "prov/p.json",
                "reachfp/rfp1",
                "rt/rt.o",
                "sig/p1234.pionsig",
                "testmeta/tm1.tsv",
            ])
            got_delta = sorted(
                p.relative_to(delta).as_posix()
                for p in delta.rglob("*")
                if p.is_file()
            )
            self.assertEqual(got_delta, expected_files)

            # Verify hardlink identity (same inode as source in cas-a).
            self.assertEqual(os.stat(new_obj).st_ino, os.stat(delta / "obj" / "p1234.o").st_ino)

            # Verify delta index.tsv excludes old untouched key and all skipped prefixes.
            delta_index = (delta / "index.tsv").read_text(encoding="utf-8").splitlines()
            delta_keys = [line.split("\t", 1)[0] for line in delta_index]
            self.assertEqual(
                delta_keys,
                [
                    "p1234",
                    "cstub_abcd",
                    "cstub_dep_ef01",
                    "reachfp:rfp1",
                    "nativebin:codecgen_bin",
                    "testmeta:tm1.tsv",
                ],
            )

            # Prepare cas-b with one pre-existing colliding file (must NOT be overwritten)
            # and index.tsv entries with one older ts (must update) and one newer ts (must stay).
            existing_b = _write(cas_b / "obj" / "cstub_abcd.o", "keep-cas-b")
            _write(
                cas_b / "index.tsv",
                "existing\t1\t500\n"
                "p1234\t7\t1000\n"
                "cstub_abcd\t10\t9000\n",
            )

            self.assertEqual(cas_merge.overlay_delta(str(cas_b), str(delta)), 0)
            self.assertEqual(existing_b.read_text(encoding="utf-8"), "keep-cas-b")
            self.assertEqual((cas_b / "obj" / "p1234.o").read_text(encoding="utf-8"), "new-obj")
            self.assertEqual(os.stat(new_obj).st_ino, os.stat(cas_b / "obj" / "p1234.o").st_ino)

            merged_rows = {}
            for line in (cas_b / "index.tsv").read_text(encoding="utf-8").splitlines():
                k = line.split("\t", 1)[0]
                self.assertNotIn(k, merged_rows, f"duplicate key in merged index.tsv: {k}")
                merged_rows[k] = line
            self.assertEqual(merged_rows["existing"], "existing\t1\t500")
            self.assertEqual(merged_rows["p1234"], "p1234\t7\t3000")
            self.assertEqual(merged_rows["cstub_abcd"], "cstub_abcd\t10\t9000")
            self.assertEqual(merged_rows["cstub_dep_ef01"], "cstub_dep_ef01\t4\t3002")
            self.assertEqual(merged_rows["reachfp:rfp1"], "reachfp:rfp1\t7\t3003")
            self.assertEqual(merged_rows["nativebin:codecgen_bin"], "nativebin:codecgen_bin\t3\t3004")
            self.assertEqual(merged_rows["testmeta:tm1.tsv"], "testmeta:tm1.tsv\t2\t3005")

    def test_empty_and_missing_dirs_and_exdev_copy_fallback(self) -> None:
        with tempfile.TemporaryDirectory(prefix="cas-merge-empty-") as tmp:
            root = Path(tmp)
            empty_cas = root / "missing-cas"
            manifest = root / "m.json"
            delta = root / "delta"
            target_cas = root / "target"

            self.assertEqual(cas_merge.snapshot_manifest(str(empty_cas), str(manifest)), 0)
            self.assertEqual(json.loads(manifest.read_text(encoding="utf-8")), {"version": 1, "files": []})

            # Stale index.tsv in delta dir is cleared when nothing new exists.
            _write(delta / "index.tsv", "stale\t1\t1\n")
            self.assertEqual(cas_merge.extract_delta(str(empty_cas), str(manifest), str(delta)), 0)
            self.assertFalse((delta / "index.tsv").exists())

            # Missing delta dir is a clean no-op.
            self.assertEqual(cas_merge.overlay_delta(str(target_cas), str(root / "nonexistent")), 0)

            # Cross-device os.link failure falls back to shutil.copy2.
            src = _write(empty_cas / "obj" / "a.o", "payload")
            self.assertEqual(cas_merge.extract_delta(str(empty_cas), str(manifest), str(delta)), 0)
            with mock.patch("os.link", side_effect=OSError(errno.EXDEV, "cross-device link")):
                self.assertEqual(cas_merge.overlay_delta(str(target_cas), str(delta)), 0)
            dst = target_cas / "obj" / "a.o"
            self.assertEqual(dst.read_text(encoding="utf-8"), "payload")
            self.assertNotEqual(os.stat(src).st_ino, os.stat(dst).st_ino)

    def test_main_cli_and_symlinks_ignored(self) -> None:
        with tempfile.TemporaryDirectory(prefix="cas-merge-cli-") as tmp:
            root = Path(tmp)
            cas = root / "cas"
            manifest = root / "before.json"
            delta = root / "delta"
            (cas / "obj").mkdir(parents=True)
            target = root / "outside"
            target.write_text("secret", encoding="utf-8")
            os.symlink(target, cas / "obj" / "link.o")
            self.assertEqual(cas_merge.main(["prog", "snapshot-manifest", str(cas), str(manifest)]), 0)
            self.assertEqual(json.loads(manifest.read_text(encoding="utf-8"))["files"], [])
            self.assertEqual(cas_merge.extract_delta(str(cas), str(manifest), str(delta)), 0)
            self.assertFalse((delta / "obj" / "link.o").exists())
            self.assertEqual(cas_merge.main(["prog", "bad-cmd", "a", "b"]), 2)
            self.assertEqual(cas_merge.main(["prog"]), 2)

    def test_index_dedup_keeps_max_timestamp_even_with_duplicate_inputs(self) -> None:
        with tempfile.TemporaryDirectory(prefix="cas-merge-dedup-") as tmp:
            root = Path(tmp)
            cas = root / "cas"
            delta = root / "delta"
            _write(
                cas / "index.tsv",
                "k1\t10\t500\n"
                "k1\t12\t1200\n"
                "k1\t11\t900\n"
                "badline\n"
                "k2\t5\tnotanint\n",
            )
            _write(delta / "obj" / "k1.o", "x")
            _write(delta / "obj" / "k2.o", "y")
            _write(
                delta / "index.tsv",
                "k1\t15\t1100\n"
                "k1\t16\t1500\n"
                "k2\t6\t100\n"
                "k3\t1\t700\n",
            )
            self.assertEqual(cas_merge.overlay_delta(str(cas), str(delta)), 0)
            lines = (cas / "index.tsv").read_text(encoding="utf-8").splitlines()
            by_key = {l.split("\t", 1)[0]: l for l in lines}
            self.assertEqual(len(lines), len(by_key))
            self.assertEqual(by_key["k1"], "k1\t16\t1500")
            self.assertEqual(by_key["k2"], "k2\t6\t100")
            self.assertEqual(by_key["k3"], "k3\t1\t700")
            self.assertNotIn("badline", by_key)

    def test_extract_delta_carries_index_row_for_new_sibling_obj_file(self) -> None:
        with tempfile.TemporaryDirectory(prefix="cas-merge-sib-") as tmp:
            root = Path(tmp)
            cas_a = root / "cas-a"
            cas_b = root / "cas-b"
            manifest = root / "before.json"
            delta = root / "delta"
            _write(cas_a / "obj" / "abc.cmeta", "meta")
            self.assertEqual(cas_merge.snapshot_manifest(str(cas_a), str(manifest)), 0)
            _write(cas_a / "obj" / "abc.o", "obj")
            _write(cas_a / "index.tsv", "abc\t3\t4242\n")
            self.assertEqual(cas_merge.extract_delta(str(cas_a), str(manifest), str(delta)), 0)
            self.assertEqual((delta / "index.tsv").read_text(encoding="utf-8"), "abc\t3\t4242\n")
            self.assertEqual(cas_merge.overlay_delta(str(cas_b), str(delta)), 0)
            self.assertEqual((cas_b / "index.tsv").read_text(encoding="utf-8"), "abc\t3\t4242\n")

    def test_overlay_delta_stamp_ts_stamps_new_rows_and_preserves_existing(self) -> None:
        with tempfile.TemporaryDirectory(prefix="cas-merge-stamp-") as tmp:
            root = Path(tmp)
            cas = root / "cas"
            delta = root / "delta"
            _write(cas / "obj" / "keep.o", "keep")
            _write(
                cas / "index.tsv",
                "keep\t4\t500\n",
            )
            _write(delta / "obj" / "keep.o", "overwrite-blocked")
            _write(delta / "obj" / "added.o", "new")
            _write(delta / "obj" / "shortrow.o", "short")
            _write(
                delta / "index.tsv",
                "keep\t4\t999999\n"
                "added\t3\t888888\n"
                "shortrow\t5\n",
            )
            self.assertEqual(
                cas_merge.main(["prog", "overlay-delta", str(cas), str(delta), "--stamp-ts", "1"]),
                0,
            )
            by_key = {
                l.split("\t", 1)[0]: l
                for l in (cas / "index.tsv").read_text(encoding="utf-8").splitlines()
            }
            self.assertEqual(by_key["keep"], "keep\t4\t500")
            self.assertEqual(by_key["added"], "added\t3\t1")
            self.assertEqual(by_key["shortrow"], "shortrow\t5\t1")
            self.assertEqual((cas / "obj" / "keep.o").read_text(encoding="utf-8"), "keep")
            self.assertEqual((cas / "obj" / "added.o").read_text(encoding="utf-8"), "new")

            # Zero is valid; negative, non-int, and unexpected flags fail with exit code 2.
            self.assertEqual(
                cas_merge.main(["prog", "overlay-delta", str(root / "cas2"), str(delta), "--stamp-ts", "0"]),
                0,
            )
            by_key2 = {
                l.split("\t", 1)[0]: l
                for l in (root / "cas2" / "index.tsv").read_text(encoding="utf-8").splitlines()
            }
            self.assertEqual(by_key2["added"], "added\t3\t0")
            self.assertEqual(
                cas_merge.main(["prog", "overlay-delta", str(cas), str(delta), "--stamp-ts", "-1"]),
                2,
            )
            self.assertEqual(
                cas_merge.main(["prog", "overlay-delta", str(cas), str(delta), "--stamp-ts", "abc"]),
                2,
            )
            self.assertEqual(
                cas_merge.main(["prog", "overlay-delta", str(cas), str(delta), "--bad-flag", "1"]),
                2,
            )


if __name__ == "__main__":
    unittest.main()
