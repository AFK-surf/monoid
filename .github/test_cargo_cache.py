import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

import cargo_cache
from cargo_cache import ARCHIVE, pack, trim, unpack
import cargo_mtime


APPLE_PARTS = ["shell-apple-" + target for target in ("darwin-arm64", "ios-arm64", "ios-sim-arm64")]
MAC_EXTRA_PARTS = ["shell-apple-station", "mesh-darwin-arm64", "rescue-darwin-arm64"]

# Each family's cache version, raised when its build flags change: a key says its lockfile alone, and one hit whole is never saved again.
CARGO_CACHE = {"shell": "v4", "mesh": "v4", "rescue": "v5"}


def older(prefix):
    return prefix.replace("-cargo-v4-", "-cargo-v3-") if "-cargo-v4-" in prefix else prefix.replace("-cargo-v5-", "-cargo-v4-")


def workflow_job(filename, name):
    text = (Path(__file__).parent / "workflows" / filename).read_text()
    return re.split(r"^  [a-z]", text.split("\n  " + name + ":\n", 1)[1], maxsplit=1, flags=re.M)[0]


def artifact(*files, fresh=True):
    return {"reason": "compiler-artifact", "fresh": fresh, "filenames": list(map(str, files))}


def report(*messages, success=True):
    end = {"reason": "build-finished", "success": success}
    return "".join(json.dumps(msg) + "\n" for msg in (*messages, end))


class CargoCacheTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name).resolve()
        self.part = "mesh-linux-x64"
        self.root = self.base / "native" / self.part
        self.deps = self.root / "x86_64-unknown-linux-gnu/release/deps"
        self.deps.mkdir(parents=True)
        self.log = self.root.with_suffix(".1234.jsonl")
        self.current = self.pair("a")
        self.old = self.pair("b")
        self.product = self.deps.parent / "libstillfail_mesh.so"
        self.product.touch()
        self.messages = [artifact(*self.current), artifact(self.product, fresh=False)]

    def pair(self, tag, directory=None, name="iroh"):
        paths = [(directory or self.deps) / f"lib{name}-{tag * 16}.{ext}" for ext in ("rlib", "rmeta")]
        for path in paths:
            path.touch()
        return paths

    def apply(self, data):
        self.log.write_text(data)
        trim(self.base, self.part)

    def unit_dir(self, path, files=("x",)):
        path.mkdir(parents=True)
        for name in files:
            (path / name).touch()
        return path

    def test_keep_all_live_hashes_and_other_outputs(self):
        second = self.pair("c")
        host = self.root / "release/deps"
        host.mkdir(parents=True)
        host_pair = self.pair("e", host)
        macro = host / "libderive-0123456789abcdef.so"
        macro.touch()
        script = self.unit_dir(self.root / "release/build/ring-1111111111111111", ["build-script-build"])
        out = self.unit_dir(self.root / "release/build/ring-2222222222222222/out", ["libring_core.a"])
        fingerprint = self.unit_dir(self.root / "release/.fingerprint/ring-2222222222222222")
        unpaired = self.deps / "libiroh-0123456789abcdef.rlib"
        unpaired.touch()
        other = self.deps / "libiroh-not-a-hash.rlib"
        other.touch()
        lock = self.root / "release/.cargo-lock"
        lock.touch()
        self.apply(report(*self.messages, artifact(second[0], fresh=False), artifact(*host_pair), artifact(macro),
                          artifact(script / "build-script-build"), {"reason": "build-script-executed", "out_dir": str(out)},
                          {"reason": "compiler-message"}))
        for path in self.old:
            self.assertFalse(path.exists())
        for path in [*self.current, *second, *host_pair, macro, script, out / "libring_core.a", fingerprint, unpaired,
                     other, lock, self.product]:
            self.assertTrue(path.exists(), path)

    def test_drop_every_unit_the_build_did_not_use(self):
        # (Cargo's units of an earlier graph: a crate gone from it, an old proc macro, an old build script's directory
        # and its output, old fingerprints, an old dep-info and the Windows outputs of an old binary unit)
        removed = self.pair("d", name="gone")
        host = self.root / "release/deps"
        host.mkdir(parents=True)
        macro = host / "libderive-3333333333333333.so"
        macro.touch()
        old_macro = host / "libderive-4444444444444444.so"
        old_macro.touch()
        build = self.unit_dir(self.root / "release/build/ring-5555555555555555/out").parent
        script = self.unit_dir(self.root / "release/build/ring-6666666666666666", ["build-script-build"])
        fingerprints = [self.unit_dir(self.root / f"{p}/.fingerprint/iroh-{'b' * 16}")
                        for p in ["x86_64-unknown-linux-gnu/release", "release"]]
        win = self.root / "x86_64-pc-windows-gnu/release-client/deps"
        win.mkdir(parents=True)
        win_old = [win / f"tool-{'7' * 16}.{ext}" for ext in ("exe", "dll", "dll.a", "lib", "pdb", "d")]
        for path in win_old:
            path.touch()
        dep_info = self.deps / f"iroh-{'b' * 16}.d"
        dep_info.touch()
        # (not a profile directory Cargo builds into here: left alone)
        other_profile = self.root / "debug/deps"
        other_profile.mkdir(parents=True)
        elsewhere = self.pair("8", other_profile)
        self.apply(report(*self.messages, artifact(macro), artifact(script / "build-script-build")))
        for path in [*self.old, *removed, old_macro, build, *fingerprints, *win_old, dep_info]:
            self.assertFalse(path.exists(), path)
        for path in [*self.current, macro, script, *elsewhere, self.product]:
            self.assertTrue(path.exists(), path)

    def test_clean_target_loses_nothing(self):
        self.old[0].unlink()
        self.old[1].unlink()
        script = self.unit_dir(self.root / "release/build/ring-1111111111111111", ["build-script-build"])
        out = self.unit_dir(self.root / "release/build/ring-2222222222222222/out")
        fingerprints = [self.unit_dir(self.root / f"release/.fingerprint/ring-{h * 16}") for h in "12"]
        fingerprints.append(self.unit_dir(self.deps.parent / f".fingerprint/iroh-{'a' * 16}"))
        files = lambda: sorted(p for p in self.base.rglob("*") if p.suffix != ".jsonl")
        before = files()
        self.apply(report(*self.messages, artifact(script / "build-script-build"),
                          {"reason": "build-script-executed", "out_dir": str(out)}))
        self.assertEqual(files(), before)

    def test_shell_targets_and_the_client_profile(self):
        for part, profile in [("shell-station", "release"), ("shell", "release-client"), *((p, "release") for p in APPLE_PARTS), *((p, "release") for p in MAC_EXTRA_PARTS)]:
            with self.subTest(part=part):
                root = self.base / "native" / part
                deps = root / f"aarch64-linux-android/{profile}/deps"
                deps.mkdir(parents=True)
                current, old = self.pair("a", deps), self.pair("9", deps)
                product = deps.parent / ("stillfail-rescue" if part.startswith("rescue-") else "libstillfail_mesh.dylib" if part.startswith("mesh-") else "libstillfail_shell.a")
                product.touch()
                root.with_suffix(".1.jsonl").write_text(report(artifact(*current), artifact(product)))
                trim(self.base, part)
                self.assertTrue(all(p.exists() for p in [*current, product]))
                self.assertFalse(any(p.exists() for p in old))

    def test_no_decision_on_incomplete_or_failed_runs(self):
        valid = report(*self.messages)
        for data in ["", report(), valid[:-1], valid[:-20], "bad\n" + valid, report(*self.messages, success=False),
                     report(self.messages[0]), report(*self.messages, {}), report(*self.messages, artifact()),
                     report(*self.messages, artifact(self.base / "missing")),
                     # (a product alone names no unit: nothing to keep, so nothing is known)
                     report(artifact(self.product)), report(*self.messages, {"reason": "build-plan"})]:
            with self.subTest(data=data):
                self.apply(data)
                self.assertTrue(all(p.exists() for p in self.old))
        self.root.with_suffix(".other.jsonl").write_text(valid)
        self.apply(valid)
        self.assertTrue(all(p.exists() for p in self.old))

    def test_no_escape_or_partial_plan(self):
        outside = self.base / "external"
        outside.touch()
        self.apply(report(*self.messages, artifact(outside)))
        self.assertTrue(all(p.exists() for p in self.old))
        self.old[1].unlink()
        self.old[1].symlink_to(outside)
        self.apply(report(*self.messages))
        self.assertTrue(self.old[0].exists())
        self.assertTrue(self.old[1].is_symlink())
        self.assertTrue(outside.exists())
        self.old[1].unlink()
        self.old[1].touch()
        linked = self.root / "release"
        linked.symlink_to(self.base / "external-dir", target_is_directory=True)
        (self.base / "external-dir/deps").mkdir(parents=True)
        far = self.pair("f", self.base / "external-dir/deps")
        self.apply(report(*self.messages))
        self.assertTrue(all(p.exists() for p in far))
        self.assertTrue(all(p.exists() for p in self.old))
        with self.assertRaises(ValueError):
            trim(self.base, "../external")

    def test_cli_skips_missing_target_or_invalid_part(self):
        self.log.write_text(report(*self.messages))
        script = Path(__file__).with_name("cargo_cache.py")
        for env, part in [({}, self.part), ({"CARGO_TARGET_DIR": str(self.base)}, "../external")]:
            with self.subTest(part=part):
                result = subprocess.run([sys.executable, script, part], env=env, capture_output=True, text=True)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn("skipped", result.stderr)
                self.assertTrue(all(p.exists() for p in [*self.old, *self.current, self.product, self.log]))

    def test_both_writers_trim_before_cleanup_only_on_success(self):
        for filename in ["native-cargo-cache.yml", "pipeline.yml"]:
            pipeline = filename == "pipeline.yml"
            text = workflow_job(filename, "natives-build-linux" if pipeline else "warm")
            self.assertEqual(text.count('STILLFAIL_CARGO_REPORT: "1"'), 1)
            unpack_at = text.index("python3 .github/cargo_cache.py unpack")
            self.assertLess(unpack_at, text.index("python3 .github/cargo_mtime.py restore"))
            calls = [
                line for line in text.splitlines()
                if re.search(r"python3 \.github/cargo_cache\.py (?!pack\b|unpack\b)", line)
            ]
            self.assertEqual(len(calls), 3)
            for part, call in zip(["shell-station shell", "mesh-", "rescue-"], calls):
                self.assertIn("cargo_cache.py " + part, call)
                if pipeline:
                    self.assertIn('if [ "${{ steps.build.outcome }}" = success ]; then', call)
                find_at = text.index('find "$d"', text.index(call))
                pack_at = text.index("python3 .github/cargo_cache.py pack", find_at)
                save_at = text.index("actions/cache/save", find_at)
                self.assertLess(find_at, pack_at)
                self.assertLess(pack_at, save_at)

    def test_pack_and_unpack_roundtrip_sorted_and_idempotent(self):
        meta = self.deps / f"libiroh-{'a' * 16}.rmeta"
        rlib = self.deps / f"libiroh-{'a' * 16}.rlib"
        payload = b"RMETA-PAYLOAD-" * 4096
        meta.write_bytes(payload)
        rlib.write_bytes(b"ELF-HEADER" + payload + b"OBJ-TAIL")
        script = self.root / "release/build/ring-1111111111111111/build-script-build"
        script.parent.mkdir(parents=True)
        script.write_bytes(b"#!/bin/sh\necho ok\n")
        os.chmod(script, 0o755)
        empty_dir = self.root / "release/build/ring-1111111111111111/out"
        empty_dir.mkdir(parents=True)
        mtimes = self.root / cargo_mtime.NAME
        mtimes.write_text('{"v":1,"files":{}}')
        link = self.deps / "libiroh-alias.rlib"
        link.symlink_to(rlib.name)
        mtime_ns = 1_700_000_000_000_000_000
        os.utime(rlib, ns=(mtime_ns, mtime_ns))

        # Verify sorted adjacency: .rlib sits immediately before .rmeta in the stream.
        entries = cargo_cache.collect_entries(self.root, include_empty_dirs=True)
        rlib_rel = rlib.relative_to(self.root).as_posix()
        meta_rel = meta.relative_to(self.root).as_posix()
        self.assertEqual(entries.index(meta_rel), entries.index(rlib_rel) + 1)
        self.assertIn(empty_dir.relative_to(self.root).as_posix(), entries)

        pack(self.base, self.part)
        archive = self.root / ARCHIVE
        self.assertEqual(sorted(p.name for p in self.root.iterdir()), [ARCHIVE])
        self.assertGreater(archive.stat().st_size, 0)
        # No stray temp files left next to the target directory.
        self.assertEqual([p.name for p in self.root.parent.iterdir() if p.name.endswith(".tmp")], [])

        # Packing an already-packed directory is a no-op (never tars a tar).
        before_bytes = archive.read_bytes()
        pack(self.base, self.part)
        self.assertEqual(archive.read_bytes(), before_bytes)

        unpack(self.base, self.part)
        self.assertFalse(archive.exists())
        self.assertEqual(rlib.read_bytes(), b"ELF-HEADER" + payload + b"OBJ-TAIL")
        self.assertEqual(meta.read_bytes(), payload)
        self.assertEqual(int(rlib.stat().st_mtime), mtime_ns // 10**9)
        self.assertTrue(os.access(script, os.X_OK))
        self.assertTrue(link.is_symlink())
        self.assertEqual(os.readlink(link), rlib.name)
        self.assertEqual(mtimes.read_text(), '{"v":1,"files":{}}')
        if cargo_cache.tar_no_recurse_flag(cargo_cache.find_tar()) is not None:
            self.assertTrue(empty_dir.is_dir())

        # Unpacking a raw v3 directory without archive is a no-op.
        unpack(self.base, self.part)
        self.assertTrue(rlib.exists())
        self.assertTrue(meta.exists())

    def test_pack_and_unpack_fail_open(self):
        archive = self.root / ARCHIVE
        # Missing zstd on pack leaves raw dir untouched.
        with mock.patch("cargo_cache.shutil.which", return_value=None):
            pack(self.base, self.part)
        self.assertFalse(archive.exists())
        self.assertTrue(self.product.exists())

        # Corrupt archive on unpack clears the target directory for a clean cold build.
        archive.write_bytes(b"not-a-valid-zstd-stream")
        unpack(self.base, self.part)
        self.assertEqual(list(self.root.iterdir()), [])

        # Empty archive on unpack also clears cleanly.
        (self.root / "stale").write_text("x")
        archive.write_bytes(b"")
        unpack(self.base, self.part)
        self.assertEqual(list(self.root.iterdir()), [])

        # Missing zstd on unpack removes the archive.
        archive.write_bytes(b"data")
        with mock.patch("cargo_cache.shutil.which", return_value=None):
            unpack(self.base, self.part)
        self.assertEqual(list(self.root.iterdir()), [])

        # Symlinked archive is removed without touching its target.
        outside = self.base / "outside.tar.zst"
        outside.write_bytes(b"keep-me")
        archive.symlink_to(outside)
        unpack(self.base, self.part)
        self.assertFalse(archive.exists())
        self.assertTrue(outside.exists())

        # Missing or invalid part errors / skips safely.
        pack(self.base, "rescue-linux-x64")
        unpack(self.base, "rescue-linux-x64")
        with self.assertRaises(ValueError):
            pack(self.base, "../external")
        with self.assertRaises(ValueError):
            unpack(self.base, "../external")

    def test_pack_failure_keeps_raw_dir_and_cleans_tmp(self):
        fake_bin = self.base / "fake_bin"
        fake_bin.mkdir()
        bad_zstd = fake_bin / "zstd"
        bad_zstd.write_text("#!/bin/sh\nexit 1\n")
        os.chmod(bad_zstd, 0o755)
        with mock.patch.dict(os.environ, {"PATH": f"{fake_bin}{os.pathsep}{os.environ.get('PATH', '')}"}):
            pack(self.base, self.part)
        self.assertFalse((self.root / ARCHIVE).exists())
        self.assertTrue(self.product.exists())
        self.assertEqual([p.name for p in self.root.parent.iterdir() if p.name.endswith(".tmp")], [])

    def test_part_regex_stays_in_sync_across_cache_mtime_and_native_ts(self):
        native_ts = (Path(__file__).parent.parent / "scripts/native.ts").read_text()
        self.assertEqual(cargo_cache.PART.pattern, cargo_mtime.PART.pattern)
        self.assertIn(f"!/^({cargo_cache.PART.pattern})$/.test(basename(target))", native_ts)
        for part in (*APPLE_PARTS, *MAC_EXTRA_PARTS, "shell", "shell-station", "mesh-linux-x64", "rescue-win32-arm64"):
            self.assertIsNotNone(cargo_cache.PART.fullmatch(part), part)
            self.assertIsNotNone(cargo_mtime.PART.fullmatch(part), part)
        for bad in ("shell-apple", "shell-apple-linux-x64", "mesh-ios-arm64", "rescue-darwin-x64"):
            self.assertIsNone(cargo_cache.PART.fullmatch(bad), bad)
        station_block = native_ts.split('"shell-apple-station": {', 1)[1].split("helper: {", 1)[0]
        self.assertIn("const fd = cargoReport(target);", station_block)
        self.assertIn('args.splice(1, 0, "--message-format=json-render-diagnostics");', station_block)
        self.assertIn("if (fd !== undefined) closeSync(fd);", station_block)

    def test_apple_shell_writers_stay_in_sync(self):
        shell_prefix = "native-shell-cargo-v4-${{ matrix.target }}-${{ env.RUST_TOOLCHAIN }}-"
        shell_key = shell_prefix + "${{ hashFiles('client/Cargo.lock', 'vendor/**', 'libs/mesh-transport/**') }}"
        station_prefix = "native-shell-cargo-v4-darwin-arm64-station-${{ env.RUST_TOOLCHAIN }}-"
        station_key = station_prefix + "${{ hashFiles('client/Cargo.lock', 'vendor/**', 'libs/mesh-transport/**') }}"
        mesh_prefix = "native-mesh-cargo-v4-${{ matrix.target }}-${{ env.RUST_TOOLCHAIN }}-"
        mesh_key = mesh_prefix + "${{ hashFiles('station/native/mesh/Cargo.lock', 'vendor/**', 'libs/mesh-transport/**') }}"
        rescue_prefix = "native-rescue-cargo-v5-${{ matrix.target }}-${{ env.RUST_TOOLCHAIN }}-"
        rescue_key = rescue_prefix + "${{ hashFiles('station/native/rescue/Cargo.lock', 'vendor/**') }}"
        for filename, job in [("native-cargo-cache.yml", "warm-mac"), ("pipeline.yml", "natives-mac"),
                              ("main-natives-linux.yml", "publish-mac")]:
            with self.subTest(job=job):
                body = workflow_job(filename, job)
                warm = job == "warm-mac"
                part = "${{ env.CACHE_PART }}" if warm else "${{ matrix.cache_part }}"
                for key, prefix in [(shell_key, shell_prefix), (mesh_key, mesh_prefix), (rescue_key, rescue_prefix)]:
                    self.assertEqual(body.count("path: ${{ runner.temp }}/target/native/" + part + "\n          key: " + key), 2)
                    self.assertIn(
                        "restore-keys: |\n            "
                        + prefix
                        + "\n            "
                        + older(prefix)
                        + "\n            native-mac-cargo-v1-"
                        + part
                        + "-",
                        body,
                    )
                pos = 0
                tokens = ['RUST_TOOLCHAIN="$(rustc --version', 'echo "RUST_TOOLCHAIN=$RUST_TOOLCHAIN"',
                          "key: " + shell_key, "key: " + mesh_key, "key: " + rescue_key,
                          "cache-matched-key != ''", "cargo_cache.py unpack", "cargo_mtime.py restore",
                          'STILLFAIL_CARGO_REPORT: "1"', 'node scripts/native.ts build "$PART" "$TARGET"' if warm else "node scripts/native.ts ensure",
                          'cargo_mtime.py record "$CACHE_PART"', 'cargo_cache.py "$CACHE_PART"',
                          "libstillfail_shell*", "stillfail_shell*",
                          'cargo_cache.py pack "$CACHE_PART"', "actions/cache/save@v6"]
                for token in tokens:
                    pos = body.index(token, pos) + len(token)
                for clean_tok in ("libstillfail_mesh*", "stillfail_mesh*", "stillfail-rescue*", "-name incremental"):
                    self.assertIn(clean_tok, body)
                self.assertIn("github.ref == 'refs/heads/main'", body)
                if warm:
                    self.assertEqual(body.count("path: ${{ runner.temp }}/target/native/shell-apple-station\n          key: " + station_key), 2)
                    self.assertIn("native-cargo-reg-v3-${{ matrix.family }}-mac-${{ hashFiles(matrix.lockfile) }}", body)
                    self.assertIn("restore-keys: native-cargo-reg-v3-${{ matrix.family }}-mac-", body)
                    for sparse in (".github", "scripts", "client", "libs/mesh-transport", "station/native/mesh", "station/native/rescue", "vendor"):
                        self.assertIn("            " + sparse + "\n", body)
                    self.assertIn("CACHE_PART: ${{ matrix.cache_part }}", body)
                    self.assertIn("if: matrix.part == 'shell-apple' && steps.apple-shell.outputs.cache-hit != 'true'\n        uses: actions/cache/save@v6", body)
                    self.assertIn("if: matrix.part == 'shell-apple-station' && steps.apple-shell-station.outputs.cache-hit != 'true'\n        uses: actions/cache/save@v6", body)
                    self.assertIn("if: matrix.family == 'mesh' && steps.apple-mesh.outputs.cache-hit != 'true'\n        uses: actions/cache/save@v6", body)
                    self.assertIn("if: matrix.family == 'rescue' && steps.apple-rescue.outputs.cache-hit != 'true'\n        uses: actions/cache/save@v6", body)
                else:
                    for fam_tok, save_key in [
                        ("trim-apple-shell", shell_key),
                        ("trim-apple-mesh", mesh_key),
                        ("trim-apple-rescue", rescue_key),
                    ]:
                        idx = body.index(f"id: {fam_tok}\n")
                        save_idx = body.index("key: " + save_key, idx)
                        self.assertLess(body.index('cargo_mtime.py record "$CACHE_PART"', idx), body.index('cargo_cache.py pack "$CACHE_PART"', idx))
                        self.assertLess(body.index('cargo_cache.py pack "$CACHE_PART"', idx), save_idx)
                    self.assertIn("if: runner.environment != 'self-hosted' && matrix.cache_part != ''", body)
                    self.assertIn("matrix.family == 'client' && matrix.cache_part != '' && steps.build.outcome == 'success' && steps.apple-shell.outputs.cache-hit != 'true'", body)
                    self.assertIn("matrix.family == 'mesh' && matrix.cache_part != '' && steps.build.outcome == 'success' && steps.apple-mesh.outputs.cache-hit != 'true'", body)
                    self.assertIn("matrix.family == 'rescue' && matrix.cache_part != '' && steps.build.outcome == 'success' && steps.apple-rescue.outputs.cache-hit != 'true'", body)
                    self.assertIn('[ "$left" -ge 25 ]', body)
                    self.assertIn("steps.build.outcome == 'failure'", body)
                    self.assertNotIn("id: native-mac-cargo", body)

        for filename, job in [("pipeline.yml", "natives-mac-shell-station"),
                              ("main-natives-linux.yml", "publish-mac-shell-station")]:
            with self.subTest(job=job):
                body = workflow_job(filename, job)
                self.assertEqual(body.count("path: ${{ runner.temp }}/target/native/shell-apple-station\n          key: " + station_key), 2)
                self.assertNotIn("shell-apple-darwin-arm64", body)
                self.assertIn(
                    "restore-keys: |\n            "
                    + station_prefix
                    + "\n            "
                    + older(station_prefix)
                    + "\n            native-mac-cargo-v1-shell-apple-station-",
                    body,
                )
                self.assertIn('STILLFAIL_CARGO_REPORT: "1"', body)
                self.assertIn("JOB_END - 45", body)
                pos = 0
                for token in ['RUST_TOOLCHAIN="$(rustc --version', "key: " + station_key,
                              "cargo_cache.py unpack shell-apple-station",
                              "cargo_mtime.py restore shell-apple-station",
                              "node scripts/native.ts ensure",
                              "cargo_mtime.py record shell-apple-station",
                              "cargo_cache.py shell-apple-station",
                              "cargo_cache.py pack shell-apple-station",
                              "key: " + station_key,
                              "key: native-mac-cargo-v1-shell-apple-station-${{ github.run_id }}-${{ github.run_attempt }}"]:
                    pos = body.index(token, pos) + len(token)

        reader = workflow_job("pipeline.yml", "natives-mac-reader")
        self.assertIn("needs: plan", reader)
        self.assertIn("native-cargo-reg-v3-client-mac-${{ hashFiles('client/Cargo.lock') }}", reader)
        self.assertIn("key: " + shell_key.replace("${{ matrix.target }}", "darwin-arm64"), reader)
        self.assertNotIn("actions/cache/save@v6", reader)
        self.assertLess(reader.index("cargo_cache.py unpack shell-apple-darwin-arm64"), reader.index("cargo_mtime.py restore shell-apple-darwin-arm64"))
        self.assertLess(reader.index("cargo_mtime.py restore shell-apple-darwin-arm64"), reader.index("Get or build the Mac's reader"))

    def test_launcher_windows_cache_warming_stays_in_sync(self):
        # pipeline.yml's launcher-windows restores in the queue what native-cargo-cache.yml's warm-launcher-windows
        # saves on main: any drift in key, paths, line endings or test profile makes every queue run a cold build.
        root = Path(__file__).parent
        workflows = root / "workflows"

        def job(filename, name):
            text = (workflows / filename).read_text()
            start = text.index("\n  " + name + ":\n")
            rest = text[start + 1:]
            ends = [i for i in (rest.find("\n  " + c) for c in "abcdefghijklmnopqrstuvwxyz#") if i > 0]
            return text, rest[:min(ends)] if ends else rest

        key = ('k="$({ rustc -vV; echo "test-debug=0;mtimes=1"; cat station/native/screen/Cargo.toml '
               'station/native/screen/Cargo.lock; }'
               ' | sha256sum | cut -c1-32)"')
        paths = ("          path: |\n            ~/.cargo/registry\n            ~/.cargo/git\n"
                 "            station/native/screen/target\n"
                 "          key: ${{ steps.cargo-key.outputs.key }}\n")
        _, test = job("pipeline.yml", "launcher-windows")
        cache, warm = job("native-cargo-cache.yml", "warm-launcher-windows")
        for name, body in [("launcher-windows", test), ("warm-launcher-windows", warm)]:
            with self.subTest(job=name):
                self.assertEqual(body.count(key), 1)
                self.assertIn('echo "key=launcher-windows-$k" >> "$GITHUB_OUTPUT"', body)
                self.assertIn("CARGO_PROFILE_TEST_DEBUG: '0'", body)
                self.assertLess(body.index("git config --global core.autocrlf false"), body.index("actions/checkout@v7"))
                self.assertGreaterEqual(body.count(paths), 2)
                self.assertLess(
                    body.index('"$PY" .github/cargo_mtime.py crate-restore station/native/screen/target'),
                    body.index("--manifest-path station/native/screen/Cargo.toml --locked"),
                )
                self.assertIn('for py in python3 python; do', body)
                self.assertLess(body.index("cargo fetch --locked --manifest-path station/native/screen/Cargo.toml"),
                                body.index("--manifest-path station/native/screen/Cargo.toml --locked"))
        self.assertIn("if: github.event_name != 'merge_group' && github.ref != 'refs/heads/main'", test)
        self.assertIn("if: github.event_name == 'merge_group' || github.ref == 'refs/heads/main'", test)
        self.assertIn('if [ "${CACHE_HIT:-}" = "true" ]; then\n            offline=(--offline)', test)
        self.assertIn("${offline[@]+\"${offline[@]}\"}", test)
        for sparse in [".github", "station/native/screen"]:
            self.assertIn("            " + sparse + "\n", warm)
        self.assertIn("--message-format=json-render-diagnostics", warm)
        self.assertLess(
            warm.index("--manifest-path station/native/screen/Cargo.toml --locked --message-format=json-render-diagnostics"),
            warm.index('"$PY" .github/cargo_mtime.py crate-record station/native/screen/target'),
        )
        self.assertIn("actions/cache/save@v6", warm)
        self.assertNotIn("STILLFAIL_CARGO_REPORT", warm)
        push = cache[cache.index("  push:\n"):cache.index("  schedule:\n")]
        for name in ["Cargo.toml", "Cargo.lock"]:
            self.assertIn(f"'station/native/screen/{name}'", push)
        screen = (root.parent / "station/native/screen/Cargo.toml").read_text()
        profile = screen[screen.index("[profile.dev.package.opus-rs]\n"):].split("\n\n")[0]
        self.assertIn("\nopt-level = 3", profile)


class CargoMtimeTest(unittest.TestCase):
    OLD = 1_700_000_000_123_456_789

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = Path(tmp.name).resolve() / "repo"
        self.native = Path(tmp.name).resolve() / "target" / "native"
        self.part = "mesh-linux-x64"
        self.root = self.native / self.part
        self.files = {
            "vendor/noq-udp/Cargo.toml": "[package]\n",
            "vendor/noq-udp/src/lib.rs": "pub fn a() {}\n",
            "libs/mesh-transport/src/lib.rs": "pub fn b() {}\n",
            # (read through #[path] from another crate: found by the rustc dep-info alone)
            "client/shell/src/mesh.rs": "pub fn c() {}\n",
            "client/shell/src/unread.rs": "pub fn d() {}\n",
        }
        for rel, text in self.files.items():
            path = self.repo / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text)
            os.utime(path, ns=(self.OLD, self.OLD))
        # (a hook's GIT_DIR / GIT_INDEX_FILE would point these at the outer repository)
        clean = mock.patch.dict(os.environ, {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}, clear=True)
        clean.start()
        self.addCleanup(clean.stop)
        subprocess.run(["git", "init", "-q", str(self.repo)], check=True)
        subprocess.run(["git", "-C", str(self.repo), "add", "-A"], check=True)
        deps = self.root / "x86_64-unknown-linux-gnu/release/deps"
        deps.mkdir(parents=True)
        (deps / "stillfail_mesh-0123.d").write_text(f"{deps}/libstillfail_mesh.rlib: {self.repo}/client/shell/src/mesh.rs /usr/lib/x.rs\n")
        package = {"reason": "compiler-artifact", "fresh": False, "filenames": [],
                   "package_id": f"path+file://{self.repo}/vendor/noq-udp#1.3.0",
                   "manifest_path": f"{self.repo}/vendor/noq-udp/Cargo.toml"}
        registry = {"reason": "compiler-artifact", "fresh": True, "filenames": [],
                    "package_id": "registry+https://github.com/rust-lang/crates.io-index#noq@1.3.0",
                    "manifest_path": "/home/x/.cargo/registry/src/noq-1.3.0/Cargo.toml"}
        self.report = self.native / f"{self.part}.1234.jsonl"
        self.report.write_text(report(package, registry, {"reason": "compiler-message"}))

    def checkout(self):
        for rel in self.files:
            os.utime(self.repo / rel, ns=(self.OLD + 10**12, self.OLD + 10**12))

    def mtime(self, rel):
        return (self.repo / rel).stat().st_mtime_ns

    def manifest(self):
        return json.loads((self.root / cargo_mtime.NAME).read_text())

    def test_record_then_restore_unchanged_sources(self):
        cargo_mtime.record(self.repo, self.root, self.report)
        files = self.manifest()["files"]
        self.assertEqual(sorted(files), ["client/shell/src/mesh.rs", "vendor/noq-udp/Cargo.toml", "vendor/noq-udp/src/lib.rs"])
        self.checkout()
        self.assertEqual(cargo_mtime.restore(self.repo, self.root), (3, 0))
        for rel in files:
            self.assertEqual(self.mtime(rel), self.OLD, rel)
        # (no build read it: Cargo's own judgement stays)
        self.assertEqual(self.mtime("client/shell/src/unread.rs"), self.OLD + 10**12)

    def test_one_changed_byte_keeps_the_checkout_time(self):
        cargo_mtime.record(self.repo, self.root, self.report)
        self.checkout()
        changed = self.repo / "vendor/noq-udp/src/lib.rs"
        changed.write_text("pub fn A() {}\n")
        os.utime(changed, ns=(self.OLD + 10**12, self.OLD + 10**12))
        self.assertEqual(cargo_mtime.restore(self.repo, self.root), (2, 1))
        self.assertEqual(self.mtime("vendor/noq-udp/src/lib.rs"), self.OLD + 10**12)
        self.assertEqual(self.mtime("vendor/noq-udp/Cargo.toml"), self.OLD)

    def test_escaping_absolute_and_symlinked_entries_are_never_touched(self):
        outside = self.repo.parent / "outside.rs"
        outside.write_text("x")
        os.utime(outside, ns=(self.OLD + 10**12, self.OLD + 10**12))
        (self.repo / "vendor/link.rs").symlink_to(outside)
        sha = cargo_mtime.digest(outside)
        self.root.mkdir(parents=True, exist_ok=True)
        for rel in ["../outside.rs", str(outside), "vendor/link.rs", "vendor/./link.rs", "vendor\\link.rs", ""]:
            with self.subTest(rel=rel):
                (self.root / cargo_mtime.NAME).write_text(json.dumps({"v": 1, "files": {rel: [sha, self.OLD]}}))
                self.assertEqual(cargo_mtime.restore(self.repo, self.root), (0, 1))
                self.assertEqual(outside.stat().st_mtime_ns, self.OLD + 10**12)

    def test_bad_or_missing_manifest_changes_nothing(self):
        cargo_mtime.record(self.repo, self.root, self.report)
        good = self.manifest()
        self.checkout()
        first = next(iter(good["files"].values()))
        bad_last = dict(good["files"], **{"zzz": [first[0], -1]})
        for data in ["", "{", "[]", json.dumps({"v": 2, "files": good["files"]}), json.dumps({"v": 1, "files": []}),
                     json.dumps({"v": 1, "files": bad_last}), json.dumps({"v": 1, "files": dict(good["files"], zzz=["x" * 64, 1])}),
                     json.dumps({"v": 1, "files": dict(good["files"], zzz=[first[0], 1.5])})]:
            with self.subTest(data=data[:40]):
                (self.root / cargo_mtime.NAME).write_text(data)
                with self.assertRaises((ValueError, TypeError)):
                    cargo_mtime.restore(self.repo, self.root)
                for rel in self.files:
                    self.assertEqual(self.mtime(rel), self.OLD + 10**12, rel)
        (self.root / cargo_mtime.NAME).unlink()
        with self.assertRaises(OSError):
            cargo_mtime.restore(self.repo, self.root)

    def test_record_needs_a_successful_build(self):
        self.report.write_text(report(success=False))
        with self.assertRaises(ValueError):
            cargo_mtime.record(self.repo, self.root, self.report)
        self.assertFalse((self.root / cargo_mtime.NAME).exists())

    def test_apple_parts_record_and_restore(self):
        script = Path(__file__).with_name("cargo_mtime.py")
        env = dict(os.environ, CARGO_TARGET_DIR=str(self.native.parent))
        for part in (*APPLE_PARTS, *MAC_EXTRA_PARTS):
            with self.subTest(part=part):
                root = self.native / part
                root.mkdir()
                (self.native / f"{part}.1234.jsonl").write_bytes(self.report.read_bytes())
                for mode in ("record", "restore"):
                    if mode == "restore":
                        self.checkout()
                    result = subprocess.run([sys.executable, script, mode, part], cwd=self.repo, env=env,
                                            check=True, capture_output=True, text=True)
                    self.assertNotIn("skipped", result.stderr)
                self.assertEqual(self.mtime("vendor/noq-udp/src/lib.rs"), self.OLD)

    def test_crate_record_and_restore_via_cli(self):
        script = Path(__file__).with_name("cargo_mtime.py")
        crate_target = self.repo / "crate" / "target"
        crate_target.mkdir(parents=True)
        (crate_target / "debug").mkdir()
        (crate_target / "debug" / "x.d").write_text(f"out: {self.repo}/client/shell/src/mesh.rs /usr/lib/y.rs\n")
        report_file = self.native.parent / "crate.jsonl"
        report_file.write_bytes(self.report.read_bytes())
        env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        res = subprocess.run([sys.executable, script, "crate-record", str(crate_target), str(report_file)],
                             cwd=self.repo, env=env, check=True, capture_output=True, text=True)
        self.assertIn("recorded 3 source mtimes", res.stdout)
        self.assertNotIn("skipped", res.stderr)
        self.checkout()
        res = subprocess.run([sys.executable, script, "crate-restore", str(crate_target)],
                             cwd=self.repo, env=env, check=True, capture_output=True, text=True)
        self.assertIn("restored 3 source mtimes, 0 changed", res.stdout)
        self.assertNotIn("skipped", res.stderr)
        self.assertEqual(self.mtime("vendor/noq-udp/src/lib.rs"), self.OLD)
        self.assertEqual(self.mtime("client/shell/src/mesh.rs"), self.OLD)
        self.assertEqual(self.mtime("client/shell/src/unread.rs"), self.OLD + 10**12)
        # Missing manifest fails closed (keeps checkout time and exits 0).
        (crate_target / cargo_mtime.NAME).unlink()
        self.checkout()
        res = subprocess.run([sys.executable, script, "crate-restore", str(crate_target)],
                             cwd=self.repo, env=env, check=True, capture_output=True, text=True)
        self.assertIn("skipped", res.stderr)
        self.assertEqual(self.mtime("vendor/noq-udp/src/lib.rs"), self.OLD + 10**12)

    def test_record_resolves_non_canonical_dep_and_manifest_paths(self):
        alias_root = self.repo.parent / "repo-link"
        alias_root.symlink_to(self.repo, target_is_directory=True)
        target = self.native / "alias-target"
        deps = target / "debug/deps"
        deps.mkdir(parents=True)
        (deps / "app.d").write_text(f"out: {alias_root}/client/shell/src/mesh.rs\n")
        pkg = {"reason": "compiler-artifact", "fresh": False, "filenames": [],
               "package_id": f"path+file://{alias_root}/vendor/noq-udp#1.3.0",
               "manifest_path": f"{alias_root}/vendor/noq-udp/Cargo.toml"}
        rep = self.native / "alias.jsonl"
        rep.write_text(report(pkg))
        self.assertEqual(cargo_mtime.record(self.repo, target, rep), 3)

    def test_restore_omits_follow_symlinks_when_unsupported(self):
        cargo_mtime.record(self.repo, self.root, self.report)
        self.checkout()
        with mock.patch("cargo_mtime.os.supports_follow_symlinks", set()):
            self.assertEqual(cargo_mtime.restore(self.repo, self.root), (3, 0))
        for rel in self.manifest()["files"]:
            self.assertEqual(self.mtime(rel), self.OLD, rel)

    def test_cli_fails_closed(self):
        script = Path(__file__).with_name("cargo_mtime.py")
        env = dict(os.environ, CARGO_TARGET_DIR=str(self.native.parent))
        for args in [["restore", self.part], ["restore", "../x"], ["record", "mesh-linux-x64"], ["bogus", self.part]]:
            with self.subTest(args=args):
                if args[0] == "record":
                    self.report.unlink()
                result = subprocess.run([sys.executable, script, *args], cwd=self.repo, env=env, capture_output=True, text=True)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn("skipped", result.stderr)
        for rel in self.files:
            self.assertEqual(self.mtime(rel), self.OLD, rel)

    def test_workflows_restore_before_build_and_record_before_cleanup(self):
        workflows = Path(__file__).parent / "workflows"
        for filename, build in [("pipeline.yml", "node scripts/native.ts ensure"), ("native-cargo-cache.yml", "node scripts/native.ts build"),
                                ("main-natives-linux.yml", "node scripts/native.ts ensure --publish")]:
            job = {"pipeline.yml": "natives-build-linux", "native-cargo-cache.yml": "warm", "main-natives-linux.yml": "publish"}[filename]
            text = workflow_job(filename, job)
            with self.subTest(workflow=filename):
                restores = [i for i in range(len(text)) if text.startswith("python3 .github/cargo_mtime.py restore", i)]
                self.assertTrue(restores)
                first_build = text.index(build)
                self.assertTrue(all(i < first_build for i in restores))
                for line in [l for l in text.splitlines() if re.search(r"python3 \.github/cargo_cache\.py (?!pack\b|unpack\b)", l)]:
                    part = line.split("python3 .github/cargo_cache.py ")[1].split(";")[0].strip()
                    at = text.index(line) + line.index("python3 .github/cargo_cache.py")
                    record = text.rfind("python3 .github/cargo_mtime.py record " + part, 0, at)
                    self.assertGreater(record, text.rfind(build, 0, at), line)
                    self.assertLess(at, text.index('find "$d"', at))
                unpack_at = text.index("python3 .github/cargo_cache.py unpack")
                self.assertLess(unpack_at, text.index("python3 .github/cargo_mtime.py restore"))

    def test_target_keys_stay_one_hash_of_lock_and_path_sources(self):
        # chk cache-prune (pion/tools/apptools/packages/chk/src/cache_prune.pion family_of) reads
        # native-<part>-cargo-v<N>-<target>-<rust>-<one hash>: the sources go into the same hashFiles, never a second part.
        inputs = {
            "shell": "hashFiles('client/Cargo.lock', 'vendor/**', 'libs/mesh-transport/**')",
            "mesh": "hashFiles('station/native/mesh/Cargo.lock', 'vendor/**', 'libs/mesh-transport/**')",
            "rescue": "hashFiles('station/native/rescue/Cargo.lock', 'vendor/**')",
        }
        workflows = Path(__file__).parent / "workflows"
        seen = 0
        for filename in ["pipeline.yml", "native-cargo-cache.yml", "main-natives-linux.yml"]:
            for line in (workflows / filename).read_text().splitlines():
                for part, hashed in inputs.items():
                    head = f"native-{part}-cargo-{CARGO_CACHE[part]}-${{{{ matrix.target }}}}-${{{{ env.RUST_TOOLCHAIN }}}}-"
                    if "key: " + head not in line:
                        continue
                    seen += 1
                    with self.subTest(workflow=filename, line=line.strip()):
                        tail = line.split(head, 1)[1]
                        self.assertEqual(tail.count("${{"), 1)
                        self.assertTrue(tail.endswith("}}"))
                        self.assertIn(hashed, tail)
                        self.assertEqual(tail.count("hashFiles("), 1)
        self.assertGreaterEqual(seen, 15)

    def test_target_restores_fall_back_to_the_older_targets(self):
        # (v4 wraps the same target path in one sorted tar.zst: a v4 restore falls back to main's v3 directory, so the
        # first v4 save after it is a warm build packed as an archive, not a cold one)
        workflows = Path(__file__).parent / "workflows"
        for filename in ["pipeline.yml", "native-cargo-cache.yml", "main-natives-linux.yml", "pion-station.yml"]:
            lines = (workflows / filename).read_text().splitlines()
            for i, line in enumerate(lines):
                key = re.search(r"key: native-(shell|mesh|rescue)-cargo-v[45]-(.+?)-\$\{\{ env\.RUST_TOOLCHAIN \}\}-", line)
                if not key or "restore@" not in "".join(lines[max(0, i - 8):i]):
                    continue
                with self.subTest(workflow=filename, line=i + 1):
                    prefix = f"native-{key[1]}-cargo-{CARGO_CACHE[key[1]]}-{key[2]}-${{{{ env.RUST_TOOLCHAIN }}}}-"
                    self.assertEqual(lines[i + 1].strip(), "restore-keys: |")
                    self.assertEqual(lines[i + 2].strip(), prefix)
                    self.assertEqual(lines[i + 3].strip(), older(prefix))
                    if "/target/native/" in lines[i - 1]:
                        self.assertEqual(lines[i + 4].strip(), "native-mac-cargo-v1-" + lines[i - 1].split("/native/")[1] + "-")
            self.assertNotRegex("\n".join(l for l in lines if "key: " in l), r"key: native-(shell|mesh|rescue)-cargo-v[23]-")
        # pion-station.yml also unpacks a restored v4 mesh archive.
        gate = workflow_job("pion-station.yml", "gate-natives")
        self.assertIn("python3 .github/cargo_cache.py unpack mesh-linux-x64", gate)

    def test_registry_caches_keep_crates_not_their_sources(self):
        # Cargo unpacks registry/src again from registry/cache (the .crate files, with their mtimes) without a rebuild
        # or a download; without registry/cache it downloads every crate again. A path change is a new cache version,
        # so the key's v changes with it and no restore key names an older v.
        workflows = Path(__file__).parent / "workflows"
        seen = 0
        for filename in ["pipeline.yml", "native-cargo-cache.yml", "main-natives-linux.yml", "pion-station.yml", "stable.yml"]:
            text = (workflows / filename).read_text()
            self.assertNotIn("native-cargo-reg-v2-", text)
            self.assertNotIn("check-rust-", text)
            for block in re.findall(r"path: \|\n((?: +\S.*\n)+?) +key: native-cargo-reg-v3-", text):
                seen += 1
                with self.subTest(workflow=filename):
                    self.assertEqual(block.split(), ["~/.cargo/registry/index", "~/.cargo/registry/cache", "~/.cargo/git"])
            self.assertEqual(text.count("key: native-cargo-reg-v3-"), len(re.findall(r"path: \|\n(?: +\S.*\n)+? +key: native-cargo-reg-v3-", text)))
        self.assertGreaterEqual(seen, 20)

class NativeCargoCachePlanTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        text = workflow_job("native-cargo-cache.yml", "plan")
        match = re.search(r"python3 - <<'PY'\n(.*?)\n          PY", text, re.S)
        assert match is not None, "plan job inline Python script not found"
        cls.source = "\n".join(line[10:] if line.startswith(" " * 10) else line for line in match.group(1).splitlines()) + "\n"
        cls.ns = {}
        exec(compile(cls.source, "native-cargo-cache.yml:plan", "exec"), cls.ns)
        cls.all_slots = set(cls.ns["ALL_SLOTS"])

    def _completed(self, returncode=0, stdout="", stderr=""):
        return subprocess.CompletedProcess(["gh", "api"], returncode, stdout=stdout, stderr=stderr)

    def _run_plan(self, event_name, before="1" * 40, after="2" * 40, compare=None, toolchains=None):
        calls = []

        def fake_gh(endpoint, raw=False):
            calls.append((endpoint, raw))
            if raw:
                if toolchains is None:
                    return self._completed(returncode=1)
                ref = endpoint.split("ref=", 1)[1]
                val = toolchains.get(ref)
                if val is None:
                    return self._completed(returncode=1)
                return self._completed(returncode=0, stdout=val)
            return compare

        with mock.patch.dict(self.ns, {"gh_api": fake_gh}):
            return self.ns["plan_slots"](event_name, "AFK-surf/monoid", before, after), calls

    def test_schedule_and_dispatch_always_run_all_slots_without_api(self):
        for event in ("schedule", "workflow_dispatch"):
            with self.subTest(event=event):
                slots, calls = self._run_plan(event, before="", after="")
                self.assertEqual(slots, self.all_slots)
                self.assertEqual(calls, [])

    def test_push_paths_stay_covered_by_planner(self):
        wf = (Path(__file__).parent / "workflows/native-cargo-cache.yml").read_text()
        push_block = wf[wf.index("  push:\n"):wf.index("  schedule:\n")]
        patterns = re.findall(r"^\s*-\s*'([^']+)'\s*$", push_block, re.M)
        self.assertGreaterEqual(len(patterns), 13)
        for pat in patterns:
            with self.subTest(pattern=pat):
                sample = pat[:-2] + "probe.rs" if pat.endswith("/**") else pat
                slots = self.ns["slots_for_paths"]([sample])
                self.assertTrue(slots, f"pattern {pat!r} mapped to no slots")
                if pat == ".github/workflows/native-cargo-cache.yml":
                    self.assertEqual(slots, self.all_slots)

    def test_slot_gating_by_changed_paths(self):
        tc_same = {"1" * 40: 'const TOOLCHAIN = "1.95.0";\n', "2" * 40: 'const TOOLCHAIN = "1.95.0";\n'}
        tc_bump = {"1" * 40: 'const TOOLCHAIN = "1.95.0";\n', "2" * 40: 'const TOOLCHAIN = "1.96.0";\n'}
        cases = [
            (["client/Cargo.lock"], tc_same, {"shell", "warm_mac"}),
            (["client/Cargo.toml", "README.md"], tc_same, {"shell", "warm_mac"}),
            (["station/native/mesh/Cargo.lock", "station/native/mesh/src/lib.rs"], tc_same, {"mesh"}),
            (["station/native/mesh/Cargo.toml"], tc_same, {"mesh"}),
            (["station/native/rescue/Cargo.lock"], tc_same, {"rescue"}),
            (["station/native/rescue/Cargo.toml"], tc_same, {"rescue"}),
            (["libs/mesh-transport/src/lib.rs"], tc_same, {"shell", "mesh", "warm_mac"}),
            (["vendor/noq-udp/src/lib.rs"], tc_same, {"shell", "mesh", "rescue", "warm_mac"}),
            (["vendor/PermissionFlow/foo.swift"], tc_same, {"shell", "mesh", "rescue", "warm_mac"}),
            (["station/native/screen/Cargo.lock"], tc_same, {"launcher_windows"}),
            (["station/native/screen/Cargo.toml"], tc_same, {"launcher_windows"}),
            ([".github/actions/setup-native-linux/action.yml"], tc_same, {"shell", "mesh", "rescue"}),
            (["scripts/native.ts"], tc_same, set()),
            (["scripts/native.ts", "station/native/screen/Cargo.toml"], tc_same, {"launcher_windows"}),
            (["scripts/native.ts"], tc_bump, {"shell", "mesh", "rescue", "warm_mac"}),
            (["scripts/native.ts"], None, {"shell", "mesh", "rescue", "warm_mac"}),
            (["scripts/native.ts"], {"1" * 40: "no pin\n", "2" * 40: 'const TOOLCHAIN = "1.95.0";\n'}, {"shell", "mesh", "rescue", "warm_mac"}),
            ([".github/workflows/native-cargo-cache.yml"], tc_same, self.all_slots),
        ]
        for paths, toolchains, expected in cases:
            with self.subTest(paths=paths, bump=toolchains is tc_bump, fail_tc=toolchains is None):
                payload = json.dumps({"status": "ahead", "files": [{"filename": p} for p in paths]})
                slots, _ = self._run_plan("push", compare=self._completed(0, stdout=payload), toolchains=toolchains)
                self.assertEqual(slots, expected)

    def test_rename_checks_previous_filename(self):
        payload = json.dumps({
            "status": "ahead",
            "files": [{"filename": "docs/moved.rs", "previous_filename": "libs/mesh-transport/old.rs"}],
        })
        slots, _ = self._run_plan("push", compare=self._completed(0, stdout=payload))
        self.assertEqual(slots, {"shell", "mesh", "warm_mac"})

    def test_fail_open_conditions_run_all_slots(self):
        ok_300 = json.dumps({"status": "ahead", "files": [{"filename": f"docs/{i}.md"} for i in range(300)]})
        cases = [
            ("zero_before", "0" * 40, "2" * 40, None),
            ("empty_before", "", "2" * 40, None),
            ("equal_shas", "2" * 40, "2" * 40, None),
            ("gh_error", "1" * 40, "2" * 40, self._completed(returncode=1)),
            ("bad_json", "1" * 40, "2" * 40, self._completed(0, stdout="{not json")),
            ("diverged", "1" * 40, "2" * 40, self._completed(0, stdout=json.dumps({"status": "diverged", "files": [{"filename": "station/native/mesh/Cargo.lock"}]}))),
            ("empty_files", "1" * 40, "2" * 40, self._completed(0, stdout=json.dumps({"status": "ahead", "files": []}))),
            ("truncated_300", "1" * 40, "2" * 40, self._completed(0, stdout=ok_300)),
        ]
        for label, before, after, compare in cases:
            with self.subTest(case=label):
                slots, _ = self._run_plan("push", before=before, after=after, compare=compare)
                self.assertEqual(slots, self.all_slots)

    def test_jobs_depend_on_plan_and_script_writes_github_output(self):
        for job in ("warm", "warm-launcher-windows", "warm-mac"):
            body = workflow_job("native-cargo-cache.yml", job)
            self.assertIn("    needs: plan", body.splitlines())
            self.assertIn("!cancelled() && needs.plan.result == 'success'", body)
        self.assertIn('needs.plan.outputs.warm_matrix != \'{"include":[]}\'', workflow_job("native-cargo-cache.yml", "warm"))
        self.assertIn("matrix: ${{ fromJSON(needs.plan.outputs.warm_matrix) }}", workflow_job("native-cargo-cache.yml", "warm"))
        self.assertIn("needs.plan.outputs.run_launcher_windows == 'true'", workflow_job("native-cargo-cache.yml", "warm-launcher-windows"))
        self.assertIn('needs.plan.outputs.warm_mac_matrix != \'{"include":[]}\'', workflow_job("native-cargo-cache.yml", "warm-mac"))
        self.assertIn("matrix: ${{ fromJSON(needs.plan.outputs.warm_mac_matrix) }}", workflow_job("native-cargo-cache.yml", "warm-mac"))

        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            fake_bin = tmp_path / "bin"
            fake_bin.mkdir()
            gh = fake_bin / "gh"
            os.chmod(fake_bin, 0o755)
            def run_for(event, filename=None):
                if filename is not None:
                    gh.write_text(
                        "#!/bin/sh\n"
                        f'printf \'{{"status":"ahead","files":[{{"filename":"{filename}"}}]}}\'\n'
                    )
                    os.chmod(gh, 0o755)
                out_file = tmp_path / f"github_output_{event}_{len(list(tmp_path.iterdir()))}"
                env = dict(
                    os.environ,
                    PATH=f"{fake_bin}{os.pathsep}{os.environ.get('PATH', '')}",
                    EVENT_NAME=event,
                    REPO="AFK-surf/monoid",
                    BEFORE_SHA="1" * 40,
                    AFTER_SHA="2" * 40,
                    GITHUB_OUTPUT=str(out_file),
                )
                res = subprocess.run([sys.executable, "-c", self.source], env=env, capture_output=True, text=True, check=True)
                return dict(line.split("=", 1) for line in out_file.read_text().splitlines()), res.stderr

            kv, stderr = run_for("push", "station/native/mesh/Cargo.lock")
            self.assertIn("slots=['mesh']", stderr)
            self.assertEqual(kv["run_launcher_windows"], "false")
            self.assertEqual(kv["run_warm_mac"], "false")
            matrix = json.loads(kv["warm_matrix"])
            self.assertEqual(len(matrix["include"]), 4)
            self.assertEqual({e["slot"] for e in matrix["include"]}, {"mesh"})
            mac_mesh = json.loads(kv["warm_mac_matrix"])["include"]
            self.assertEqual([(e["part"], e["target"], e["cache_part"]) for e in mac_mesh], [("mesh", "darwin-arm64", "mesh-darwin-arm64")])

            kv_r, stderr_r = run_for("push", "station/native/rescue/Cargo.lock")
            self.assertIn("slots=['rescue']", stderr_r)
            mac_rescue = json.loads(kv_r["warm_mac_matrix"])["include"]
            self.assertEqual([(e["part"], e["target"], e["cache_part"]) for e in mac_rescue], [("rescue", "darwin-arm64", "rescue-darwin-arm64")])

            kv_c, stderr_c = run_for("push", "client/Cargo.lock")
            self.assertIn("slots=['shell', 'warm_mac']", stderr_c)
            self.assertEqual(kv_c["run_warm_mac"], "true")
            mac_client = json.loads(kv_c["warm_mac_matrix"])["include"]
            self.assertEqual(
                [(e["part"], e["target"], e["cache_part"]) for e in mac_client],
                [
                    ("shell-apple", "darwin-arm64", "shell-apple-darwin-arm64"),
                    ("shell-apple", "ios-arm64", "shell-apple-ios-arm64"),
                    ("shell-apple", "ios-sim-arm64", "shell-apple-ios-sim-arm64"),
                    ("shell-apple-station", "darwin-arm64", "shell-apple-station"),
                ],
            )

            # Ensure schedule keeps all 13 Linux entries, launcher-windows, and all 6 macOS entries enabled.
            kv_s, _ = run_for("schedule")
            self.assertEqual(kv_s["run_launcher_windows"], "true")
            self.assertEqual(kv_s["run_warm_mac"], "true")
            self.assertEqual(len(json.loads(kv_s["warm_matrix"])["include"]), 13)
            self.assertEqual(len(json.loads(kv_s["warm_mac_matrix"])["include"]), 6)


if __name__ == "__main__":
    unittest.main()
