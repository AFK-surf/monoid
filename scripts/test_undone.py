#!/usr/bin/env python3
"""Unit and parity tests for scripts/undone.sh and scripts/undone.py."""
from __future__ import annotations

import os
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
UNDONE_SH = os.path.join(REPO_ROOT, "scripts", "undone.sh")


def _clean_git_env(extra: dict[str, str] | None = None) -> dict[str, str]:
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    if extra:
        env.update(extra)
    return env


def _git(repo: str, *args: str, env: dict[str, str] | None = None) -> str:
    r = subprocess.run(
        ["git", *args],
        cwd=repo,
        env=_clean_git_env(env),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        check=True,
    )
    return r.stdout


def _tmp_base() -> str | None:
    if sys.platform != "linux" or not os.path.isdir("/dev/shm") or not os.access("/dev/shm", os.W_OK | os.X_OK):
        return None
    try:
        if os.statvfs("/dev/shm").f_flag & getattr(os, "ST_NOEXEC", 0x8):
            return None
        if shutil.disk_usage("/dev/shm").free < 256 * 1024 * 1024:
            return None
    except OSError:
        return None
    return "/dev/shm"


def _run_both(
    repo: str, base: str, tree: str, msg_file: str | None = None
) -> tuple[subprocess.CompletedProcess[str], subprocess.CompletedProcess[str]]:
    args = ["sh", UNDONE_SH, base, tree]
    if msg_file is not None:
        args.append(msg_file)
    py_proc = subprocess.Popen(
        args,
        cwd=repo,
        env=_clean_git_env(),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    sh_proc = subprocess.Popen(
        args,
        cwd=repo,
        env=_clean_git_env({"STILLFAIL_UNDONE_NO_PY": "1"}),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    py_out, py_err = py_proc.communicate()
    sh_out, sh_err = sh_proc.communicate()
    py_res = subprocess.CompletedProcess(args, py_proc.returncode, py_out, py_err)
    sh_res = subprocess.CompletedProcess(args, sh_proc.returncode, sh_out, sh_err)
    return py_res, sh_res


class UndoneParityTest(unittest.TestCase):
    def setUp(self) -> None:
        self.repo = tempfile.mkdtemp(prefix="undone-test-", dir=_tmp_base())
        _git(self.repo, "init", "-q")
        _git(self.repo, "config", "user.email", "lin@example.com")
        _git(self.repo, "config", "user.name", "Lin")

    def tearDown(self) -> None:
        shutil.rmtree(self.repo, ignore_errors=True)

    def _write(self, rel: str, data: str | bytes, executable: bool = False) -> None:
        full = os.path.join(self.repo, rel)
        os.makedirs(os.path.dirname(full), exist_ok=True)
        if isinstance(data, bytes):
            with open(full, "wb") as f:
                f.write(data)
        else:
            with open(full, "w", encoding="utf-8") as f:
                f.write(data)
        mode = 0o755 if executable else 0o644
        os.chmod(full, mode)

    def _commit(self, msg: str) -> str:
        _git(self.repo, "add", "-A", ".")
        _git(self.repo, "commit", "-qm", msg, "--allow-empty")
        return _git(self.repo, "rev-parse", "HEAD").strip()

    def _assert_same(
        self, base: str, tree: str, want_rc: int, msg_file: str | None = None
    ) -> None:
        py_res, sh_res = _run_both(self.repo, base, tree, msg_file)
        self.assertEqual(py_res.returncode, want_rc, f"py stderr={py_res.stderr!r} stdout={py_res.stdout!r}")
        self.assertEqual(sh_res.returncode, want_rc, f"sh stderr={sh_res.stderr!r} stdout={sh_res.stdout!r}")
        self.assertEqual(py_res.stdout, sh_res.stdout)

    def test_rename_keeps_and_detects_undo(self) -> None:
        self._write("dir/a.txt", "one\ntwo\nthree\n")
        self._commit("init")
        self._write("dir/a.txt", "one\ntwo\nthree\nfour\n")
        base = self._commit("main: add four")

        # Move without undoing main's line: ok.
        _git(self.repo, "checkout", "-q", base)
        _git(self.repo, "mv", "dir/a.txt", "dir/b.txt")
        self._commit("branch: move only")
        self._assert_same(base, "HEAD", 0)

        # Move and undo main's line: rejected.
        _git(self.repo, "checkout", "-q", base)
        _git(self.repo, "mv", "dir/a.txt", "dir/b.txt")
        self._write("dir/b.txt", "one\ntwo\nthree\n")
        self._commit("branch: move and undo")
        self._assert_same(base, "HEAD", 1)

    def test_binary_revert_and_mode_change(self) -> None:
        self._write("img.bin", b"\x00\x01\x02old")
        self._write("tool.sh", "#!/bin/sh\necho hi\n", executable=False)
        self._commit("init")
        self._write("img.bin", b"\x00\x01\x02new")
        self._write("tool.sh", "#!/bin/sh\necho hi\n", executable=True)
        base = self._commit("main: update bin and chmod +x")

        # Binary reverted to pre-main bytes: rejected.
        _git(self.repo, "checkout", "-q", base)
        self._write("img.bin", b"\x00\x01\x02old")
        self._commit("branch: revert bin")
        self._assert_same(base, "HEAD", 1)

        # Binary updated to newer bytes: ok.
        _git(self.repo, "checkout", "-q", base)
        self._write("img.bin", b"\x00\x01\x02newer")
        self._commit("branch: newer bin")
        self._assert_same(base, "HEAD", 0)

        # Pure mode change undone: rejected.
        _git(self.repo, "checkout", "-q", base)
        os.chmod(os.path.join(self.repo, "tool.sh"), stat.S_IRUSR | stat.S_IWUSR | stat.S_IRGRP | stat.S_IROTH)
        self._commit("branch: chmod -x")
        self._assert_same(base, "HEAD", 1)

    def test_file_directory_replacement(self) -> None:
        # Direction 1: file -> directory on main, undone back to file on branch.
        self._write("entry", "plain file\n")
        self._commit("init file")
        os.remove(os.path.join(self.repo, "entry"))
        self._write("entry/sub.txt", "inside dir\n")
        base1 = self._commit("main: replace file with dir")

        _git(self.repo, "checkout", "-q", base1)
        shutil.rmtree(os.path.join(self.repo, "entry"))
        self._write("entry", "plain file\n")
        self._commit("branch: put file back")
        self._assert_same(base1, "HEAD", 1)

        # Direction 2: directory -> file on main, undone back to directory on branch.
        _git(self.repo, "checkout", "-q", base1)
        shutil.rmtree(os.path.join(self.repo, "entry"))
        self._write("entry", "now a file\n")
        base2 = self._commit("main: replace dir with file")

        _git(self.repo, "checkout", "-q", base2)
        os.remove(os.path.join(self.repo, "entry"))
        self._write("entry/sub.txt", "inside dir\n")
        self._commit("branch: put dir back")
        self._assert_same(base2, "HEAD", 1)

    def test_superseded_commit_on_main_not_blamed(self) -> None:
        self._write("a.txt", "alpha\nbeta\ngamma\n")
        self._commit("init")
        self._write("a.txt", "alpha\nbeta\ngamma\ndelta\n")
        self._commit("main: add delta")
        self._write("a.txt", "alpha\nbeta\ngamma\n")
        base = self._commit("main: remove delta")

        # Branch makes an unrelated change to a.txt; must not blame it for main removing delta.
        _git(self.repo, "checkout", "-q", base)
        self._write("a.txt", "alpha\nbeta\ngamma\nepsilon\n")
        self._commit("branch: add epsilon")
        self._assert_same(base, "HEAD", 0)

    def test_partial_rewrite_is_not_undo(self) -> None:
        self._write("code.txt", "fn a() {\n  one()\n}\n")
        self._commit("init")
        self._write("code.txt", "fn a() {\n  one()\n}\n\nfn b() {\n  two()\n  three()\n}\n")
        base = self._commit("main: add b")

        _git(self.repo, "checkout", "-q", base)
        self._write("code.txt", "fn a() {\n  one()\n}\n\nfn b() {\n  two()\n  four()\n}\n")
        self._commit("branch: tweak b")
        self._assert_same(base, "HEAD", 0)

    def test_reverts_exemption_and_index_mode(self) -> None:
        self._write("a.txt", "line1\n")
        self._commit("init")
        self._write("a.txt", "line1\nline2\n")
        base = self._commit("main: add line2")
        short = _git(self.repo, "rev-parse", "--short=7", base).strip()

        # Explicit Reverts <sha> in commit message exempts it.
        _git(self.repo, "checkout", "-q", base)
        self._write("a.txt", "line1\n")
        self._commit(f"branch: take back\n\nReverts {short}\n")
        self._assert_same(base, "HEAD", 0)

        # Staged index mode with message file.
        _git(self.repo, "checkout", "-q", base)
        self._write("a.txt", "line1\n")
        _git(self.repo, "add", "a.txt")
        msg_no_revert = os.path.join(self.repo, ".git", "MSG_NO")
        msg_with_revert = os.path.join(self.repo, ".git", "MSG_YES")
        with open(msg_no_revert, "w", encoding="utf-8") as f:
            f.write("plain commit message\n")
        with open(msg_with_revert, "w", encoding="utf-8") as f:
            f.write(f"intentional rollback\n\nUndoes {short}\n")
        self._assert_same(base, "index", 1, msg_no_revert)
        self._assert_same(base, "index", 0, msg_with_revert)

    def test_blobless_clone_fetches_once(self) -> None:
        # A blobless clone (CI's plan job) gets every blob the diffs read in one fetch, not one for each main commit's
        # diff, and finds what a whole clone finds.
        self._write("a.txt", "one\n")
        self._write("b.txt", "uno\n")
        self._commit("init")
        for word in ("two", "three", "four"):
            with open(os.path.join(self.repo, "a.txt"), "a", encoding="utf-8") as f:
                f.write(word + "\n")
            with open(os.path.join(self.repo, "b.txt"), "a", encoding="utf-8") as f:
                f.write(word + "\n")
            self._commit(f"main: add {word}")
        base = _git(self.repo, "rev-parse", "HEAD").strip()
        self._write("a.txt", "one\ntwo\nthree\n")
        self._write("c.txt", "new\n")
        branch = self._commit("branch: squashed onto an older main")
        _git(self.repo, "config", "uploadpack.allowFilter", "true")
        _git(self.repo, "config", "uploadpack.allowAnySHA1InWant", "true")
        clone = tempfile.mkdtemp(prefix="undone-test-clone-", dir=_tmp_base())
        try:
            _git(clone, "clone", "-q", "--no-checkout", "--filter=blob:none", f"file://{self.repo}", ".")
            trace = os.path.join(clone, ".git", "trace")
            r = subprocess.run(
                [sys.executable, os.path.join(REPO_ROOT, "scripts", "undone.py"), base, branch],
                cwd=clone,
                env=_clean_git_env({"GIT_TRACE": trace}),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            whole = subprocess.run(
                [sys.executable, os.path.join(REPO_ROOT, "scripts", "undone.py"), base, branch],
                cwd=self.repo,
                env=_clean_git_env(),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            self.assertEqual(r.returncode, 1, r.stderr)
            self.assertEqual(r.stdout, whole.stdout)
            self.assertIn("main: add four", r.stdout)
            with open(trace, encoding="utf-8") as f:
                fetches = [line for line in f if "built-in: git fetch " in line]
            self.assertEqual(len(fetches), 1, "".join(fetches))
        finally:
            shutil.rmtree(clone, ignore_errors=True)

    def test_real_repo_history_parity(self) -> None:
        if not os.path.exists(os.path.join(REPO_ROOT, ".git")):
            self.skipTest("no .git in repo root")
        chk = subprocess.run(
            ["git", "rev-parse", "--verify", "HEAD~2"],
            cwd=REPO_ROOT,
            env=_clean_git_env(),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        if chk.returncode != 0:
            self.skipTest("shallow checkout without HEAD~2")
        py_res, sh_res = _run_both(REPO_ROOT, "HEAD~2", "HEAD")
        self.assertEqual(py_res.returncode, sh_res.returncode)
        self.assertEqual(py_res.stdout, sh_res.stdout)


if __name__ == "__main__":
    unittest.main()
