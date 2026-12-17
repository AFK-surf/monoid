import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from cargo_cache import trim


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
            self.assertEqual(len(calls), 3 if pipeline else 2)
            for part, call in zip(["shell-station shell", "mesh-", "rescue-"], calls):
                self.assertIn("cargo_cache.py " + part, call)
                if pipeline:
                    self.assertIn('if [ "${{ steps.build.outcome }}" = success ]; then', call)
                self.assertLess(text.index('find "$d"', text.index(call)), text.index("actions/cache/save", text.index(call)))


if __name__ == "__main__":
    unittest.main()
