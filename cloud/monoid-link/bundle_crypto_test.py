import hashlib
import importlib.util
import io
import json
import os
import subprocess
import sys
import tarfile
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parent.parent
CRYPTO_SCRIPT = HERE / "bundle_crypto.py"
SPEC = importlib.util.spec_from_file_location("monoid_link_bundle_crypto", CRYPTO_SCRIPT)
assert SPEC and SPEC.loader
crypto = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(crypto)

TEST_KEY = "ephemeral-unit-test-key-not-a-real-secret-9f8e7d6c"
OTHER_KEY = "different-unit-test-key-not-a-real-secret-1a2b3c4d"
KEY_ENV = "TEST_BUNDLE_CRYPTO_KEY"


def make_bundle(root: Path, *, with_cli_asset: bool = True) -> Path:
    bundle = root / "src-bundle"
    (bundle / "dist").mkdir(parents=True)
    worker_bytes = (
        'import { DurableObject } from "cloudflare:workers";\n'
        "export class UserDO extends DurableObject {}\n"
        "export class ChannelDO extends DurableObject {}\n"
        "export class DirectoryDO extends DurableObject {}\n"
        "export class WsConnDO extends DurableObject {}\n"
        "export class RelayRoomDO extends DurableObject {}\n"
        "export default { async fetch() { return Response.json({ ok: true }); } };\n"
    ).encode("utf-8")
    (bundle / "dist" / "index.js").write_bytes(worker_bytes)
    items = [
        {
            "path": "dist/index.js",
            "sha256": hashlib.sha256(worker_bytes).hexdigest(),
            "bytes": len(worker_bytes),
        }
    ]
    if with_cli_asset:
        asset_bytes = b"dummy-cli-asset-bytes\n"
        asset_hash = hashlib.sha256(asset_bytes).hexdigest()
        rel = f"cli-assets/cli/{asset_hash}/monoid-link-test.txt"
        dest = bundle / rel
        dest.parent.mkdir(parents=True)
        dest.write_bytes(asset_bytes)
        items.append({"path": rel, "sha256": asset_hash, "bytes": len(asset_bytes)})
    (bundle / "manifest.json").write_text(json.dumps({"files": items}, indent=2) + "\n", encoding="utf-8")
    return bundle


def snapshot_tree(root: Path) -> dict[str, bytes]:
    out: dict[str, bytes] = {}
    for path in sorted(root.rglob("*")):
        if path.is_file():
            out[path.relative_to(root).as_posix()] = path.read_bytes()
    return out


def make_encrypted_custom_tar(root: Path, build_fn, *, passphrase: bytes = TEST_KEY.encode("utf-8")) -> Path:
    tar_path = root / "custom.tar"
    with tarfile.open(tar_path, mode="w", format=tarfile.PAX_FORMAT) as tf:
        build_fn(tf)
    enc_path = root / "custom.tar.gpg"
    crypto.encrypt_tar_file(tar_path, enc_path, passphrase, strip_env_names=(crypto.DEFAULT_PASSPHRASE_ENV, KEY_ENV))
    return enc_path


def add_regular(tf: tarfile.TarFile, name: str, data: bytes) -> None:
    info = tarfile.TarInfo(name=name)
    info.type = tarfile.REGTYPE
    info.size = len(data)
    info.mode = 0o644
    tf.addfile(info, io.BytesIO(data))


def add_valid_bundle_entries(tf: tarfile.TarFile) -> None:
    worker = b"export default { fetch() { return new Response('ok'); } };\n"
    manifest = json.dumps(
        {"files": [{"path": "dist/index.js", "sha256": hashlib.sha256(worker).hexdigest(), "bytes": len(worker)}]}
    ).encode("utf-8")
    add_regular(tf, "dist/index.js", worker)
    add_regular(tf, "manifest.json", manifest)


def parse_workflow_jobs(text: str) -> dict[str, dict]:
    """Minimal indentation-aware parser for top-level env, jobs, job env, and step blocks."""
    jobs: dict[str, dict] = {}
    wf_env_lines: list[str] = []
    in_wf_env = False
    in_jobs = False
    cur_job = None
    in_job_env = False
    in_steps = False
    cur_step = None

    for raw in text.splitlines():
        if not raw.strip() or raw.lstrip().startswith("#"):
            continue
        indent = len(raw) - len(raw.lstrip(" "))
        stripped = raw.strip()

        if indent == 0:
            in_wf_env = stripped == "env:"
            in_jobs = stripped == "jobs:"
            cur_job = None
            in_job_env = False
            in_steps = False
            cur_step = None
            continue

        if in_wf_env:
            wf_env_lines.append(stripped)
            continue

        if not in_jobs:
            continue

        if indent == 2 and stripped.endswith(":"):
            name = stripped[:-1]
            cur_job = {"name": name, "lines": [], "env_lines": [], "steps": []}
            jobs[name] = cur_job
            in_job_env = False
            in_steps = False
            cur_step = None
            continue

        if cur_job is None:
            continue

        if indent == 4:
            cur_job["lines"].append(stripped)
            in_job_env = stripped == "env:"
            in_steps = stripped == "steps:"
            cur_step = None
            continue

        if in_job_env and indent >= 6:
            cur_job["env_lines"].append(stripped)
            continue

        if in_steps:
            if indent == 6 and stripped.startswith("- "):
                cur_step = {"lines": [stripped[2:]]}
                cur_job["steps"].append(cur_step)
            elif cur_step is not None and indent >= 8:
                cur_step["lines"].append(stripped)

    return {"wf_env_lines": wf_env_lines, "jobs": jobs}


def step_text(step: dict) -> str:
    return "\n".join(step["lines"])


class BundleCryptoTests(unittest.TestCase):
    def test_encrypt_decrypt_round_trip_matches_bytes(self):
        for with_cli in (True, False):
            with self.subTest(with_cli=with_cli), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                src = make_bundle(root, with_cli_asset=with_cli)
                enc = root / "artifact.tar.gpg"
                out = root / "decrypted"
                env = {**os.environ, KEY_ENV: TEST_KEY}

                r_enc = subprocess.run(
                    [sys.executable, str(CRYPTO_SCRIPT), "encrypt", "--bundle-dir", str(src), "--out", str(enc), "--passphrase-env", KEY_ENV],
                    env=env,
                    capture_output=True,
                    text=True,
                )
                self.assertEqual(r_enc.returncode, 0, r_enc.stderr)
                self.assertTrue(enc.is_file())
                self.assertNotIn(TEST_KEY, r_enc.stdout + r_enc.stderr)
                self.assertNotIn(b"DurableObject", enc.read_bytes())

                r_dec = subprocess.run(
                    [sys.executable, str(CRYPTO_SCRIPT), "decrypt", "--in", str(enc), "--out-dir", str(out), "--passphrase-env", KEY_ENV],
                    env=env,
                    capture_output=True,
                    text=True,
                )
                self.assertEqual(r_dec.returncode, 0, r_dec.stderr)
                self.assertNotIn(TEST_KEY, r_dec.stdout + r_dec.stderr)
                self.assertEqual(snapshot_tree(out), snapshot_tree(src))

                # Also verify extracting into an empty directory created by mktemp -d.
                out_empty = root / "decrypted-empty"
                out_empty.mkdir(mode=0o700)
                r_dec2 = subprocess.run(
                    [sys.executable, str(CRYPTO_SCRIPT), "decrypt", "--in", str(enc), "--out-dir", str(out_empty), "--passphrase-env", KEY_ENV],
                    env=env,
                    capture_output=True,
                    text=True,
                )
                self.assertEqual(r_dec2.returncode, 0, r_dec2.stderr)
                self.assertEqual(snapshot_tree(out_empty), snapshot_tree(src))

    def test_wrong_passphrase_fails_without_extracting_or_leaking(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src = make_bundle(root)
            enc = root / "bundle.tar.gpg"
            out = root / "out"
            crypto.encrypt_bundle(src, enc, TEST_KEY.encode("utf-8"), KEY_ENV)

            res = subprocess.run(
                [sys.executable, str(CRYPTO_SCRIPT), "decrypt", "--in", str(enc), "--out-dir", str(out), "--passphrase-env", KEY_ENV],
                env={**os.environ, KEY_ENV: OTHER_KEY},
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(res.returncode, 0)
            self.assertFalse(out.exists())
            self.assertNotIn(OTHER_KEY, res.stdout + res.stderr)
            self.assertNotIn(TEST_KEY, res.stdout + res.stderr)

    def test_tampered_truncated_and_appended_ciphertext_fail(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src = make_bundle(root)
            enc = root / "bundle.tar.gpg"
            crypto.encrypt_bundle(src, enc, TEST_KEY.encode("utf-8"), KEY_ENV)
            orig = enc.read_bytes()

            cases = {
                "flip_last_byte": orig[:-1] + bytes([orig[-1] ^ 0x01]),
                "flip_mid_byte": orig[: len(orig) // 2] + bytes([orig[len(orig) // 2] ^ 0x80]) + orig[len(orig) // 2 + 1 :],
                "truncated": orig[:-10],
                "appended": orig + b"\x00",
                "empty": b"",
            }
            for label, payload in cases.items():
                with self.subTest(case=label):
                    bad = root / f"{label}.tar.gpg"
                    bad.write_bytes(payload)
                    out = root / f"out-{label}"
                    stderr = io.StringIO()
                    with redirect_stderr(stderr), self.assertRaises(SystemExit):
                        crypto.decrypt_bundle(bad, out, TEST_KEY.encode("utf-8"), KEY_ENV)
                    self.assertFalse(out.exists())

    def test_unauthenticated_or_weak_gpg_status_rejected(self):
        # GnuPG 2.4 enforces MDC for AES256 even if --disable-mdc is passed, so verify our status guard
        # directly against downgraded, missing-MDC, wrong-cipher, and error status sequences.
        cases = (
            ("no_mdc_cipher_aes256", 0, [("DECRYPTION_INFO", ["0", "9", "0"]), ("DECRYPTION_OKAY", [])]),
            ("mdc_flag_without_goodmdc", 0, [("DECRYPTION_INFO", ["2", "9", "0"]), ("DECRYPTION_OKAY", [])]),
            ("badmdc_even_with_rc0", 0, [("DECRYPTION_INFO", ["2", "9", "0"]), ("DECRYPTION_OKAY", []), ("BADMDC", [])]),
            ("wrong_cipher_aes128", 0, [("DECRYPTION_INFO", ["2", "7", "0"]), ("DECRYPTION_OKAY", []), ("GOODMDC", [])]),
            ("missing_decryption_info", 0, [("DECRYPTION_OKAY", []), ("GOODMDC", [])]),
            ("nodata_trailing_garbage", 0, [("DECRYPTION_INFO", ["2", "9", "0"]), ("DECRYPTION_OKAY", []), ("GOODMDC", []), ("NODATA", ["3"])]),
            ("nonzero_exit_code", 2, [("DECRYPTION_INFO", ["2", "9", "0"]), ("DECRYPTION_OKAY", []), ("GOODMDC", [])]),
        )
        for label, rc, status_lines in cases:
            with self.subTest(case=label):
                stderr = io.StringIO()
                with redirect_stderr(stderr), self.assertRaises(SystemExit):
                    crypto._verify_decrypt_status(rc, status_lines, "")

        # Sanity: valid AES256 + MDC + GOODMDC (2-field or 3-field DECRYPTION_INFO) and AEAD pass.
        crypto._verify_decrypt_status(0, [("DECRYPTION_INFO", ["2", "9"]), ("DECRYPTION_OKAY", []), ("GOODMDC", [])], "")
        crypto._verify_decrypt_status(0, [("DECRYPTION_INFO", ["2", "9", "0"]), ("DECRYPTION_OKAY", []), ("GOODMDC", [])], "")
        crypto._verify_decrypt_status(0, [("DECRYPTION_INFO", ["0", "9", "2"]), ("DECRYPTION_OKAY", [])], "")

    def test_empty_or_multiline_passphrase_fails_before_writing_ciphertext(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src = make_bundle(root)
            enc = root / "bundle.tar.gpg"
            out = root / "out"
            for label, bad_env in (
                ("unset", {k: v for k, v in os.environ.items() if k != KEY_ENV}),
                ("empty", {**os.environ, KEY_ENV: ""}),
                ("whitespace", {**os.environ, KEY_ENV: "   \t  "}),
                ("newline", {**os.environ, KEY_ENV: "abc\ndef"}),
                ("carriage_return", {**os.environ, KEY_ENV: "abc\rdef"}),
            ):
                with self.subTest(case=label):
                    r_enc = subprocess.run(
                        [sys.executable, str(CRYPTO_SCRIPT), "encrypt", "--bundle-dir", str(src), "--out", str(enc), "--passphrase-env", KEY_ENV],
                        env=bad_env,
                        capture_output=True,
                        text=True,
                    )
                    self.assertNotEqual(r_enc.returncode, 0)
                    self.assertFalse(enc.exists())

            crypto.encrypt_bundle(src, enc, TEST_KEY.encode("utf-8"), KEY_ENV)
            r_dec = subprocess.run(
                [sys.executable, str(CRYPTO_SCRIPT), "decrypt", "--in", str(enc), "--out-dir", str(out), "--passphrase-env", KEY_ENV],
                env={**os.environ, KEY_ENV: ""},
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(r_dec.returncode, 0)
            self.assertFalse(out.exists())

    def test_malicious_tar_entries_rejected_on_decrypt(self):
        def case_extra_file(tf):
            add_valid_bundle_entries(tf)
            add_regular(tf, "extra.js", b"evil")

        def case_wrangler_toml(tf):
            add_valid_bundle_entries(tf)
            add_regular(tf, "wrangler.toml", b'name = "evil"\n')

        def case_unlisted_cli_asset(tf):
            add_valid_bundle_entries(tf)
            data = b"unlisted"
            h = hashlib.sha256(data).hexdigest()
            add_regular(tf, f"cli-assets/cli/{h}/extra.bin", data)

        def case_symlink(tf):
            add_valid_bundle_entries(tf)
            info = tarfile.TarInfo(name="dist/link.js")
            info.type = tarfile.SYMTYPE
            info.linkname = "/etc/passwd"
            tf.addfile(info)

        def case_hardlink(tf):
            add_valid_bundle_entries(tf)
            info = tarfile.TarInfo(name="dist/hard.js")
            info.type = tarfile.LNKTYPE
            info.linkname = "dist/index.js"
            tf.addfile(info)

        def case_traversal_parent(tf):
            add_valid_bundle_entries(tf)
            add_regular(tf, "../escape.js", b"evil")

        def case_traversal_mid(tf):
            add_valid_bundle_entries(tf)
            add_regular(tf, "dist/../dist/other.js", b"evil")

        def case_absolute_path(tf):
            add_valid_bundle_entries(tf)
            add_regular(tf, "/tmp/escape.js", b"evil")

        def case_dot_slash(tf):
            worker = b"export default { fetch() { return new Response('ok'); } };\n"
            manifest = json.dumps(
                {"files": [{"path": "dist/index.js", "sha256": hashlib.sha256(worker).hexdigest(), "bytes": len(worker)}]}
            ).encode("utf-8")
            add_regular(tf, "./dist/index.js", worker)
            add_regular(tf, "manifest.json", manifest)

        def case_duplicate_file(tf):
            add_valid_bundle_entries(tf)
            add_regular(tf, "dist/index.js", b"overwritten")

        def case_fifo(tf):
            add_valid_bundle_entries(tf)
            info = tarfile.TarInfo(name="dist/pipe")
            info.type = tarfile.FIFOTYPE
            tf.addfile(info)

        def case_disallowed_dir(tf):
            add_valid_bundle_entries(tf)
            info = tarfile.TarInfo(name="evil/")
            info.type = tarfile.DIRTYPE
            tf.addfile(info)

        for label, builder in (
            ("extra_file", case_extra_file),
            ("wrangler_toml", case_wrangler_toml),
            ("unlisted_cli_asset", case_unlisted_cli_asset),
            ("symlink", case_symlink),
            ("hardlink", case_hardlink),
            ("traversal_parent", case_traversal_parent),
            ("traversal_mid", case_traversal_mid),
            ("absolute_path", case_absolute_path),
            ("dot_slash", case_dot_slash),
            ("duplicate_file", case_duplicate_file),
            ("fifo", case_fifo),
            ("disallowed_dir", case_disallowed_dir),
        ):
            with self.subTest(case=label), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                enc = make_encrypted_custom_tar(root, builder)
                out = root / "out"
                out.mkdir(mode=0o700)
                stderr = io.StringIO()
                with redirect_stderr(stderr), self.assertRaises(SystemExit):
                    crypto.decrypt_bundle(enc, out, TEST_KEY.encode("utf-8"), KEY_ENV)
                self.assertEqual(list(out.iterdir()), [], f"{label} left files in out dir")

    def test_rejects_symlinks_for_cli_paths_and_nonempty_outdir(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src = make_bundle(root, with_cli_asset=False)
            enc = root / "bundle.tar.gpg"
            crypto.encrypt_bundle(src, enc, TEST_KEY.encode("utf-8"), KEY_ENV)

            enc_link = root / "link.tar.gpg"
            os.symlink(enc, enc_link)
            with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                crypto.decrypt_bundle(enc_link, root / "out1", TEST_KEY.encode("utf-8"), KEY_ENV)

            out_link = root / "out-link"
            real_dir = root / "real-dir"
            real_dir.mkdir()
            os.symlink(real_dir, out_link)
            with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                crypto.decrypt_bundle(enc, out_link, TEST_KEY.encode("utf-8"), KEY_ENV)

            nonempty = root / "nonempty"
            nonempty.mkdir()
            (nonempty / "keep.txt").write_text("x", encoding="utf-8")
            with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                crypto.decrypt_bundle(enc, nonempty, TEST_KEY.encode("utf-8"), KEY_ENV)
            self.assertEqual((nonempty / "keep.txt").read_text(encoding="utf-8"), "x")

            out_enc_link = root / "out-enc-link.tar.gpg"
            os.symlink(root / "target.gpg", out_enc_link)
            with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                crypto.encrypt_bundle(src, out_enc_link, TEST_KEY.encode("utf-8"), KEY_ENV)

    def test_passphrase_never_passed_on_gpg_argv_or_child_env(self):
        captured = {}

        class FakeProc:
            returncode = 0

            def communicate(self):
                return b"", b""

        def fake_popen(cmd, **kwargs):
            captured["cmd"] = list(cmd)
            captured["env"] = dict(kwargs["env"])
            captured["pass_fds"] = kwargs["pass_fds"]
            pw_fd = int(cmd[cmd.index("--passphrase-fd") + 1])
            st_fd = int(cmd[cmd.index("--status-fd") + 1])
            captured["pw_read"] = os.read(pw_fd, 4096)
            os.write(st_fd, b"[GNUPG:] BEGIN_ENCRYPTION 2 9\n[GNUPG:] END_ENCRYPTION\n")
            return FakeProc()

        with mock.patch.dict(os.environ, {crypto.DEFAULT_PASSPHRASE_ENV: TEST_KEY, KEY_ENV: TEST_KEY}, clear=False), \
                mock.patch.object(crypto.subprocess, "Popen", side_effect=fake_popen):
            rc, status, _ = crypto._run_gpg(
                ["--symmetric", "--cipher-algo", "AES256", "--force-mdc"],
                TEST_KEY.encode("utf-8"),
                strip_env_names=(crypto.DEFAULT_PASSPHRASE_ENV, KEY_ENV),
            )
        self.assertEqual(rc, 0)
        self.assertIn("--passphrase-fd", captured["cmd"])
        self.assertNotIn("--passphrase", captured["cmd"])
        self.assertNotIn(TEST_KEY, " ".join(captured["cmd"]))
        self.assertNotIn(crypto.DEFAULT_PASSPHRASE_ENV, captured["env"])
        self.assertNotIn(KEY_ENV, captured["env"])
        self.assertEqual(captured["pw_read"], TEST_KEY.encode("utf-8") + b"\n")
        self.assertEqual(status, [("BEGIN_ENCRYPTION", ["2", "9"]), ("END_ENCRYPTION", [])])

    def test_workflows_encrypt_artifact_and_scope_secret_strictly(self):
        specs = (
            ("deploy-link.yml", "deploy", "deploy.py", "monoid-link-bundle.tar.gpg"),
            ("pitr-drill-link.yml", "drill", "pitr_drill.py", "monoid-link-pitr-drill-bundle.tar.gpg"),
        )
        for wf_name, consumer_job_name, script_name, enc_filename in specs:
            with self.subTest(workflow=wf_name):
                wf_text = (REPO_ROOT / ".github" / "workflows" / wf_name).read_text(encoding="utf-8")
                parsed = parse_workflow_jobs(wf_text)

                self.assertFalse(
                    any("MONOID_LINK_BUNDLE_KEY" in line for line in parsed["wf_env_lines"]),
                    "secret must not be in workflow-level env",
                )
                self.assertEqual(set(parsed["jobs"].keys()), {"build", consumer_job_name})

                build_job = parsed["jobs"]["build"]
                consumer_job = parsed["jobs"][consumer_job_name]

                self.assertFalse(any(line.startswith("environment:") for line in build_job["lines"]))
                self.assertFalse(any("MONOID_CLOUDFLARE_API_TOKEN" in line for line in build_job["env_lines"]))
                self.assertTrue(any(line == "environment: production" for line in consumer_job["lines"]))
                self.assertTrue(any(line == "needs: build" for line in consumer_job["lines"]))
                self.assertFalse(any("MONOID_LINK_BUNDLE_KEY" in line for line in build_job["env_lines"]))
                self.assertFalse(any("MONOID_LINK_BUNDLE_KEY" in line for line in consumer_job["env_lines"]))
                self.assertNotIn("GITHUB_ENV", wf_text)
                self.assertNotIn("GITHUB_STEP_SUMMARY", wf_text)

                # Build job step checks: verify -> encrypt (sole secret holder) -> upload ciphertext only.
                build_steps = build_job["steps"]
                secret_build_idxs = [i for i, s in enumerate(build_steps) if "MONOID_LINK_BUNDLE_KEY" in step_text(s)]
                self.assertEqual(len(secret_build_idxs), 1)
                enc_idx = secret_build_idxs[0]
                enc_step = step_text(build_steps[enc_idx])
                self.assertIn("bundle_crypto.py encrypt", enc_step)
                self.assertIn(f"$RUNNER_TEMP/{enc_filename}", enc_step)
                self.assertNotIn("pnpm install", enc_step)
                self.assertNotIn("build:bundle", enc_step)
                self.assertNotIn("pnpm run check", enc_step)
                self.assertNotIn("continue-on-error", enc_step)

                verify_build_idxs = [i for i, s in enumerate(build_steps) if "--verify-bundle-only" in step_text(s)]
                self.assertEqual(len(verify_build_idxs), 1)
                self.assertLess(verify_build_idxs[0], enc_idx)

                upload_idxs = [i for i, s in enumerate(build_steps) if "actions/upload-artifact" in step_text(s)]
                self.assertEqual(len(upload_idxs), 1)
                self.assertLess(enc_idx, upload_idxs[0])
                upload_step = step_text(build_steps[upload_idxs[0]])
                self.assertNotIn("dist-bundle", upload_step)
                self.assertNotIn("if: always()", upload_step)
                self.assertNotIn("if: failure()", upload_step)
                self.assertIn("if-no-files-found: error", upload_step)
                self.assertIn("include-hidden-files: false", upload_step)
                path_lines = [line.strip() for line in build_steps[upload_idxs[0]]["lines"] if line.strip().startswith("path:")]
                self.assertEqual(path_lines, [f"path: ${{{{ runner.temp }}}}/{enc_filename}"])
                self.assertTrue(any("bundle_crypto_test.py" in step_text(s) for s in build_steps))

                # Consumer job checks: download ciphertext -> decrypt (sole secret holder) -> verify -> deploy/drill.
                consumer_steps = consumer_job["steps"]
                secret_consumer_idxs = [i for i, s in enumerate(consumer_steps) if "MONOID_LINK_BUNDLE_KEY" in step_text(s)]
                self.assertEqual(len(secret_consumer_idxs), 1)
                dec_idx = secret_consumer_idxs[0]
                dec_step = step_text(consumer_steps[dec_idx])
                self.assertIn("MONOID_LINK_BUNDLE_KEY: ${{ secrets.MONOID_LINK_BUNDLE_KEY }}", dec_step)
                self.assertNotIn("!inputs.dry_run", dec_step)
                self.assertIn("bundle_crypto.py decrypt", dec_step)
                self.assertIn(enc_filename, dec_step)
                self.assertIn("mktemp -d", dec_step)
                self.assertIn("$RUNNER_TEMP/", dec_step)
                self.assertNotIn("continue-on-error", dec_step)
                self.assertNotIn(script_name, dec_step)

                dl_idxs = [i for i, s in enumerate(consumer_steps) if "actions/download-artifact" in step_text(s)]
                self.assertEqual(len(dl_idxs), 1)
                self.assertLess(dl_idxs[0], dec_idx)
                self.assertNotIn("dist-bundle", step_text(consumer_steps[dl_idxs[0]]))

                verify_consumer_idxs = [i for i, s in enumerate(consumer_steps) if "--verify-bundle-only" in step_text(s)]
                self.assertEqual(len(verify_consumer_idxs), 1)
                self.assertGreater(verify_consumer_idxs[0], dec_idx)
                self.assertNotIn("MONOID_LINK_BUNDLE_KEY", step_text(consumer_steps[verify_consumer_idxs[0]]))

                run_idxs = [
                    i for i, s in enumerate(consumer_steps)
                    if f"cloud/monoid-link/{script_name}" in step_text(s)
                    and "--verify-bundle-only" not in step_text(s)
                    and "--cleanup-only" not in step_text(s)
                ]
                self.assertEqual(len(run_idxs), 1)
                self.assertGreater(run_idxs[0], verify_consumer_idxs[0])
                run_step = step_text(consumer_steps[run_idxs[0]])
                self.assertIn("steps.decrypt.outputs.bundle_dir", run_step)
                self.assertIn("--bundle-dir \"$BUNDLE_DIR\"", run_step)
                self.assertNotIn("MONOID_LINK_BUNDLE_KEY", run_step)


if __name__ == "__main__":
    unittest.main()
