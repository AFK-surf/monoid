"""Split the Windows Pion git cache on the same volume as pionc's checkouts."""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import time
import tomllib

INVAR = "https://github.com/AFK-surf/invar.git"
LOCKS = ("pion/app/pion.lock", "pion/ui/pion.lock")
TOOLCHAIN = "pion/app/TOOLCHAIN"
ARCHIVES = {"invar": ("win-invar.tar", "win-invar"), "deps": ("win-deps.tar", "git")}
DEFAULT_SIMD_FILES = (
    "lib/libpionrt_simd.a",
    "share/pion/runtime/pion_simd.c",
    "share/pion/runtime/pion_simd_bytes.c",
    "share/pion/runtime/pion_simd_crc32.c",
    "share/pion/runtime/pion_simd_crc32c.c",
    "share/pion/runtime/pion_simd_f32.c",
    "share/pion/runtime/pion_simd_strip.c",
)
_SIMD_RE = re.compile(r"^share/pion/runtime/pion_simd_[a-z0-9_]+\.c$")
_MSYS_PATH_RE = re.compile(r"^/([A-Za-z])(/.*)?$")
PREFIX_NOT_READY_RC = 10


def _normalize_path(raw: str) -> Path:
    if os.name == "nt":
        m = _MSYS_PATH_RE.match(raw)
        if m:
            rest = m.group(2) or "/"
            return Path(f"{m.group(1).upper()}:{rest}")
    return Path(raw)


def _to_mingw_posix(path: Path) -> str:
    s = path.as_posix()
    if len(s) >= 2 and s[1] == ":" and s[0].isalpha():
        return f"/{s[0].lower()}{s[2:]}"
    return s


def tar_bin() -> str:
    if os.name == "nt":
        path = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32" / "tar.exe"
        if not path.is_file():
            raise FileNotFoundError(f"Windows native tar not found: {path}")
        return str(path)
    found = shutil.which("tar")
    if not found:
        raise FileNotFoundError("tar not found in PATH")
    return found


def rmtree_ro(path: Path) -> None:
    if not path.exists() and not path.is_symlink():
        return

    def unlock(p: Path, is_dir: bool) -> None:
        try:
            os.chmod(p, stat.S_IREAD | stat.S_IWRITE | (stat.S_IEXEC if is_dir else 0))
        except OSError:
            pass

    if path.is_symlink() or not path.is_dir():
        if not path.is_symlink():
            unlock(path, False)
        path.unlink()
        return

    unlock(path, True)
    for cur, dirs, files in os.walk(path, topdown=True, followlinks=False):
        cur_path = Path(cur)
        for d in dirs:
            p = cur_path / d
            if not p.is_symlink():
                unlock(p, True)
        for f in files:
            p = cur_path / f
            if not p.is_symlink():
                unlock(p, False)
    shutil.rmtree(path)


def archive_path(root: Path, name: str) -> tuple[Path, Path]:
    if name not in ARCHIVES:
        raise ValueError(f"unknown archive target {name}")
    tar_name, dir_name = ARCHIVES[name]
    return root / tar_name, root / dir_name


def check_invar_trees(src: Path, sdk: list[str], revs: list[str]) -> list[Path]:
    paths = []
    for rev in revs:
        tree = src / rev
        if not tree.is_dir() or tree.is_symlink():
            raise ValueError(f"missing checkout {tree}")
        if rev in sdk:
            base = tree / "packages/host/native/webview2"
            if not any(all((p / arch / "WebView2LoaderStatic.lib").is_file() for arch in ("x64", "arm64"))
                       and (p / "include/WebView2.h").is_file() for p in base.glob("*/build/native")):
                raise ValueError(f"missing WebView2 SDK in {tree}")
        paths.append(tree)
        marker = src / (rev + ".ro")
        if marker.exists():
            paths.append(marker)
    return paths


def check_deps_tree(root_dir: Path, invar_revs: list[str]) -> None:
    if not root_dir.is_dir() or not any(root_dir.iterdir()):
        raise ValueError(f"empty deps directory {root_dir}")
    for tar_name, _ in ARCHIVES.values():
        if (root_dir / tar_name).exists():
            raise ValueError(f"unexpected cache archive inside {root_dir}: {tar_name}")
    if not any((root_dir / d).is_dir() for d in ("checkouts", "sparse")):
        raise ValueError(f"deps directory missing checkouts/sparse: {root_dir}")
    co = root_dir / "checkouts"
    for rev in invar_revs:
        if (co / rev).exists() or (co / (rev + ".ro")).exists():
            raise ValueError(f"invar checkout leaked into deps tree: {rev}")


def move(root, split, locks=LOCKS):
    sdk, revs, _ = pins(locks)
    stage = root / "win-invar" / "checkouts"
    live = root / "git" / "checkouts"
    src, dst = (live, stage) if split else (stage, live)
    dst.mkdir(parents=True, exist_ok=True)
    paths = check_invar_trees(src, sdk, revs)
    for path in paths:
        if (dst / path.name).exists():
            raise FileExistsError(dst / path.name)
    for path in paths:
        path.rename(dst / path.name)
    if not split:
        for tar_name, _ in ARCHIVES.values():
            (root / tar_name).unlink(missing_ok=True)


def pack_one(root: Path, name: str, locks=LOCKS, tar: str | None = None) -> None:
    archive, src = archive_path(root, name)
    sdk, revs, _ = pins(locks)
    if name == "invar":
        check_invar_trees(src / "checkouts", sdk, revs)
    else:
        check_deps_tree(src, revs)
    if not src.is_dir() or not any(src.iterdir()):
        raise ValueError(f"cannot pack empty directory {src}")
    tar = tar or tar_bin()
    tmp = root / f".{archive.name}.tmp.{os.getpid()}"
    tmp.unlink(missing_ok=True)
    started = time.monotonic()
    try:
        res = subprocess.run([tar, "-cf", str(tmp), "-C", str(src), "."], capture_output=True, text=True)
        if res.returncode != 0:
            raise ValueError(f"{name}: tar pack failed ({res.returncode}): {res.stderr.strip()}")
        if not tmp.is_file() or tmp.stat().st_size == 0:
            raise ValueError(f"{name}: packed archive is empty: {tmp}")
        os.replace(tmp, archive)
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise
    print(f"Phase Windows pack {name}: {archive.stat().st_size} B in {time.monotonic() - started:.3f}s")


def unpack_one(root: Path, name: str, locks=LOCKS, tar: str | None = None) -> None:
    archive, dst = archive_path(root, name)
    if not archive.is_file() or archive.stat().st_size == 0:
        raise ValueError(f"{name}: missing or empty archive {archive}")
    sdk, revs, _ = pins(locks)
    tar = tar or tar_bin()
    tmp = root / f".{dst.name}.unpack.{os.getpid()}"
    old = root / f".{dst.name}.old.{os.getpid()}"
    rmtree_ro(tmp)
    rmtree_ro(old)
    tmp.mkdir(parents=True)
    started = time.monotonic()
    moved_old = False
    try:
        res = subprocess.run([tar, "-xf", str(archive), "-C", str(tmp)], capture_output=True, text=True)
        if res.returncode != 0:
            raise ValueError(f"{name}: tar unpack failed ({res.returncode}): {res.stderr.strip()}")
        if not any(tmp.iterdir()):
            raise ValueError(f"{name}: extracted archive is empty")
        if name == "invar":
            check_invar_trees(tmp / "checkouts", sdk, revs)
        else:
            # Allow restore-keys prefix fallbacks (older deps revs), but still fail closed on empty/bad trees.
            check_deps_tree(tmp, [])
        if dst.exists():
            dst.rename(old)
            moved_old = True
        try:
            tmp.rename(dst)
        except BaseException:
            if moved_old and old.exists() and not dst.exists():
                old.rename(dst)
            raise
    except BaseException:
        rmtree_ro(tmp)
        raise
    else:
        if moved_old:
            rmtree_ro(old)
        archive.unlink()
    print(f"Phase Windows unpack {name}: {time.monotonic() - started:.3f}s")


def _is_regular_nonempty(path: Path) -> bool:
    try:
        st = os.lstat(path)
    except OSError:
        return False
    return stat.S_ISREG(st.st_mode) and st.st_size > 0


def _is_exec_nonempty(path: Path) -> bool:
    try:
        st = os.lstat(path)
    except OSError:
        return False
    if not stat.S_ISREG(st.st_mode) or st.st_size <= 0:
        return False
    if os.name == "nt":
        if not os.access(path, os.X_OK):
            return False
        if path.suffix.lower() in (".exe", ".bat", ".cmd", ".com"):
            return True
        try:
            with path.open("rb") as fh:
                return fh.read(2) in (b"#!", b"MZ")
        except OSError:
            return False
    return bool(st.st_mode & 0o111)


def _is_real_dir(path: Path) -> bool:
    try:
        st = os.lstat(path)
    except OSError:
        return False
    return stat.S_ISDIR(st.st_mode)


def prefix_ready(prefix: Path, exe: str = "") -> bool:
    if not _is_exec_nonempty(prefix / "bin" / f"pionc{exe}"):
        return False
    if not _is_exec_nonempty(prefix / "bin" / f"qbe{exe}"):
        return False
    if not _is_regular_nonempty(prefix / "lib" / "libpionrt.a"):
        return False
    if not _is_regular_nonempty(prefix / "share/pion/runtime/pion_rt.c"):
        return False
    if not _is_regular_nonempty(prefix / "share/pion/runtime/pion_rt.h"):
        return False
    if not _is_real_dir(prefix / "share/pion/std/proc"):
        return False
    manifest = prefix / "share/pion/runtime/.simd-files"
    if manifest.exists() or manifest.is_symlink():
        try:
            st = os.lstat(manifest)
        except OSError:
            return False
        if not stat.S_ISREG(st.st_mode):
            return False
        try:
            raw = manifest.read_bytes()
        except OSError:
            return False
        if b"\x00" in raw or b"\r" in raw:
            return False
        if not raw:
            return True
        text = raw.decode("utf-8", errors="surrogateescape")
        if text.endswith("\n"):
            text = text[:-1]
        lines = text.split("\n")
        seen: set[str] = set()
        has_lib = False
        has_main = False
        for line in lines:
            if line not in ("lib/libpionrt_simd.a", "share/pion/runtime/pion_simd.c") and not _SIMD_RE.fullmatch(line):
                return False
            if line in seen:
                return False
            seen.add(line)
            if not _is_regular_nonempty(prefix / line):
                return False
            if line == "lib/libpionrt_simd.a":
                has_lib = True
            elif line == "share/pion/runtime/pion_simd.c":
                has_main = True
        if lines and not (has_lib and has_main):
            return False
        return True
    return all(_is_regular_nonempty(prefix / rel) for rel in DEFAULT_SIMD_FILES)


def run_archives(root: Path, action: str, targets: list[str], locks=LOCKS) -> None:
    names = targets or list(ARCHIVES)
    if len(set(names)) != len(names) or any(n not in ARCHIVES for n in names):
        raise ValueError(f"invalid archive targets: {names}")
    tar = tar_bin()
    fn = pack_one if action == "pack" else unpack_one
    if len(names) == 1:
        fn(root, names[0], locks, tar)
        return
    with ThreadPoolExecutor(max_workers=len(names)) as pool:
        futs = [pool.submit(fn, root, name, locks, tar) for name in names]
        for fut in futs:
            fut.result()


def pins(locks=LOCKS):
    # The app's checkout includes the SDK. A UI-only rev need not have it.
    sdk, revs, other = set(), set(), set()
    for i, path in enumerate(locks):
        for p in tomllib.loads(Path(path).read_text(encoding="utf-8"))["package"]:
            if "git" not in p:
                continue
            rev = p["rev"]
            if not re.fullmatch("[0-9a-f]{40}", rev):
                raise ValueError(f"invalid git revision in {path}")
            if p["git"] == INVAR:
                revs.add(rev)
                if i == 0:
                    sdk.add(rev)
            else:
                other.add((p["git"], rev, p.get("subdir", "")))
    if not sdk or revs.intersection(item[1] for item in other):
        raise ValueError("missing or ambiguous Invar checkout")
    return sorted(sdk), sorted(revs), sorted(other)


def keys(locks=LOCKS, toolchain=TOOLCHAIN):
    # A new pionc can make again the parts of a commit an older one checked out, which `deps` holds: keyed by the
    # lockfiles alone, the old ones would be an exact hit that main never saves over. It takes Invar's whole commits.
    sdk, revs, other = pins(locks)
    pionc = hashlib.sha256(Path(toolchain).read_bytes()).hexdigest()
    for name, inputs in (("invar", [sdk, revs]), ("deps", [pionc, other])):
        digest = hashlib.sha256(json.dumps(inputs).encode()).hexdigest()
        print(f"{name}={digest}")


def created(handle: int) -> int:
    """When the process of `handle` was made, in Windows' own count."""
    import ctypes
    from ctypes import wintypes

    get = ctypes.WinDLL("kernel32", use_last_error=True).GetProcessTimes
    get.argtypes = [wintypes.HANDLE] + [ctypes.POINTER(wintypes.FILETIME)] * 4
    times = [wintypes.FILETIME() for _ in range(4)]
    if not get(handle, *times):
        raise ctypes.WinError(ctypes.get_last_error())
    return times[0].dwHighDateTime << 32 | times[0].dwLowDateTime


def note_pid(temp: Path, stem: str, proc: subprocess.Popen) -> None:
    (temp / f"{stem}.pid").write_text(f"{proc.pid} {created(int(proc._handle))}", encoding="ascii")


def wait_pid(temp: Path, stem: str, label: str) -> None:
    import _winapi

    started = time.monotonic()
    pid, made = map(int, (temp / f"{stem}.pid").read_text(encoding="ascii").split())
    # (said before the wait: a job cut in it shows what it waited for)
    marker = "there" if (temp / f"{stem}.ok").is_file() else "not there yet"
    print(f"Waiting for {label}: process {pid}, success marker {marker}", flush=True)
    other = f"{label}: its process has exited, and process {pid} is another one now"
    try:
        handle = _winapi.OpenProcess(0x00101000, False, pid)  # SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION
    except OSError as exc:
        if exc.winerror not in (5, 87):  # Process already exited (5: its ID is a process of another user now).
            raise
        if exc.winerror == 5:
            print(other, flush=True)
    else:
        try:
            # Windows gives the ID of a process that exited to a new one: a wait for that one may never end.
            if created(handle) == made:
                _winapi.WaitForSingleObject(handle, _winapi.INFINITE)
            else:
                print(other, flush=True)
        finally:
            _winapi.CloseHandle(handle)
    print((temp / f"{stem}.log").read_text(encoding="utf-8", errors="replace"))
    print(f"Phase Windows wait for {label}: {time.monotonic() - started:.3f}s")
    if not (temp / f"{stem}.ok").is_file():
        raise SystemExit(f"{label} failed")


def start(temp, bash):
    # The next Actions step has a different shell. Keep a native process ID and a
    # success marker so it can also tell how a child that already exited ended.
    (temp / "invar.ok").unlink(missing_ok=True)
    with (temp / "invar.log").open("wb") as log:
        proc = subprocess.Popen([
            bash, "-ec", '''
            if command -v cygpath >/dev/null 2>&1; then
              ENSURE_WIN_UNZIP_DIR="$(cygpath -u "$RUNNER_TEMP")/invar-shim"
            else
              ENSURE_WIN_UNZIP_DIR="$RUNNER_TEMP/invar-shim"
            fi
            export ENSURE_WIN_UNZIP_DIR ENSURE_WIN_UNZIP_NO_GITHUB_PATH=1
            . .github/ensure-win-unzip.sh
            export PATH="$ENSURE_WIN_UNZIP_DIR:$PATH"
            bash pion/app/scripts/pion_git_checkouts.sh --repo "$1" --webview2 "$2" \
              "$HOME/.cache/pion/win-invar" "$RUNNER_TEMP/git-mirrors" "$2" "$3"
            echo "Phase Windows Invar and SDK: ${SECONDS}s"
            touch "$RUNNER_TEMP/invar.ok"
            ''', "invar", INVAR, *LOCKS,
        ], stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT)
    note_pid(temp, "invar", proc)


def join(temp):
    wait_pid(temp, "invar", "Invar checkout or SDK preparation")


def unpack_start(temp: Path, name: str) -> None:
    if name not in ARCHIVES:
        raise ValueError(f"unknown archive target {name}")
    stem = f"{name}.unpack"
    (temp / f"{stem}.ok").unlink(missing_ok=True)
    with (temp / f"{stem}.log").open("wb") as log:
        proc = subprocess.Popen(
            [sys.executable, str(Path(__file__).resolve()), "unpack-worker", name],
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=subprocess.STDOUT,
        )
    note_pid(temp, stem, proc)


def unpack_join(temp: Path, name: str) -> None:
    if name not in ARCHIVES:
        raise ValueError(f"unknown archive target {name}")
    wait_pid(temp, f"{name}.unpack", f"unpack {name}")


def _write_github_env(env_path: Path, prefix: Path, exe: str) -> None:
    pionc = (prefix / "bin" / f"pionc{exe}").as_posix()
    qbe = (prefix / "bin" / f"qbe{exe}").as_posix()
    rt_lib = (prefix / "lib" / "libpionrt.a").as_posix()
    rt_src_path = prefix / "share/pion/runtime/pion_rt.c"
    rt_src = _to_mingw_posix(rt_src_path) if os.name == "nt" else rt_src_path.as_posix()
    with env_path.open("a", encoding="utf-8", newline="\n") as fh:
        fh.write(f"PIONC={pionc}\n")
        fh.write(f"PION_QBE={qbe}\n")
        fh.write(f"PION_RT_LIB={rt_lib}\n")
        fh.write(f"PION_RT_SRC={rt_src}\n")


def finish_warm(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(prog="win_git_cache.py finish-warm")
    ap.add_argument("--prefix", required=True)
    ap.add_argument("--exe", default="")
    ap.add_argument("--check-prefix", action="store_true")
    ap.add_argument("--invar-hit", required=True)
    ap.add_argument("--deps-matched-key", default="")
    ap.add_argument("--github-env", default="")
    args = ap.parse_args(argv)

    prefix = _normalize_path(args.prefix)
    if args.check_prefix and not prefix_ready(prefix, args.exe):
        print("Phase Windows finish-warm: prefix not ready; falling back", flush=True)
        return PREFIX_NOT_READY_RC

    started = time.monotonic()
    temp = _normalize_path(os.environ["RUNNER_TEMP"])
    invar_hit = args.invar_hit == "true"
    if invar_hit:
        unpack_join(temp, "invar")
    if args.deps_matched_key:
        unpack_join(temp, "deps")
    if not invar_hit:
        join(temp)
    move(Path.home() / ".cache/pion", False)
    if args.github_env:
        _write_github_env(_normalize_path(args.github_env), prefix, args.exe)
    mode = "fast-path" if args.check_prefix else "complete"
    print(f"Phase Windows finish-warm ({mode}): {time.monotonic() - started:.3f}s", flush=True)
    return 0


if __name__ == "__main__":
    command = sys.argv[1]
    if command == "keys":
        keys()
    elif command == "start":
        start(Path(os.environ["RUNNER_TEMP"]), sys.argv[2])
    elif command in ("publish", "split", "join"):
        if command == "join":
            join(Path(os.environ["RUNNER_TEMP"]))
        move(Path.home() / ".cache/pion", command == "split")
    elif command in ("pack", "unpack"):
        run_archives(Path.home() / ".cache/pion", command, sys.argv[2:])
    elif command == "unpack-start":
        unpack_start(Path(os.environ["RUNNER_TEMP"]), sys.argv[2])
    elif command == "unpack-join":
        unpack_join(Path(os.environ["RUNNER_TEMP"]), sys.argv[2])
    elif command == "unpack-worker":
        name = sys.argv[2]
        unpack_one(Path.home() / ".cache/pion", name)
        (Path(os.environ["RUNNER_TEMP"]) / f"{name}.unpack.ok").touch()
    elif command == "finish-warm":
        raise SystemExit(finish_warm(sys.argv[2:]))
    else:
        raise SystemExit(f"unknown command {command}")
