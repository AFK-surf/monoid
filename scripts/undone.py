#!/usr/bin/env python3
"""Fast Python implementation of scripts/undone.sh.

Checks whether a commit or push would undo recent commits on main (within the
last two days, capped at 120 non-merge commits touching the changed files).
CLI, exit codes (0 clean, 1 undone, 2 object-read error), and output format
match scripts/undone.sh exactly.
"""
from __future__ import annotations

from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import os
import re
import subprocess
import sys
import tempfile

_COMMIT_SENTINEL_PREFIX = b"\x00__UNDONE_COMMIT__"
_COMMIT_SENTINEL_SUFFIX = b"\x00"
_BLANK_RE = re.compile(r"^[ \t]*$")
_DIFF_GIT_PATH_RE = re.compile(r"^diff --git a/.* b/")


def _git(
    args: list[str],
    *,
    input_bytes: bytes | None = None,
    env: dict[str, str] | None = None,
    check: bool = True,
) -> subprocess.CompletedProcess[bytes]:
    return subprocess.run(
        ["git", *args],
        input=input_bytes,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=env,
        check=check,
    )


def _decode(data: bytes) -> str:
    return data.decode("utf-8", errors="surrogateescape")


def _parse_ls_tree_z(
    raw: bytes, target_paths: set[str] | None = None
) -> tuple[dict[str, str], list[bytes], bool]:
    """Parse `git ls-tree -r -t -z` output.

    Returns (objects_map, non_tree_entries_for_update_index, has_tree_entry).
    Only counts a `tree` entry as a file-vs-dir conflict when its path itself is
    in `target_paths` (not parent directories emitted by `-t`).
    """
    objects: dict[str, str] = {}
    index_entries: list[bytes] = []
    has_tree = False
    for entry in raw.split(b"\x00"):
        if not entry:
            continue
        tab = entry.find(b"\t")
        if tab < 0:
            continue
        meta = entry[:tab].decode("ascii", errors="replace").split(" ")
        if len(meta) < 3:
            continue
        mode, obj_type, oid = meta[0], meta[1], meta[2]
        path = _decode(entry[tab + 1 :])
        objects[path] = f"{mode} {oid}"
        if obj_type == "tree":
            if target_paths is None or path in target_paths:
                has_tree = True
        else:
            index_entries.append(entry)
    return objects, index_entries, has_tree


def _parse_moved_z(raw: bytes) -> dict[str, str]:
    """Parse `git diff --name-status -M -z` output into old -> new renames."""
    moved: dict[str, str] = {}
    tokens = raw.split(b"\x00")
    i = 0
    n = len(tokens)
    while i < n:
        tok = tokens[i]
        if not tok:
            i += 1
            continue
        status = _decode(tok)
        if status.startswith(("R", "C")):
            if i + 2 < n:
                old_p = _decode(tokens[i + 1])
                new_p = _decode(tokens[i + 2])
                if status.startswith("R") and old_p not in moved:
                    moved[old_p] = new_p
            i += 3
        else:
            i += 2
    return moved


def _rewrite_moved_patch(patch: bytes, moved: dict[str, str]) -> bytes:
    """Rewrite a unified/binary patch's paths using `moved` (old -> new)."""
    if not moved:
        return patch
    moved_b = {
        k.encode("utf-8", errors="surrogateescape"): v.encode("utf-8", errors="surrogateescape")
        for k, v in moved.items()
    }
    out: list[bytes] = []
    for line in patch.splitlines(keepends=True):
        if line.startswith(b"diff --git a/"):
            eol = b"\n" if line.endswith(b"\n") else b""
            body = line[:-1] if eol else line
            parts = body.split(b" ")
            if len(parts) >= 4 and parts[2].startswith(b"a/") and parts[3].startswith(b"b/"):
                a = parts[2][2:]
                b = parts[3][2:]
                a = moved_b.get(a, a)
                b = moved_b.get(b, b)
                out.append(b"diff --git a/" + a + b" b/" + b + eol)
                continue
        elif line.startswith((b"--- a/", b"--- b/", b"+++ a/", b"+++ b/")):
            eol = b"\n" if line.endswith(b"\n") else b""
            body = line[:-1] if eol else line
            prefix = body[:6]
            p = body[6:]
            p = moved_b.get(p, p)
            out.append(prefix + p + eol)
            continue
        out.append(line)
    return b"".join(out)


def _mode_of(obj: str) -> str:
    if not obj:
        return ""
    sp = obj.find(" ")
    return obj[:sp] if sp >= 0 else obj


def _check_objects_back(
    numstats: list[tuple[str, str, str]],
    was: dict[str, str],
    then_: dict[str, str],
    in_base: dict[str, str],
    now: dict[str, str],
    moved: dict[str, str],
) -> bool:
    for plus, minus, f in numstats:
        target = moved.get(f, f)
        w = was.get(f, "")
        th = then_.get(f, "")
        ib = in_base.get(f, "")
        nw = now.get(target, "")
        if (plus == "-" or (plus == "0" and minus == "0")) and ib == th and w == nw:
            return True
        if (
            w != ""
            and th != ""
            and nw != ""
            and _mode_of(w) != _mode_of(th)
            and _mode_of(ib) == _mode_of(th)
            and _mode_of(w) == _mode_of(nw)
        ):
            return True
    return False


def _parse_mine(mine_bytes: bytes) -> tuple[Counter[tuple[str, str]], Counter[tuple[str, str]]]:
    gone: Counter[tuple[str, str]] = Counter()
    back: Counter[tuple[str, str]] = Counter()
    f = ""
    text = _decode(mine_bytes)
    for line in text.split("\n"):
        if line.startswith("diff --git "):
            f = _DIFF_GIT_PATH_RE.sub("", line, count=1)
        elif line.startswith(("--- ", "+++ ")):
            continue
        elif line.startswith("-"):
            gone[(f, line[1:])] += 1
        elif line.startswith("+"):
            back[(f, line[1:])] += 1
    return gone, back


def _is_taken(
    here_bytes: bytes,
    mine_gone: Counter[tuple[str, str]],
    mine_back: Counter[tuple[str, str]],
) -> bool:
    gone = mine_gone.copy()
    back = mine_back.copy()
    f = ""
    na = ga = nr = br = 0
    undone = False

    def hunk_end() -> None:
        nonlocal na, ga, nr, br, undone
        if na > 0 and ga == na:
            undone = True
        if nr > 0 and na == 0 and br == nr:
            undone = True
        na = ga = nr = br = 0

    text = _decode(here_bytes)
    for line in text.split("\n"):
        if line.startswith("diff --git "):
            hunk_end()
            f = _DIFF_GIT_PATH_RE.sub("", line, count=1)
        elif line.startswith(("--- ", "+++ ")):
            continue
        elif line.startswith("@@"):
            hunk_end()
        elif line.startswith("+"):
            x = line[1:]
            if _BLANK_RE.match(x):
                continue
            na += 1
            k = (f, x)
            if gone.get(k, 0) > 0:
                ga += 1
                gone[k] -= 1
        elif line.startswith("-"):
            x = line[1:]
            if _BLANK_RE.match(x):
                continue
            nr += 1
            k = (f, x)
            if back.get(k, 0) > 0:
                br += 1
                back[k] -= 1
    hunk_end()
    return undone


def _parse_diff_tree_raw_numstat(
    raw: bytes,
) -> dict[str, tuple[dict[str, str], dict[str, str], list[tuple[str, str, str]], list[str]]]:
    """Parse batched `git diff-tree --stdin --raw --numstat --no-abbrev --no-renames -r`."""
    out: dict[str, tuple[dict[str, str], dict[str, str], list[tuple[str, str, str]], list[str]]] = {}
    cur_sha: str | None = None
    was: dict[str, str] = {}
    then_: dict[str, str] = {}
    numstats: list[tuple[str, str, str]] = []
    touched: list[str] = []

    def flush() -> None:
        if cur_sha is not None:
            out[cur_sha] = (was, then_, numstats, touched)

    prefix = "__UNDONE_COMMIT__"
    for raw_line in raw.split(b"\n"):
        if not raw_line:
            continue
        line = _decode(raw_line)
        if line.startswith(prefix):
            flush()
            cur_sha = line[len(prefix) :]
            was = {}
            then_ = {}
            numstats = []
            touched = []
            continue
        if cur_sha is None:
            continue
        if line.startswith(":"):
            tab = line.find("\t")
            if tab < 0:
                continue
            meta = line[1:tab].split(" ")
            if len(meta) < 5:
                continue
            old_mode, new_mode, old_oid, new_oid = meta[0], meta[1], meta[2], meta[3]
            path = line[tab + 1 :]
            if old_mode != "000000":
                was[path] = f"{old_mode} {old_oid}"
            if new_mode != "000000":
                then_[path] = f"{new_mode} {new_oid}"
            touched.append(path)
        else:
            parts = line.split("\t", 2)
            if len(parts) == 3:
                numstats.append((parts[0], parts[1], parts[2]))
    flush()
    return out


def _parse_diff_tree_patches(raw: bytes) -> dict[str, bytes]:
    """Split batched `git diff-tree --stdin -p --binary --no-renames -r` by commit sentinel."""
    patches: dict[str, bytes] = {}
    chunks = raw.split(_COMMIT_SENTINEL_PREFIX)
    for chunk in chunks[1:]:
        end = chunk.find(_COMMIT_SENTINEL_SUFFIX)
        if end < 0:
            continue
        sha = chunk[:end].decode("ascii", errors="replace")
        body = chunk[end + 1 :]
        # Strip leading blank separator lines added by git diff-tree --format.
        while body.startswith(b"\n"):
            body = body[1:]
        patches[sha] = body
    return patches


def _build_index(index_path: str, tree_ish: str, entries: list[bytes], full_read_tree: bool) -> None:
    env = dict(os.environ)
    env["GIT_INDEX_FILE"] = index_path
    if full_read_tree:
        _git(["read-tree", tree_ish], env=env, check=True)
        return
    if not entries:
        return
    payload = b"\x00".join(entries) + b"\x00"
    _git(["update-index", "-z", "--index-info"], input_bytes=payload, env=env, check=True)


def _apply_check(index_path: str, patch: bytes, reverse: bool = False) -> bool:
    env = dict(os.environ)
    env["GIT_INDEX_FILE"] = index_path
    args = ["apply", "--cached", "--check"]
    if reverse:
        args.append("-R")
    r = _git(args, input_bytes=patch, env=env, check=False)
    return r.returncode == 0


def _prefetch_blobs(active: list[str], files: list[str], *trees: dict[str, str]) -> None:
    """Fetch, in one request, the blobs the diffs below read that a partial clone lacks.

    A blobless clone (CI's plan job) otherwise fetches them lazily, one round trip for each main commit's diff
    (84 of them in one queue run: 25 s on GitHub, over 2 minutes from far away). Raw diffs and ls-tree read trees
    only. Whatever this does not fetch is still fetched lazily, as before: it only saves round trips.
    """
    promisor = _decode(_git(["config", "--get", "extensions.partialClone"], check=False).stdout).strip()
    if not promisor:
        remotes = _git(["config", "--get-regexp", r"^remote\..*\.promisor$"], check=False).stdout
        for line in _decode(remotes).splitlines():
            key, _, value = line.partition(" ")
            if value.strip().lower() == "true":
                promisor = key[len("remote.") : -len(".promisor")]
                break
    if not promisor:
        return
    oids: set[str] = set()
    for obj in (o for t in trees for o in t.values()):
        mode, _, oid = obj.partition(" ")
        if mode not in ("040000", "160000"):
            oids.add(oid)
    raw = _git(
        ["diff-tree", "--stdin", "-r", "--raw", "--no-abbrev", "--no-renames", "--format=format:", "--", *files],
        input_bytes=("\n".join(active) + "\n").encode("ascii"),
        check=False,
    ).stdout
    for line in _decode(raw).splitlines():
        if not line.startswith(":"):
            continue
        meta = line[1 : line.find("\t")].split(" ")
        if len(meta) < 4:
            continue
        for mode, oid in ((meta[0], meta[2]), (meta[1], meta[3])):
            if mode not in ("000000", "160000"):
                oids.add(oid)
    if not oids:
        return
    env = dict(os.environ)
    env["GIT_NO_LAZY_FETCH"] = "1"
    present = _git(
        ["cat-file", "--batch-check"], input_bytes=("\n".join(sorted(oids)) + "\n").encode("ascii"), env=env, check=False
    ).stdout
    missing = [line.split(" ", 1)[0] for line in _decode(present).splitlines() if line.endswith(" missing")]
    if not missing:
        return
    _git(
        ["-c", "fetch.negotiationAlgorithm=noop", "fetch", "-q", promisor, "--no-tags", "--no-write-fetch-head",
         "--recurse-submodules=no", "--filter=blob:none", "--stdin"],
        input_bytes=("\n".join(missing) + "\n").encode("ascii"),
        check=False,
    )


def main(argv: list[str]) -> int:
    if len(argv) < 3:
        sys.stderr.write("usage: undone.py <base> <tree> [msg_file]\n")
        return 2
    base = argv[1]
    tree = argv[2]
    msg_file = argv[3] if len(argv) > 3 else ""

    if tree == "index":
        tree = _decode(_git(["write-tree"]).stdout).strip()
        if msg_file and os.path.isfile(msg_file):
            with open(msg_file, "r", encoding="utf-8", errors="replace") as fh:
                messages = fh.read()
        else:
            messages = ""
    else:
        r = _git(["log", "--format=%B", f"{base}..{tree}"], check=False)
        messages = _decode(r.stdout) if r.returncode == 0 else ""

    files_raw = _git(["diff", "--name-only", "--no-renames", "-z", base, tree]).stdout
    files = [_decode(p) for p in files_raw.split(b"\x00") if p]
    if not files:
        return 0

    moved_raw = _git(["diff", "--name-status", "-M", "-z", base, tree]).stdout
    moved = _parse_moved_z(moved_raw)

    base_ct = int(_decode(_git(["log", "-1", "--format=%ct", base]).stdout).strip())
    since = base_ct - 2 * 86400

    rev_raw = _git(
        ["rev-list", "--no-merges", f"--since={since}", "-n", "120", base, "--", *files]
    ).stdout
    candidates = [line.strip() for line in _decode(rev_raw).splitlines() if line.strip()]
    if not candidates:
        return 0

    meta_in = ("\n".join(candidates) + "\n").encode("ascii")
    meta_raw = _git(
        ["log", "--no-walk=unsorted", "--stdin", "--abbrev=7", "--format=%H%x00%h%x00%P%x00%s%x00"],
        input_bytes=meta_in,
    ).stdout
    meta_tokens = meta_raw.split(b"\x00")
    commit_meta: dict[str, tuple[str, str, str]] = {}
    for i in range(0, len(meta_tokens) - 3, 4):
        sha = meta_tokens[i].decode("ascii", errors="replace").lstrip("\n")
        short = meta_tokens[i + 1].decode("ascii", errors="replace")
        parents = meta_tokens[i + 2].decode("ascii", errors="replace").strip()
        subj = _decode(meta_tokens[i + 3])
        if sha:
            commit_meta[sha] = (short, parents, subj)

    active: list[str] = []
    for sha in candidates:
        short, parents, _ = commit_meta.get(sha, (sha[:7], "", ""))
        # Skip root commits without a parent (matches `git diff "$m^" "$m" || continue`).
        if not parents:
            continue
        if re.search(rf"(reverts|undoes) {re.escape(short)}", messages, re.IGNORECASE):
            continue
        active.append(sha)
    if not active:
        return 0

    all_paths_set = set(files)
    all_paths_set.update(moved.keys())
    all_paths_set.update(moved.values())
    all_paths = sorted(all_paths_set)

    base_ls = _git(["ls-tree", "-r", "-t", "-z", base, "--", *all_paths], check=False)
    tree_ls = _git(["ls-tree", "-r", "-t", "-z", tree, "--", *all_paths], check=False)
    if base_ls.returncode != 0 or tree_ls.returncode != 0:
        first_short = commit_meta.get(active[0], (active[0][:7], "", ""))[0]
        sys.stderr.write(f"could not examine objects from main commit {first_short}\n")
        return 2

    in_base, base_idx_entries, base_has_tree = _parse_ls_tree_z(base_ls.stdout, all_paths_set)
    now, tree_idx_entries, tree_has_tree = _parse_ls_tree_z(tree_ls.stdout, all_paths_set)
    has_tree_conflict = base_has_tree or tree_has_tree
    _prefetch_blobs(active, files, in_base, now)

    diff_in = ("\n".join(active) + "\n").encode("ascii")
    raw_numstat = _git(
        [
            "diff-tree",
            "--stdin",
            "--raw",
            "--numstat",
            "--no-abbrev",
            "--no-renames",
            "-r",
            "--format=format:__UNDONE_COMMIT__%H",
            "--",
            *files,
        ],
        input_bytes=diff_in,
    ).stdout
    parsed_meta = _parse_diff_tree_raw_numstat(raw_numstat)

    undone_by_sha: dict[str, list[str]] = {}
    need_apply: list[str] = []

    for sha in active:
        entry = parsed_meta.get(sha)
        if not entry:
            continue
        was, then_, numstats, touched = entry
        if not touched:
            continue
        if has_tree_conflict:
            was_ls = _git(["ls-tree", "-r", "-t", "-z", f"{sha}^", "--", *touched], check=False)
            then_ls = _git(["ls-tree", "-r", "-t", "-z", sha, "--", *touched], check=False)
            if was_ls.returncode != 0 or then_ls.returncode != 0:
                short = commit_meta.get(sha, (sha[:7], "", ""))[0]
                sys.stderr.write(f"could not examine objects from main commit {short}\n")
                return 2
            was, _, _ = _parse_ls_tree_z(was_ls.stdout)
            then_, _, _ = _parse_ls_tree_z(then_ls.stdout)

        if _check_objects_back(numstats, was, then_, in_base, now, moved):
            undone_by_sha[sha] = touched
        else:
            need_apply.append(sha)

    if need_apply:
        patch_in = ("\n".join(need_apply) + "\n").encode("ascii")
        patches_raw = _git(
            [
                "diff-tree",
                "--stdin",
                "-p",
                "--binary",
                "--no-renames",
                "-r",
                "--format=format:%x00__UNDONE_COMMIT__%H%x00",
                "--",
                *files,
            ],
            input_bytes=patch_in,
        ).stdout
        patches = _parse_diff_tree_patches(patches_raw)

        with tempfile.TemporaryDirectory() as work:
            base_idx = os.path.join(work, "base-index")
            tree_idx = os.path.join(work, "index")
            _build_index(base_idx, base, base_idx_entries, has_tree_conflict)
            _build_index(tree_idx, tree, tree_idx_entries, has_tree_conflict)

            def check_one(sha: str) -> tuple[str, bytes | None]:
                patch = patches.get(sha, b"")
                if not patch:
                    return sha, None
                if not _apply_check(base_idx, patch, reverse=True) and _apply_check(
                    base_idx, patch, reverse=False
                ):
                    return sha, None
                here = _rewrite_moved_patch(patch, moved) if moved else patch
                if _apply_check(tree_idx, here, reverse=True):
                    return sha, None
                if not _apply_check(tree_idx, here, reverse=False):
                    return sha, None
                return sha, here

            workers = min(4, os.cpu_count() or 1, len(need_apply))
            if workers <= 1:
                apply_hits = [check_one(sha) for sha in need_apply]
            else:
                with ThreadPoolExecutor(max_workers=workers) as pool:
                    apply_hits = list(pool.map(check_one, need_apply))

            needs_taken = [(sha, here) for sha, here in apply_hits if here is not None]
            if needs_taken:
                mine_res = _git(["diff", "--no-renames", base, tree, "--", *files], check=False)
                mine_bytes = mine_res.stdout if mine_res.returncode == 0 else b""
                if moved:
                    mine_bytes = _rewrite_moved_patch(mine_bytes, moved)
                mine_gone, mine_back = _parse_mine(mine_bytes)
                for sha, here in needs_taken:
                    if _is_taken(here, mine_gone, mine_back):
                        undone_by_sha[sha] = parsed_meta[sha][3]

    if not undone_by_sha:
        return 0

    lines: list[str] = []
    for sha in active:
        touched = undone_by_sha.get(sha)
        if not touched:
            continue
        short, _, subj = commit_meta.get(sha, (sha[:7], "", ""))
        touched_str = " ".join(touched) + " "
        lines.append(f"\n  {short} {subj}\n      {touched_str}")

    undone_block = "".join(lines)
    sys.stdout.write(
        f"this would undo what is on main (the files are back as they were before these commits):{undone_block}\n"
        "\n"
        "Most likely squashed onto a main that moved meanwhile. Put only this branch's own changes on today's main:\n"
        "  git diff <where the branch started> HEAD > /tmp/mine.patch\n"
        "  git checkout -B <branch> origin/main && git apply --3way /tmp/mine.patch\n"
        "To squash, `git rebase origin/main` first, then `git reset --soft $(git merge-base HEAD origin/main)`.\n"
        "Undoing one on purpose: say `Reverts <sha>` in the commit message.\n"
    )
    return 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
