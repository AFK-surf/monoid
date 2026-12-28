"""win-warm.py's pieces and version order (python3 -m unittest discover -s .github -p 'test_win_warm.py')."""
import importlib.util
import os
import tempfile
import unittest

_spec = importlib.util.spec_from_file_location("win_warm", os.path.join(os.path.dirname(__file__), "win-warm.py"))
win_warm = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(win_warm)


class WinWarm(unittest.TestCase):
    def test_a_library_is_read_for_its_head_alone(self):
        with tempfile.TemporaryDirectory() as d:
            lib = os.path.join(d, "big.lib")
            with open(lib, "wb") as f:
                f.write(b"\0" * (12 << 20))
            jobs = win_warm.pieces([lib], win_warm.LIBRARY_HEAD)
            self.assertEqual(jobs, [(lib, 0, 4 << 20)])
            self.assertEqual(sum(map(win_warm.read_piece, jobs)), 4 << 20)
            whole = win_warm.pieces([lib])
            self.assertEqual([(o, n) for _, o, n in whole], [(0, 8 << 20), (8 << 20, 4 << 20)])
            self.assertEqual(sum(map(win_warm.read_piece, whole)), 12 << 20)

    def test_missing_and_empty_files_read_nothing(self):
        with tempfile.TemporaryDirectory() as d:
            empty = os.path.join(d, "empty.h")
            open(empty, "wb").close()
            self.assertEqual(win_warm.pieces([empty, os.path.join(d, "gone.h")]), [])

    def test_versions_sort_by_their_numbers(self):
        dirs = ["10.0.9200.0", "10.0.26100.0", "10.0.22621.0"]
        self.assertEqual(os.path.basename(win_warm.newest(dirs)), "10.0.26100.0")
        self.assertEqual(os.path.basename(win_warm.newest(["14.9.1", "14.52.37025"])), "14.52.37025")
        self.assertIsNone(win_warm.newest([]))

    def test_libraries_take_the_newest_kit(self):
        with tempfile.TemporaryDirectory() as d:
            for v in ("10.0.9200.0", "10.0.26100.0"):
                os.makedirs(os.path.join(d, v, "um", "arm64"))
            with open(os.path.join(d, "10.0.26100.0", "um", "arm64", "kernel32.lib"), "wb") as f:
                f.write(b"x")
            with open(os.path.join(d, "10.0.9200.0", "um", "arm64", "user32.lib"), "wb") as f:
                f.write(b"x")
            os.environ.pop("VS_LLVM_DIR", None)
            got = [os.path.relpath(p, d) for p in win_warm.libraries("arm64", d) if p.startswith(d)]
            self.assertEqual(got, [os.path.join("10.0.26100.0", "um", "arm64", "kernel32.lib")])

    def test_headers_come_from_the_deps_manifests(self):
        with tempfile.TemporaryDirectory() as d:
            os.makedirs(os.path.join(d, "obj"))
            with open(os.path.join(d, "obj", "cstub_dep_" + "a" * 64 + ".deps"), "w") as f:
                f.write("v3\n2\nC:\\k\\windows.h\nC:\\k\\d3d11.h\nabsent:1\nC:\\x.h\nsha256:00\n")
            with open(os.path.join(d, "obj", "cstub_dep_" + "b" * 64 + ".deps"), "w") as f:
                f.write("v3\n1\nC:\\k\\windows.h\nabsent:0\nsha256:00\n")
            with open(os.path.join(d, "obj", "cstub_dep_" + "c" * 64 + ".deps"), "w") as f:
                f.write("v4\n1\nC:\\k\\dxgi.h\nabsent:0\nsha256:00\n")
            self.assertEqual(sorted(win_warm.headers(d)), ["C:\\k\\d3d11.h", "C:\\k\\dxgi.h", "C:\\k\\windows.h"])

    def test_headers_parse_v5_deps_and_skip_tokens_and_bad_files(self):
        with tempfile.TemporaryDirectory() as d:
            obj = os.path.join(d, "obj")
            os.makedirs(obj)
            cases = {
                "a": (
                    "v5\nscope:reloc\n4\n"
                    "C:\\k\\windows.h\n"
                    "./src/local.h\n"
                    "__pion_rt_0__/rt.h\n"
                    "C:\\k\\d3d11.h\n"
                    "absent:1\nC:\\x.h\nsha256:00\n"
                ),
                "b": (
                    "v5\nscope:C:\\src\\app\n3\n"
                    "C:\\k\\windows.h\n"
                    ".\\src\\other.h\n"
                    "C:\\k\\ucrt.h\n"
                    "absent:1\nC:\\y.h\nsha256:00\n"
                ),
                "c": "v5\nnotscope:foo\n1\nC:\\bad1.h\n",
                "d": "v5\nscope:reloc\nnotanint\nC:\\bad2.h\n",
                "e": "v5\nscope:reloc\n",
                "f": "v5\nscope:reloc\n2\nC:\\truncated.h\n",
                "g": "v5\nscope:reloc\n-1\nC:\\neg.h\n",
                "h": "v2\n1\nC:\\old.h\n",
                "i": "",
            }
            for ch, body in cases.items():
                with open(os.path.join(obj, "cstub_dep_" + ch * 64 + ".deps"), "w") as f:
                    f.write(body)
            self.assertEqual(
                sorted(win_warm.headers(d)),
                ["C:\\k\\d3d11.h", "C:\\k\\ucrt.h", "C:\\k\\windows.h"],
            )


if __name__ == "__main__":
    unittest.main()
