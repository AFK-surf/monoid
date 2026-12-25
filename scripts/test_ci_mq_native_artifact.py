#!/usr/bin/env python3
"""Unit tests for `scripts/ci_mq_native_artifact.py`."""
from __future__ import annotations

import json
import os
from pathlib import Path
import struct
import sys
import tarfile
import tempfile
import unittest
import urllib.request
import zipfile

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import ci_mq_native_artifact as mod  # noqa: E402

REPO = "AFK-surf/monoid"
KEY_A = "0123456789abcdef01234567"
KEY_B = "fedcba9876543210fedcba98"


def _make_elf64(e_machine: int, payload: bytes = b"body") -> bytes:
    header = bytearray(64)
    header[0:4] = b"\x7fELF"
    header[4] = 2  # ELFCLASS64
    header[5] = 1  # ELFDATA2LSB
    struct.pack_into("<H", header, 18, e_machine)
    return bytes(header) + payload


def _make_macho64_arm64(cputype: int = 0x0100000C, payload: bytes = b"macho") -> bytes:
    header = bytearray(32)
    header[0:4] = b"\xcf\xfa\xed\xfe"
    struct.pack_into("<I", header, 4, cputype)
    return bytes(header) + payload


def _make_pe(machine: int, magic: int = 0x020B) -> bytes:
    header = bytearray(128 + 24 + 240)
    header[:2] = b"MZ"
    struct.pack_into("<I", header, 0x3C, 128)
    struct.pack_into("<4sH", header, 128, b"PE\0\0", machine)
    struct.pack_into("<H", header, 148, 240)
    struct.pack_into("<H", header, 152, magic)
    return bytes(header)


def _sample_bin_bytes(target: str) -> bytes:
    if target == "linux-x64":
        return _make_elf64(62, b"-x64")
    if target == "linux-arm64":
        return _make_elf64(183, b"-arm64")
    if target == "darwin-arm64":
        return _make_macho64_arm64(0x0100000C, b"-darwin")
    if target == "win32-x64":
        return _make_pe(0x8664)
    if target == "win32-arm64":
        return _make_pe(0xAA64)
    raise AssertionError(target)


def _zip_dir(src_dir: Path, zip_path: Path) -> None:
    with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for p in sorted(src_dir.rglob("*")):
            if p.is_file():
                zf.write(p, p.relative_to(src_dir).as_posix())


def _make_run(
    run_id: int = 1001,
    run_number: int = 50,
    event: str = "merge_group",
    status: str = "completed",
    conclusion: str = "success",
    repo: str = REPO,
    path: str = ".github/workflows/pion-station-main.yml",
) -> dict:
    return {
        "id": run_id,
        "run_number": run_number,
        "event": event,
        "status": status,
        "conclusion": conclusion,
        "path": path,
        "head_repository": {"full_name": repo},
    }


class TestPackAndVerify(unittest.TestCase):
    def test_pack_and_verify_all_targets(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            for part, bin_base in (
                ("station-pion", "stillfail-station-pion"),
                ("pion-reader", "stillfail-pion"),
                ("updater", "stillfail-updater"),
            ):
                for target in ("linux-x64", "linux-arm64", "darwin-arm64", "win32-x64", "win32-arm64"):
                    src = root / f"bin-{part}-{target}"
                    src.write_bytes(_sample_bin_bytes(target))
                    out = root / f"out-{part}-{target}"
                    manifest = mod.pack_native_artifact(part, target, KEY_A, src, out)
                    self.assertEqual(manifest["schema_version"], 1)
                    self.assertEqual(manifest["part"], part)
                    self.assertEqual(manifest["target"], target)
                    self.assertEqual(manifest["native_key"], KEY_A)
                    self.assertEqual(manifest["asset_name"], f"{part}-{target}-{KEY_A}.tar.gz")
                    expected_bin = f"{bin_base}.exe" if target.startswith("win32-") else bin_base
                    if target.startswith("win32-"):
                        self.assertEqual((out / expected_bin).stat().st_mode, src.stat().st_mode)
                    else:
                        self.assertEqual(os.stat(out / expected_bin).st_mode & 0o777, 0o755)
                    verified = mod.verify_extracted_dir(out, part, target, KEY_A)
                    self.assertEqual(verified, manifest)

    def test_windows_rejects_invalid_pe_and_wrong_machine(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            src = Path(td) / "station.exe"
            for target, machine, other in (("win32-x64", 0x8664, 0xAA64), ("win32-arm64", 0xAA64, 0x8664)):
                pe = _make_pe(machine)
                for bad in (
                    _make_pe(other), _make_pe(machine, 0x010B), b"XX" + pe[2:], pe[:63],
                    pe[:60] + b"\xff" * 4 + pe[64:], pe[:128] + b"PX" + pe[130:],
                    pe[:153], pe[:-1], pe[:148] + b"\0\0" + pe[150:],
                ):
                    src.write_bytes(bad)
                    with self.assertRaises(ValueError):
                        mod.pack_native_artifact("station-pion", target, KEY_A, src, Path(td) / "out")

    def test_windows_rejects_extra_files_tampering_and_links(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            src = root / "station.exe"
            out = root / "out"
            for target in ("win32-x64", "win32-arm64"):
                src.write_bytes(_sample_bin_bytes(target))
                mod.pack_native_artifact("station-pion", target, KEY_A, src, out)
                extra = out / mod.BIN_NAME
                extra.write_bytes(b"extra")
                with self.assertRaises(ValueError):
                    mod.verify_extracted_dir(out, "station-pion", target, KEY_A)
                extra.unlink()
                exe = out / "stillfail-station-pion.exe"
                exe.write_bytes(src.read_bytes() + b"changed")
                with self.assertRaises(ValueError):
                    mod.verify_extracted_dir(out, "station-pion", target, KEY_A)
                exe.unlink()
                exe.symlink_to(src)
                with self.assertRaises(ValueError):
                    mod.verify_extracted_dir(out, "station-pion", target, KEY_A)

    def test_magic_validation_rejects_wrong_arch_and_garbage(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            x64_bin = root / "x64"
            arm64_bin = root / "arm64"
            mac_bin = root / "mac"
            mac_x64 = root / "mac_x64"
            text_bin = root / "text"
            x64_bin.write_bytes(_make_elf64(62))
            arm64_bin.write_bytes(_make_elf64(183))
            mac_bin.write_bytes(_make_macho64_arm64())
            mac_x64.write_bytes(_make_macho64_arm64(0x01000007))
            text_bin.write_bytes(b"#!/bin/sh\necho hello world from shell\n")

            with self.assertRaisesRegex(ValueError, "e_machine mismatch"):
                mod.pack_native_artifact("station-pion", "linux-arm64", KEY_A, x64_bin, root / "o1")
            with self.assertRaisesRegex(ValueError, "e_machine mismatch"):
                mod.pack_native_artifact("station-pion", "linux-x64", KEY_A, arm64_bin, root / "o2")
            with self.assertRaisesRegex(ValueError, "not a 64-bit little-endian Mach-O"):
                mod.pack_native_artifact("station-pion", "darwin-arm64", KEY_A, x64_bin, root / "o3")
            with self.assertRaisesRegex(ValueError, "cputype mismatch"):
                mod.pack_native_artifact("station-pion", "darwin-arm64", KEY_A, mac_x64, root / "o4")
            with self.assertRaisesRegex(ValueError, "not an ELF"):
                mod.pack_native_artifact("station-pion", "linux-x64", KEY_A, text_bin, root / "o5")

    def test_verify_rejects_tampering_extra_files_and_key_mismatch(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            src = root / "bin"
            src.write_bytes(_make_elf64(62))
            out = root / "out"
            mod.pack_native_artifact("station-pion", "linux-x64", KEY_A, src, out)

            with self.assertRaisesRegex(ValueError, "native_key mismatch"):
                mod.verify_extracted_dir(out, "station-pion", "linux-x64", KEY_B)

            extra = out / "extra.bin"
            extra.write_bytes(b"oops")
            with self.assertRaisesRegex(ValueError, "unmanifested"):
                mod.verify_extracted_dir(out, "station-pion", "linux-x64", KEY_A)
            extra.unlink()

            (out / mod.BIN_NAME).write_bytes(_make_elf64(62, b"tampered"))
            with self.assertRaisesRegex(ValueError, "sha256 mismatch"):
                mod.verify_extracted_dir(out, "station-pion", "linux-x64", KEY_A)

    def test_safe_extract_rejects_traversal_and_symlinks(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            bad_zip = root / "bad.zip"
            with zipfile.ZipFile(bad_zip, "w") as zf:
                zf.writestr("../escape.txt", "boom")
            with self.assertRaisesRegex(ValueError, "unsafe relative path"):
                mod.safe_extract_zip(bad_zip, root / "dst")

            sym_zip = root / "sym.zip"
            with zipfile.ZipFile(sym_zip, "w") as zf:
                zi = zipfile.ZipInfo("stillfail-station-pion")
                zi.external_attr = 0o120777 << 16
                zf.writestr(zi, "/bin/sh")
            with self.assertRaisesRegex(ValueError, "symlink"):
                mod.safe_extract_zip(sym_zip, root / "dst2")


class TestFetchNativeArtifact(unittest.TestCase):
    def test_workflow_ref_suffix_preserves_the_producer_check(self) -> None:
        path = ".github/workflows/pipeline.yml"
        run = _make_run(path=path + "@refs/heads/main")
        self.assertTrue(mod._is_valid_mg_run(run, REPO, path))
        self.assertFalse(mod._is_valid_mg_run(run, REPO, ".github/workflows/pion-station-main.yml"))

    def _build_packed_zip(self, root: Path, target: str, native_key: str, part: str = "station-pion") -> Path:
        src = root / f"src-{part}-{target}-{native_key[:6]}"
        src.write_bytes(_sample_bin_bytes(target))
        packed = root / f"packed-{part}-{target}-{native_key[:6]}"
        mod.pack_native_artifact(part, target, native_key, src, packed)
        zpath = root / f"{part}-{target}-{native_key[:6]}.zip"
        _zip_dir(packed, zpath)
        return zpath

    def test_fetch_pion_reader_and_updater_require_pipeline_workflow(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            for part, bin_base in (("pion-reader", "stillfail-pion"), ("updater", "stillfail-updater")):
                for target in ("linux-x64", "linux-arm64", "win32-x64", "win32-arm64"):
                    zpath = self._build_packed_zip(root, target, KEY_A, part=part)
                    art_name = mod.artifact_name_for(part, target, KEY_A)
                    inbox = root / f"inbox-{part}-{target}"

                    def fake_gh_json(api, path, token, deadline, _art=art_name):
                        if f"/actions/artifacts?name={_art}&per_page=10" in path:
                            return {
                                "artifacts": [
                                    {"id": 20, "name": _art, "expired": False, "archive_download_url": "https://example.invalid/wrong.zip", "workflow_run": {"id": 200}},
                                    {"id": 21, "name": _art, "expired": False, "archive_download_url": "https://example.invalid/ok.zip", "workflow_run": {"id": 201}},
                                ]
                            }
                        if path.endswith("/actions/runs/200"):
                            return _make_run(run_id=200, path=".github/workflows/pion-station-main.yml")
                        if path.endswith("/actions/runs/201"):
                            return _make_run(run_id=201, path=".github/workflows/pipeline.yml")
                        raise AssertionError(f"unexpected path: {path}")

                    def fake_download(url, token, out_path, deadline, _zp=zpath):
                        out_path.write_bytes(_zp.read_bytes())

                    res = mod.fetch_native_artifact(
                        part=part,
                        target=target,
                        native_key=KEY_A,
                        inbox_dir=inbox,
                        repo=REPO,
                        token="tok",
                        log=lambda _: None,
                        gh_json_fn=fake_gh_json,
                        gh_download_fn=fake_download,
                    )
                    self.assertEqual(res["hit"], "true")
                    self.assertEqual(res["run_id"], "201")
                    expected_asset = f"{part}-{target}-{KEY_A}.tar.gz"
                    self.assertEqual(res["asset_name"], expected_asset)
                    with tarfile.open(inbox / expected_asset, "r:gz") as tf:
                        windows = target.startswith("win32-")
                        name = f"{bin_base}.exe" if windows else bin_base
                        self.assertEqual(sorted(m.name for m in tf.getmembers()), ["manifest.json", name])
                        bin_member = tf.getmember(name)
                        self.assertEqual(bin_member.mode & 0o777, 0o644 if windows else 0o755)
                        self.assertEqual(tf.extractfile(bin_member).read(), _sample_bin_bytes(target))
                        mf_data = json.loads(tf.extractfile("manifest.json").read().decode("utf-8"))
                        self.assertEqual(mf_data["part"], part)
                        self.assertEqual(mf_data["target"], target)
                        self.assertEqual(mf_data["key"], KEY_A)

                    # Confirm a run from pion-station-main.yml alone is rejected for linux pion-reader/updater.
                    if target.startswith("linux-"):
                        res_wrong = mod.fetch_native_artifact(
                            part=part,
                            target=target,
                            native_key=KEY_A,
                            inbox_dir=root / f"inbox-wrong-{part}-{target}",
                            repo=REPO,
                            token="tok",
                            log=lambda _: None,
                            gh_json_fn=lambda api, path, tok, dl, _art=art_name: (
                                {"artifacts": [{"id": 22, "name": _art, "expired": False, "archive_download_url": "https://example.invalid/w.zip", "workflow_run": {"id": 202}}]}
                                if f"/actions/artifacts?name={_art}&per_page=10" in path
                                else _make_run(run_id=202, path=".github/workflows/pion-station-main.yml")
                            ),
                            gh_download_fn=fake_download,
                        )
                        self.assertEqual(res_wrong, {"hit": "false"})

    def test_fetch_all_targets_writes_native_ts_compatible_tarball(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            for target, wf_file, wf_path in (
                ("linux-x64", "pion-station-main.yml", ".github/workflows/pion-station-main.yml"),
                ("linux-arm64", "pion-station-main.yml", ".github/workflows/pion-station-main.yml"),
                ("darwin-arm64", "pipeline.yml", ".github/workflows/pipeline.yml"),
                ("win32-x64", "pipeline.yml", ".github/workflows/pipeline.yml"),
                ("win32-arm64", "pipeline.yml", ".github/workflows/pipeline.yml"),
            ):
                zpath = self._build_packed_zip(root, target, KEY_A)
                art_name = mod.artifact_name_for("station-pion", target, KEY_A)
                inbox = root / f"inbox-{target}"

                def fake_gh_json(api, path, token, deadline, _wf_path=wf_path, _art=art_name):
                    if f"/actions/artifacts?name={_art}&per_page=10" in path:
                        return {
                            "artifacts": [
                                {"id": 10, "name": _art, "expired": False, "archive_download_url": "https://example.invalid/pr.zip", "workflow_run": {"id": 100}},
                                {"id": 11, "name": _art, "expired": False, "archive_download_url": "https://example.invalid/fail.zip", "workflow_run": {"id": 101}},
                                {"id": 12, "name": _art, "expired": False, "archive_download_url": "https://example.invalid/evil.zip", "workflow_run": {"id": 102}},
                                {"id": 13, "name": _art, "expired": False, "archive_download_url": "https://example.invalid/wrongwf.zip", "workflow_run": {"id": 104}},
                                {"id": 9, "name": _art, "expired": False, "archive_download_url": "https://example.invalid/a.zip", "workflow_run": {"id": 103}},
                            ]
                        }
                    if path.endswith("/actions/runs/100"):
                        return _make_run(run_id=100, event="pull_request", path=_wf_path)
                    if path.endswith("/actions/runs/101"):
                        return _make_run(run_id=101, conclusion="failure", path=_wf_path)
                    if path.endswith("/actions/runs/102"):
                        return _make_run(run_id=102, repo="evil/monoid", path=_wf_path)
                    if path.endswith("/actions/runs/104"):
                        return _make_run(run_id=104, path=".github/workflows/other.yml")
                    if path.endswith("/actions/runs/103"):
                        return _make_run(run_id=103, run_number=80, path=_wf_path)
                    raise AssertionError(f"unexpected path: {path}")

                def fake_download(url, token, out_path, deadline, _zp=zpath):
                    out_path.write_bytes(_zp.read_bytes())

                res = mod.fetch_native_artifact(
                    part="station-pion",
                    target=target,
                    native_key=KEY_A,
                    inbox_dir=inbox,
                    repo=REPO,
                    token="tok",
                    log=lambda _: None,
                    gh_json_fn=fake_gh_json,
                    gh_download_fn=fake_download,
                )
                self.assertEqual(res["hit"], "true")
                self.assertEqual(res["run_id"], "103")
                expected_asset = f"station-pion-{target}-{KEY_A}.tar.gz"
                self.assertEqual(res["asset_name"], expected_asset)
                tar_path = inbox / expected_asset
                self.assertTrue(tar_path.is_file())

                # Verify real tar.gz root structure matches scripts/native.ts unpack().
                with tarfile.open(tar_path, "r:gz") as tf:
                    names = sorted(m.name for m in tf.getmembers())
                    windows = target.startswith("win32-")
                    name = "stillfail-station-pion.exe" if windows else "stillfail-station-pion"
                    self.assertEqual(names, ["manifest.json", name])
                    bin_member = tf.getmember(name)
                    self.assertEqual(bin_member.mode & 0o777, 0o644 if windows else 0o755)
                    bin_bytes = tf.extractfile(bin_member).read()
                    self.assertEqual(bin_bytes, _sample_bin_bytes(target))
                    mf_data = json.loads(tf.extractfile("manifest.json").read().decode("utf-8"))
                    self.assertEqual(mf_data["part"], "station-pion")
                    self.assertEqual(mf_data["target"], target)
                    self.assertEqual(mf_data["key"], KEY_A)

    def test_windows_fetch_falls_back_on_corrupt_archive_or_timeout(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            for target in ("win32-x64", "win32-arm64"):
                name = mod.artifact_name_for("station-pion", target, KEY_A)

                def lookup(api, path, token, deadline):
                    if "/actions/artifacts?" in path:
                        return {"artifacts": [{"id": 1, "name": name, "workflow_run": {"id": 1001},
                                               "archive_download_url": "https://example.invalid/a.zip"}]}
                    return _make_run(path=".github/workflows/pipeline.yml")

                def corrupt(url, token, dest, deadline):
                    dest.write_bytes(b"truncated")

                def timeout(url, token, dest, deadline):
                    raise TimeoutError()

                for download in (corrupt, timeout):
                    messages = []
                    result = mod.fetch_native_artifact(
                        part="station-pion", target=target, native_key=KEY_A, inbox_dir=root / "inbox",
                        repo=REPO, token="tok", log=messages.append, gh_json_fn=lookup, gh_download_fn=download,
                    )
                    self.assertEqual(result, {"hit": "false"})
                    self.assertFalse(list((root / "inbox").glob("*.tar.gz")))

    def test_fetch_fail_open_on_disable_expired_error_and_redirect_strips_auth(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            inbox = root / "inbox"

            old = os.environ.get("STILLFAIL_NO_MQ_REUSE")
            try:
                os.environ["STILLFAIL_NO_MQ_REUSE"] = "1"
                res = mod.fetch_native_artifact(
                    part="station-pion",
                    target="linux-x64",
                    native_key=KEY_A,
                    inbox_dir=inbox,
                    repo=REPO,
                    token="tok",
                    log=lambda _: None,
                )
                self.assertEqual(res, {"hit": "false"})
            finally:
                if old is None:
                    os.environ.pop("STILLFAIL_NO_MQ_REUSE", None)
                else:
                    os.environ["STILLFAIL_NO_MQ_REUSE"] = old

            # Expired artifact -> miss, exit 0.
            art_name = mod.artifact_name_for("station-pion", "linux-x64", KEY_A)
            res_exp = mod.fetch_native_artifact(
                part="station-pion",
                target="linux-x64",
                native_key=KEY_A,
                inbox_dir=inbox,
                repo=REPO,
                token="tok",
                log=lambda _: None,
                gh_json_fn=lambda api, path, tok, dl: (
                    {"artifacts": [{"id": 30, "name": art_name, "expired": True, "archive_download_url": "https://x", "workflow_run": {"id": 300}}]}
                    if "/actions/artifacts?name=" in path
                    else _make_run(run_id=300)
                ),
            )
            self.assertEqual(res_exp, {"hit": "false"})
            self.assertFalse(inbox.exists())

            # API error -> fail-open.
            res_err = mod.fetch_native_artifact(
                part="station-pion",
                target="darwin-arm64",
                native_key=KEY_A,
                inbox_dir=inbox,
                repo=REPO,
                token="tok",
                log=lambda _: None,
                gh_json_fn=lambda *a, **kw: (_ for _ in ()).throw(TimeoutError("boom")),
            )
            self.assertEqual(res_err, {"hit": "false"})

            # Cross-host redirect strips Authorization.
            handler = mod._CrossHostStripAuthRedirect()
            req = urllib.request.Request(
                "https://api.github.com/repos/AFK-surf/monoid/actions/artifacts/1/zip",
                headers={"Authorization": "Bearer secret"},
            )
            cross = handler.redirect_request(
                req, None, 302, "Found", {}, "https://pipelines.actions.githubusercontent.com/blob"
            )
            self.assertIsNotNone(cross)
            self.assertIsNone(cross.get_header("Authorization"))

    def test_cli_pack_and_fetch_fail_open(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            src = root / "bin"
            src.write_bytes(_make_elf64(183))
            out = root / "out"
            gh_out = root / "gh_out.txt"
            rc = mod.main([
                "pack",
                "--part", "station-pion",
                "--target", "linux-arm64",
                "--native-key", KEY_A,
                "--bin", str(src),
                "--out-dir", str(out),
                "--github-output", str(gh_out),
            ])
            self.assertEqual(rc, 0)
            text = gh_out.read_text(encoding="utf-8")
            self.assertIn(f"artifact_name=mq-native-station-pion-linux-arm64-{KEY_A}", text)
            self.assertIn(f"asset_name=station-pion-linux-arm64-{KEY_A}.tar.gz", text)

            src_win = root / "updater.exe"
            src_win.write_bytes(_make_pe(0x8664))
            gh_out_u = root / "gh_out_u.txt"
            rc_u = mod.main([
                "pack",
                "--part", "updater",
                "--target", "win32-x64",
                "--native-key", KEY_A,
                "--bin", str(src_win),
                "--out-dir", str(root / "out-updater"),
                "--github-output", str(gh_out_u),
            ])
            self.assertEqual(rc_u, 0)
            u_text = gh_out_u.read_text(encoding="utf-8")
            self.assertIn(f"artifact_name=mq-native-updater-win32-x64-{KEY_A}", u_text)
            self.assertIn(f"asset_name=updater-win32-x64-{KEY_A}.tar.gz", u_text)
            self.assertTrue((root / "out-updater" / "stillfail-updater.exe").is_file())

            gh_out2 = root / "gh_out2.txt"
            old_tok = os.environ.pop("GITHUB_TOKEN", None)
            old_gh = os.environ.pop("GH_TOKEN", None)
            try:
                rc2 = mod.main([
                    "fetch",
                    "--part", "station-pion",
                    "--target", "linux-arm64",
                    "--native-key", KEY_A,
                    "--inbox-dir", str(root / "inbox"),
                    "--github-output", str(gh_out2),
                ])
                self.assertEqual(rc2, 0)
                self.assertIn("hit=false", gh_out2.read_text(encoding="utf-8"))
            finally:
                if old_tok is not None:
                    os.environ["GITHUB_TOKEN"] = old_tok
                if old_gh is not None:
                    os.environ["GH_TOKEN"] = old_gh


if __name__ == "__main__":
    unittest.main()
