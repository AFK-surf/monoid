import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

import cargo_mtime


def workflow_job(filename, name):
    text = (Path(__file__).parent / "workflows" / filename).read_text()
    return re.split(r"^  [a-z]", text.split("\n  " + name + ":\n", 1)[1], maxsplit=1, flags=re.M)[0]


def artifact(*files, fresh=True):
    return {"reason": "compiler-artifact", "fresh": fresh, "filenames": list(map(str, files))}


def report(*messages, success=True):
    end = {"reason": "build-finished", "success": success}
    return "".join(json.dumps(msg) + "\n" for msg in (*messages, end))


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

    def test_registry_caches_keep_crates_not_their_sources(self):
        # Cargo unpacks registry/src again from registry/cache (the .crate files, with their mtimes) without a rebuild
        # or a download; without registry/cache it downloads every crate again. A path change is a new cache version,
        # so the key's v changes with it and no restore key names an older v.
        workflows = Path(__file__).parent / "workflows"
        seen = 0
        for filename in ["pipeline.yml", "main-natives-linux.yml", "pion-station.yml", "stable.yml"]:
            text = (workflows / filename).read_text()
            self.assertNotIn("native-cargo-reg-v2-", text)
            self.assertNotIn("check-rust-", text)
            for block in re.findall(r"path: \|\n((?: +\S.*\n)+?) +key: native-cargo-reg-v3-", text):
                seen += 1
                with self.subTest(workflow=filename):
                    self.assertEqual(block.split(), ["~/.cargo/registry/index", "~/.cargo/registry/cache", "~/.cargo/git"])
            self.assertEqual(text.count("key: native-cargo-reg-v3-"), len(re.findall(r"path: \|\n(?: +\S.*\n)+? +key: native-cargo-reg-v3-", text)))
        self.assertGreaterEqual(seen, 3)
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

    def test_shell_apple_cache_warming_and_prebuild_stay_in_sync(self):
        # native-cargo-cache.yml warms 1 shared ~/.cargo registry cache + 4 per-slot shell-apple* target caches on
        # main; prebuild.yml restores them read-only (never saving from branches).
        import hashlib

        root = Path(__file__).parent
        repo = root.parent
        workflows = root / "workflows"
        warm_wf = (workflows / "native-cargo-cache.yml").read_text()
        prebuild_wf = (workflows / "prebuild.yml").read_text()

        def job_body(text, name):
            start = text.index("\n  " + name + ":\n")
            rest = text[start + 1:]
            ends = [i for i in (rest.find("\n  " + c) for c in "abcdefghijklmnopqrstuvwxyz#") if i > 0]
            return rest[:min(ends)] if ends else rest

        # 1. push.paths covers all dependency/vendored inputs and never client/shell/src.
        push = warm_wf[warm_wf.index("  push:\n"):warm_wf.index("  schedule:\n")]
        for required in [
            "'client/Cargo.toml'",
            "'client/Cargo.lock'",
            "'client/shell/Cargo.toml'",
            "'libs/mesh-transport/Cargo.toml'",
            "'libs/mesh-transport/src/**'",
            "'vendor/libadb/**'",
            "'vendor/iroh/**'",
            "'vendor/iroh-mdns-address-lookup/**'",
            "'vendor/iroh-mainline-address-lookup/**'",
            "'vendor/n0-mainline/**'",
            "'vendor/netwatch/**'",
            "'vendor/noq-udp/**'",
            "'vendor/swarm-discovery/**'",
        ]:
            self.assertIn(required, push)
        self.assertNotIn("client/shell/src", push)

        # 2. plan decouples launcher_windows and shell_apple on push and fails open on >=300-file compare truncation.
        plan = job_body(warm_wf, "plan")
        self.assertIn("launcher_windows:", plan)
        self.assertIn("shell_apple:", plan)
        self.assertIn("-ge 300", plan)

        # 3. warm-shell-cargo-reg caches only index/cache/git (no registry/src) with enableCrossOsArchive, saves on main only, and prunes old keys.
        reg = job_body(warm_wf, "warm-shell-cargo-reg")
        self.assertIn("node scripts/native.ts apple-cache-key --reg-only", reg)
        self.assertIn("cargo fetch --locked --manifest-path client/Cargo.toml", reg)
        self.assertIn("enableCrossOsArchive: true", reg)
        self.assertIn("if: steps.reg-cache.outputs.cache-hit != 'true' && github.ref == 'refs/heads/main'", reg)
        self.assertNotIn("registry/src", reg)
        self.assertIn("actions/caches?key=prebuild-cargo-reg-v1-", reg)
        for block in re.findall(r"path: \|\n((?: +\S.*\n)+?) +key: \$\{\{ steps\.reg-key\.outputs\.reg_key \}\}", reg):
            self.assertEqual(block.split(), ["~/.cargo/registry/index", "~/.cargo/registry/cache", "~/.cargo/git"])

        # 4. warm-shell-apple warms all 4 slots, saves only .ci-target/native/<slot> on main only, prunes old slot caches, and uploads nothing.
        apple = job_body(warm_wf, "warm-shell-apple")
        for spec in [
            "shell-apple:darwin-arm64",
            "shell-apple-station:darwin-arm64",
            "shell-apple:ios-arm64",
            "shell-apple:ios-sim-arm64",
        ]:
            self.assertIn(f"- {spec}", apple)
        self.assertIn("CARGO_TARGET_DIR: ${{ github.workspace }}/.ci-target", apple)
        self.assertIn('node scripts/native.ts apple-cache-key "${{ matrix.spec }}"', apple)
        self.assertIn('node scripts/native.ts warm-apple "${{ matrix.spec }}"', apple)
        self.assertIn('python3 .github/cargo_mtime.py crate-restore ".ci-target/native/${{ steps.cache-key.outputs.slot }}"', apple)
        self.assertIn('python3 .github/cargo_mtime.py crate-record ".ci-target/native/${{ steps.cache-key.outputs.slot }}"', apple)
        self.assertIn("path: .ci-target/native/${{ steps.cache-key.outputs.slot }}", apple)
        self.assertIn("restore-keys: ${{ steps.cache-key.outputs.prefix }}-", apple)
        self.assertIn("if: steps.target-cache.outputs.cache-hit != 'true' && github.ref == 'refs/heads/main'", apple)
        self.assertIn("PRUNE_PREFIX: prebuild-shell-apple-v1-${{ steps.cache-key.outputs.slot }}-", apple)
        for forbidden in ["gh release upload", "release-put.sh", "prebuild --release"]:
            self.assertNotIn(forbidden, warm_wf)

        # 5. prebuild.yml restores read-only (zero cache save) and runs crate-restore before prebuild.
        build = job_body(prebuild_wf, "build")
        self.assertIn("CARGO_TARGET_DIR: ${{ github.workspace }}/.ci-target", build)
        self.assertIn('node scripts/native.ts apple-cache-key "${{ matrix.parts }}"', build)
        self.assertIn("path: .ci-target/native/${{ steps.apple-cache-key.outputs.slot }}", build)
        self.assertIn("restore-keys: ${{ steps.apple-cache-key.outputs.prefix }}-", build)
        self.assertLess(
            build.index('python3 .github/cargo_mtime.py crate-restore ".ci-target/native/${{ steps.apple-cache-key.outputs.slot }}"'),
            build.index("node scripts/native.ts prebuild --release ${{ matrix.parts }}"),
        )
        self.assertNotIn("actions/cache/save@", prebuild_wf)
        self.assertNotIn("uses: actions/cache@", prebuild_wf)

        # 6. native.ts apple-cache-key --reg-only matches client/Cargo.lock SHA-256.
        expected = "prebuild-cargo-reg-v1-" + hashlib.sha256((repo / "client/Cargo.lock").read_bytes()).hexdigest()[:32]
        res = subprocess.run(
            ["node", "scripts/native.ts", "apple-cache-key", "--reg-only"],
            cwd=repo,
            check=True,
            capture_output=True,
            text=True,
        )
        self.assertEqual(res.stdout.strip(), f"reg_key={expected}")


if __name__ == "__main__":
    unittest.main()
