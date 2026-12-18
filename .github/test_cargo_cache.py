import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

from cargo_cache import trim
import cargo_mtime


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

    def test_keep_all_live_hashes_and_other_outputs(self):
        second = self.pair("c")
        unrelated = self.pair("d", name="unused")
        host = self.root / "release/deps"
        host.mkdir(parents=True)
        host_pair = self.pair("b", host)
        macro = host / "libderive-0123456789abcdef.so"
        macro.touch()
        out = self.root / "release/build/cc/out"
        out.mkdir(parents=True)
        generated = self.pair("e", out)
        unpaired = self.deps / "libiroh-0123456789abcdef.rlib"
        unpaired.touch()
        other = self.deps / "libiroh-not-a-hash.rlib"
        other.touch()
        self.apply(report(*self.messages, artifact(second[0], fresh=False), artifact(*host_pair),
                          artifact(macro), {"reason": "build-script-executed", "out_dir": str(out)}))
        for path in self.old:
            self.assertFalse(path.exists())
        for path in [*self.current, *second, *host_pair, *generated, *unrelated, macro, unpaired, other, self.product]:
            self.assertTrue(path.exists(), path)

    def test_no_decision_on_incomplete_or_failed_runs(self):
        valid = report(*self.messages)
        for data in ["", report(), valid[:-1], valid[:-20], "bad\n" + valid, report(*self.messages, success=False),
                     report(self.messages[0]), report(*self.messages, {}), report(*self.messages, artifact()),
                     report(*self.messages, artifact(self.base / "missing"))]:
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
        workflows = Path(__file__).parent / "workflows"
        for filename in ["native-cargo-cache.yml", "pipeline.yml"]:
            pipeline = filename == "pipeline.yml"
            text = (workflows / filename).read_text()
            self.assertEqual(text.count('STILLFAIL_CARGO_REPORT: "1"'), 1)
            calls = [line for line in text.splitlines() if "python3 .github/cargo_cache.py" in line]
            self.assertEqual(len(calls), 3)
            for part, call in zip(["shell-station shell", "mesh-", "rescue-"], calls):
                self.assertIn("cargo_cache.py " + part, call)
                if pipeline:
                    self.assertIn('if [ "${{ steps.build.outcome }}" = success ]; then', call)
                self.assertLess(text.index('find "$d"', text.index(call)), text.index("actions/cache/save", text.index(call)))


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

        key = ('k="$({ rustc -vV; echo "test-debug=0"; cat station/native/launcher/Cargo.toml '
               'station/native/launcher/Cargo.lock station/native/screen/Cargo.toml station/native/screen/Cargo.lock; }'
               ' | sha256sum | cut -c1-32)"')
        paths = ("          path: |\n            ~/.cargo/registry\n            ~/.cargo/git\n"
                 "            station/native/launcher/target\n            station/native/screen/target\n"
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
                for manifest in ["launcher", "screen"]:
                    self.assertLess(body.index(f"cargo fetch --locked --manifest-path station/native/{manifest}/Cargo.toml"),
                                    body.index(f"--manifest-path station/native/{manifest}/Cargo.toml --locked"))
        for sparse in ["station/native/launcher", "station/native/screen", "station/src/ops"]:
            self.assertIn("            " + sparse + "\n", warm)
        self.assertIn("actions/cache/save@v6", warm)
        self.assertNotIn("STILLFAIL_CARGO_REPORT", warm)
        push = cache[cache.index("  push:\n"):cache.index("  schedule:\n")]
        for part in ["launcher", "screen"]:
            for name in ["Cargo.toml", "Cargo.lock"]:
                self.assertIn(f"'station/native/{part}/{name}'", push)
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
            text = (workflows / filename).read_text()
            with self.subTest(workflow=filename):
                restores = [i for i in range(len(text)) if text.startswith("python3 .github/cargo_mtime.py restore", i)]
                self.assertTrue(restores)
                first_build = text.index(build)
                self.assertTrue(all(i < first_build for i in restores))
                for line in [l for l in text.splitlines() if "python3 .github/cargo_cache.py" in l]:
                    part = line.split("python3 .github/cargo_cache.py ")[1].split(";")[0].strip()
                    at = text.index(line) + line.index("python3 .github/cargo_cache.py")
                    record = text.rfind("python3 .github/cargo_mtime.py record " + part, 0, at)
                    self.assertGreater(record, text.rfind(build, 0, at), line)
                    self.assertLess(at, text.index('find "$d"', at))

    def test_target_keys_stay_one_hash_of_lock_and_path_sources(self):
        # chk cache-prune (pion/tools/apptools/packages/chk/src/cache_prune.pion family_of) reads
        # native-<part>-cargo-v<N>-<target>-<rust>-<one hash>: the sources go into the same hashFiles, never a second part.
        inputs = {
            "shell": "hashFiles('client/Cargo.lock', 'vendor/**', 'libs/mesh-transport/**')",
            "mesh": "hashFiles('station/native/mesh/Cargo.lock', 'vendor/**', 'libs/mesh-transport/**')",
            "rescue": "hashFiles('station/native/rescue/Cargo.lock', 'vendor/**')",
        }
        workflows = Path(__file__).parent / "workflows"
        for filename in ["pipeline.yml", "native-cargo-cache.yml", "main-natives-linux.yml"]:
            for line in (workflows / filename).read_text().splitlines():
                for part, hashed in inputs.items():
                    head = f"native-{part}-cargo-v2-${{{{ matrix.target }}}}-${{{{ env.RUST_TOOLCHAIN }}}}-"
                    if "key: " + head not in line:
                        continue
                    with self.subTest(workflow=filename, line=line.strip()):
                        tail = line.split(head, 1)[1]
                        self.assertEqual(tail.count("${{"), 1)
                        self.assertTrue(tail.endswith("}}"))
                        self.assertIn(hashed, tail)
                        self.assertEqual(tail.count("hashFiles("), 1)

if __name__ == "__main__":
    unittest.main()
