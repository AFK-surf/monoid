#!/usr/bin/env python3
"""Pack and fetch verified merge_group prebuilt artifacts from `pion-ui.yml`.

Security and correctness invariants:
  - Signing keys and release credentials never enter `merge_group`. Only unsigned
    compilation outputs (Windows/Linux staticlib + runtime + host headers/link args,
    or the web wasm/JS bundle) are packed in `merge_group`.
  - `fetch` accepts artifacts only from same-repo `pion-ui.yml` runs with
    `event == "merge_group"`, `status == "completed"`, and `conclusion == "success"`
    (never `pull_request` runs).
  - Every fetched artifact must match:
      1. `HEAD^{tree}` or a first-parent ancestor `C_i^{tree}` whose diff to `HEAD`
         has zero changes to the target group (`host`, `host_win`, or `web_build`)
         and zero unmapped paths per `ci_plan_pion_ui._input_changes`.
      2. Current `pion/app/TOOLCHAIN` (`pion_sha`).
      3. `schema_version`, `kind`, `arch`, and exact per-file SHA-256 digests in
         `manifest.json` (with no unexpected extra files and no path traversal).
  - Strictly fail-open: any timeout, API error, miss, expired artifact, digest
    mismatch, or `STILLFAIL_NO_MQ_REUSE=1` logs the reason, emits `hit=false`,
    and exits 0 so release jobs fall back to a full local build.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import ci_plan_pion_ui  # noqa: E402

SCHEMA_VERSION = 3
WORKFLOW_PATH = ".github/workflows/pion-ui.yml"
HEX40_RE = re.compile(r"^[0-9a-f]{40}$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")

KIND_SPEC: dict[str, dict[str, object]] = {
    "win-x64": {
        "arch": "x64",
        "groups": ("host_win",),
        "required": (
            "libstillfail_win_x64.a",
            "pion_rt.obj",
            "compat/moonbit.h",
            "sys-args.txt",
        ),
    },
    "win-arm64": {
        "arch": "arm64",
        "groups": ("host_win",),
        "required": (
            "libstillfail_win_arm64.a",
            "pion_rt.obj",
            "compat/moonbit.h",
            "sys-args.txt",
        ),
    },
    "linux-x64": {
        "arch": "x64",
        "groups": ("host",),
        "required": (
            "libstillfail_linux.a",
            "pion_rt.o",
            "compat/moonbit.h",
            "sys-args.txt",
        ),
    },
    "web": {
        "arch": "wasm32",
        # (pion-app-web-build's own group: what build-stillfail.sh web reads, the client core's production sources too)
        "groups": ("web_build",),
        "required": (
            "stillfail_web.wasm",
            "core.wasm",
            "pion_wasm_rt.mjs",
            "host.js",
            "host_webgpu.js",
            "app.js",
            "preview-viz.txt",
            "words-zh.txt",
            "words-zh-TW.txt",
            "words-en.txt",
            "words-ja.txt",
            "words-ko.txt",
            "core-words-zh.txt",
            "core-words-zh-TW.txt",
            "core-words-en.txt",
            "core-words-ja.txt",
            "core-words-ko.txt",
        ),
    },
}


def artifact_name_for(kind: str, tree_id: str) -> str:
    if kind not in KIND_SPEC:
        raise ValueError(f"unsupported kind: {kind!r}")
    if not HEX40_RE.match(tree_id):
        raise ValueError(f"invalid tree_id: {tree_id!r}")
    return f"mq-stillfail-{kind}-{tree_id}"


def read_toolchain_sha(path: str | Path) -> str:
    raw = Path(path).read_bytes()
    if raw.endswith(b"\r\n") or b"\r" in raw:
        raise ValueError(f"{path}: contains CR")
    text = raw.decode("ascii")
    if text.endswith("\n"):
        text = text[:-1]
    if "\n" in text or not HEX40_RE.match(text):
        raise ValueError(f"{path}: expected single 40-hex lowercase commit")
    return text


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def _validate_relpath(rel: str) -> Path:
    if not rel or rel.startswith("/") or "\\" in rel:
        raise ValueError(f"invalid relative path: {rel!r}")
    parts = rel.split("/")
    if any(p in ("", ".", "..") for p in parts):
        raise ValueError(f"unsafe relative path: {rel!r}")
    return Path(*parts)


def _is_system_search_path(path_str: str) -> bool:
    norm = path_str.replace("\\", "/")
    return norm.startswith(("/usr/", "/lib/", "/lib64/")) or norm in ("/usr", "/lib", "/lib64")


def _validate_sys_args(sys_args_path: Path) -> None:
    for raw in sys_args_path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if line.startswith("-L") and "@PREBUILT_DIR@" not in line and not _is_system_search_path(line[2:]):
            raise ValueError(f"sys-args.txt contains unrewritten search path: {line!r}")


def pack_artifact(kind: str, tree_id: str, pion_sha: str, src_dir: Path, out_dir: Path) -> dict:
    if kind not in KIND_SPEC:
        raise ValueError(f"unsupported kind: {kind!r}")
    if not HEX40_RE.match(tree_id):
        raise ValueError(f"invalid tree_id: {tree_id!r}")
    if not HEX40_RE.match(pion_sha):
        raise ValueError(f"invalid pion_sha: {pion_sha!r}")
    if not src_dir.is_dir():
        raise ValueError(f"source directory does not exist: {src_dir}")

    spec = KIND_SPEC[kind]
    if out_dir.exists():
        shutil.rmtree(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    files: dict[str, str] = {}
    for root, dirs, filenames in os.walk(src_dir, followlinks=False):
        dirs.sort()
        filenames.sort()
        root_path = Path(root)
        for d in dirs:
            if (root_path / d).is_symlink():
                raise ValueError(f"refusing symlink directory in artifact: {root_path / d}")
        for name in filenames:
            src_file = root_path / name
            if src_file.is_symlink():
                raise ValueError(f"refusing symlink file in artifact: {src_file}")
            rel = src_file.relative_to(src_dir).as_posix()
            if rel == "manifest.json":
                raise ValueError("source directory must not already contain manifest.json")
            _validate_relpath(rel)
            dst_file = out_dir / rel
            dst_file.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src_file, dst_file)
            files[rel] = sha256_file(dst_file)

    if not files:
        raise ValueError(f"source directory is empty: {src_dir}")

    missing = [req for req in spec["required"] if req not in files]
    if missing:
        raise ValueError(f"missing required files for {kind}: {', '.join(missing)}")
    if "sys-args.txt" in spec["required"]:
        _validate_sys_args(out_dir / "sys-args.txt")

    manifest = {
        "schema_version": SCHEMA_VERSION,
        "kind": kind,
        "arch": spec["arch"],
        "tree_id": tree_id,
        "pion_sha": pion_sha,
        "files": dict(sorted(files.items())),
    }
    manifest_path = out_dir / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    return manifest


def verify_extracted_dir(extracted_dir: Path, expected_kind: str, expected_tree_id: str,
                         expected_pion_sha: str) -> dict:
    if expected_kind not in KIND_SPEC:
        raise ValueError(f"unsupported kind: {expected_kind!r}")
    spec = KIND_SPEC[expected_kind]

    manifest_path = extracted_dir / "manifest.json"
    if not manifest_path.is_file() or manifest_path.is_symlink():
        raise ValueError("manifest.json missing")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if not isinstance(manifest, dict):
        raise ValueError("manifest.json is not a JSON object")

    if manifest.get("schema_version") != SCHEMA_VERSION:
        raise ValueError(f"schema_version mismatch: {manifest.get('schema_version')!r}")
    if manifest.get("kind") != expected_kind:
        raise ValueError(f"kind mismatch: {manifest.get('kind')!r} != {expected_kind!r}")
    if manifest.get("arch") != spec["arch"]:
        raise ValueError(f"arch mismatch: {manifest.get('arch')!r} != {spec['arch']!r}")
    if manifest.get("tree_id") != expected_tree_id:
        raise ValueError(f"tree_id mismatch: {manifest.get('tree_id')!r} != {expected_tree_id!r}")
    if manifest.get("pion_sha") != expected_pion_sha:
        raise ValueError(f"pion_sha mismatch: {manifest.get('pion_sha')!r} != {expected_pion_sha!r}")

    files = manifest.get("files")
    if not isinstance(files, dict) or not files:
        raise ValueError("manifest.json files map is missing or empty")

    missing = [req for req in spec["required"] if req not in files]
    if missing:
        raise ValueError(f"manifest missing required files for {expected_kind}: {', '.join(missing)}")

    actual_files: set[str] = set()
    for root, dirs, filenames in os.walk(extracted_dir, followlinks=False):
        root_path = Path(root)
        for d in dirs:
            if (root_path / d).is_symlink():
                raise ValueError(f"unexpected symlink directory: {root_path / d}")
        for name in filenames:
            p = root_path / name
            if p.is_symlink():
                raise ValueError(f"unexpected symlink file: {p}")
            rel = p.relative_to(extracted_dir).as_posix()
            if rel != "manifest.json":
                actual_files.add(rel)

    expected_set: set[str] = set()
    for rel, expected_digest in files.items():
        if not isinstance(rel, str) or not isinstance(expected_digest, str) or not SHA256_RE.match(expected_digest):
            raise ValueError(f"invalid manifest entry for {rel!r}")
        _validate_relpath(rel)
        expected_set.add(rel)
        fpath = extracted_dir / rel
        if not fpath.is_file() or fpath.is_symlink():
            raise ValueError(f"listed file missing: {rel}")
        actual_digest = sha256_file(fpath)
        if actual_digest != expected_digest:
            raise ValueError(f"sha256 mismatch for {rel}: {actual_digest} != {expected_digest}")

    extra = sorted(actual_files - expected_set)
    if extra:
        raise ValueError(f"unexpected unmanifested files: {', '.join(extra[:5])}")
    if "sys-args.txt" in spec["required"]:
        _validate_sys_args(extracted_dir / "sys-args.txt")

    return manifest


def safe_extract_zip(zip_path: Path, dest_dir: Path) -> None:
    dest_root = dest_dir.resolve()
    with zipfile.ZipFile(zip_path, "r") as zf:
        for info in zf.infolist():
            if info.is_dir():
                continue
            mode = (info.external_attr >> 16) & 0o170000
            if mode == 0o120000:
                raise ValueError(f"refusing symlink entry in zip: {info.filename}")
            rel_path = _validate_relpath(info.filename)
            out_path = (dest_root / rel_path).resolve()
            if dest_root not in out_path.parents:
                raise ValueError(f"zip entry escapes destination: {info.filename}")
            out_path.parent.mkdir(parents=True, exist_ok=True)
            with zf.open(info, "r") as src, out_path.open("wb") as dst:
                shutil.copyfileobj(src, dst)


class _CrossHostStripAuthRedirect(urllib.request.HTTPRedirectHandler):
    """Strip Authorization on cross-host redirects (GitHub artifact zip -> Azure Blob)."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        new_req = super().redirect_request(req, fp, code, msg, headers, newurl)
        if new_req is None:
            return None
        old_host = urllib.parse.urlsplit(req.full_url).hostname
        new_host = urllib.parse.urlsplit(new_req.full_url).hostname
        if old_host != new_host:
            new_req.remove_header("Authorization")
            new_req.remove_header("authorization")
        return new_req


def _make_opener() -> urllib.request.OpenerDirector:
    return urllib.request.build_opener(_CrossHostStripAuthRedirect())


def _gh_json(api: str, path: str, token: str, deadline: float) -> dict:
    url = path if path.startswith("http://") or path.startswith("https://") else api + path
    opener = _make_opener()
    for attempt in range(2):
        left = deadline - time.monotonic()
        if left <= 0.5:
            raise TimeoutError("mq artifact lookup deadline exceeded")
        req = urllib.request.Request(url, headers={
            "Accept": "application/vnd.github+json",
            "Authorization": f"Bearer {token}",
            "X-GitHub-Api-Version": "2022-11-28",
        })
        try:
            with opener.open(req, timeout=min(10.0, max(1.0, left))) as resp:
                return json.load(resp)
        except urllib.error.HTTPError as e:
            if attempt == 1 or e.code not in (429, 500, 502, 503, 504):
                raise
            rem = deadline - time.monotonic()
            if rem < 2.0:
                raise
            time.sleep(min(0.8, max(0.0, rem - 1.5)))
        except (TimeoutError, OSError, urllib.error.URLError):
            if attempt == 1:
                raise
            rem = deadline - time.monotonic()
            if rem < 2.0:
                raise
            time.sleep(min(0.8, max(0.0, rem - 1.5)))
    raise TimeoutError("mq artifact lookup deadline exceeded")


def _gh_download(url: str, token: str, out_path: Path, deadline: float) -> None:
    opener = _make_opener()
    for attempt in range(2):
        left = deadline - time.monotonic()
        if left <= 0.5:
            raise TimeoutError("mq artifact download deadline exceeded")
        req = urllib.request.Request(url, headers={
            "Accept": "application/vnd.github+json",
            "Authorization": f"Bearer {token}",
            "X-GitHub-Api-Version": "2022-11-28",
        })
        try:
            with opener.open(req, timeout=max(1.0, left)) as resp, out_path.open("wb") as f:
                while True:
                    if time.monotonic() >= deadline:
                        raise TimeoutError("mq artifact download deadline exceeded")
                    chunk = resp.read(256 * 1024)
                    if not chunk:
                        break
                    f.write(chunk)
            return
        except urllib.error.HTTPError as e:
            if attempt == 1 or e.code not in (429, 500, 502, 503, 504):
                raise
            rem = deadline - time.monotonic()
            if rem < 2.0:
                raise
            time.sleep(min(0.8, max(0.0, rem - 1.5)))
        except (TimeoutError, OSError, urllib.error.URLError):
            if attempt == 1:
                raise
            rem = deadline - time.monotonic()
            if rem < 2.0:
                raise
            time.sleep(min(0.8, max(0.0, rem - 1.5)))
    raise TimeoutError("mq artifact download deadline exceeded")


def _git(*args: str, cwd: Path | None = None) -> bytes:
    return subprocess.run(
        ["git", *args],
        cwd=str(cwd) if cwd else None,
        check=True,
        capture_output=True,
        timeout=15,
    ).stdout


def _first_parent_commits(max_depth: int, cwd: Path | None = None) -> list[tuple[str, str]]:
    raw = _git("rev-list", "--first-parent", "--format=%H %T", "-n", str(max(1, max_depth)), "HEAD", cwd=cwd).decode(
        "utf-8", errors="replace"
    )
    out: list[tuple[str, str]] = []
    for line in raw.splitlines():
        if line.startswith("commit "):
            continue
        parts = line.split()
        if len(parts) == 2 and HEX40_RE.match(parts[0]) and HEX40_RE.match(parts[1]):
            out.append((parts[0], parts[1]))
    return out


def _changed_files(base_sha: str, head_sha: str, cwd: Path | None = None) -> list[str]:
    raw = _git("diff", "--no-renames", "--name-only", "-z", base_sha, head_sha, cwd=cwd)
    return [x.decode("utf-8", errors="surrogateescape") for x in raw.split(b"\0") if x]


def eligible_ancestors(
    kind: str,
    max_depth: int,
    workflow_path: Path,
    log,
    commits_fn=None,
    diff_fn=None,
) -> list[tuple[str, str]]:
    """Return `(commit_sha, tree_sha)` candidates from `HEAD` back along first-parent history.

    Stops immediately upon hitting any ancestor whose diff to `HEAD` touches the target
    group (`host`, `host_win`, or `web_build`) or any unmapped file visible in that group's
    sparse checkout per `ci_plan_pion_ui._input_changes`.
    """
    if kind not in KIND_SPEC:
        raise ValueError(f"unsupported kind: {kind!r}")
    target_groups = tuple(KIND_SPEC[kind]["groups"])
    commits = commits_fn(max_depth) if commits_fn else _first_parent_commits(max_depth)
    if not commits:
        return []

    head_sha = commits[0][0]
    eligible: list[tuple[str, str]] = [commits[0]]
    if len(commits) == 1:
        return eligible

    if not workflow_path.is_file():
        log(f"mq-reuse: {workflow_path} absent; limiting ancestor scan to HEAD")
        return eligible
    sparse = ci_plan_pion_ui.checkouts(workflow_path.read_text(encoding="utf-8"))

    for commit_sha, tree_sha in commits[1:]:
        paths = diff_fn(commit_sha, head_sha) if diff_fn else _changed_files(commit_sha, head_sha)
        why = ci_plan_pion_ui._input_changes(paths, sparse)
        hit_groups = [g for g in target_groups if g in why]
        if hit_groups:
            reasons = "; ".join(f"{g}: {why[g]}" for g in hit_groups)
            log(f"mq-reuse: stop ancestor scan at {commit_sha[:12]} ({reasons})")
            break
        eligible.append((commit_sha, tree_sha))
    return eligible


def _is_valid_mg_run(run: dict, repo: str) -> bool:
    return (
        isinstance(run, dict)
        and run.get("event") == "merge_group"
        and run.get("status") == "completed"
        and run.get("conclusion") == "success"
        and str(run.get("path") or "").split("@")[0] == WORKFLOW_PATH
        and (run.get("head_repository") or {}).get("full_name") == repo
        and bool(HEX40_RE.match(str(run.get("head_sha") or "")))
        and isinstance(run.get("id"), int)
    )


def _resolve_commit_tree(
    sha: str,
    api: str,
    repo: str,
    token: str,
    deadline: float,
    tree_cache: dict[str, str | None],
    gh_json_fn,
    local_tree_fn=None,
) -> str | None:
    if sha in tree_cache:
        return tree_cache[sha]
    if local_tree_fn is not None:
        local = local_tree_fn(sha)
        if local and HEX40_RE.match(local):
            tree_cache[sha] = local
            return local
    else:
        try:
            local = _git("rev-parse", "--verify", f"{sha}^{{tree}}").decode("ascii").strip()
            if HEX40_RE.match(local):
                tree_cache[sha] = local
                return local
        except (OSError, subprocess.SubprocessError):
            pass
    commit_obj = gh_json_fn(api, f"/repos/{repo}/git/commits/{sha}", token, deadline)
    tree_sha = (commit_obj.get("tree") or {}).get("sha")
    if isinstance(tree_sha, str) and HEX40_RE.match(tree_sha):
        tree_cache[sha] = tree_sha
        return tree_sha
    tree_cache[sha] = None
    return None


def fetch_artifact(
    kind: str,
    dest: Path,
    max_depth: int = 16,
    timeout: float = 30.0,
    repo: str | None = None,
    token: str | None = None,
    api: str | None = None,
    workflow_path: Path = Path(WORKFLOW_PATH),
    toolchain_path: Path = Path("pion/app/TOOLCHAIN"),
    log=None,
    gh_json_fn=None,
    gh_download_fn=None,
    commits_fn=None,
    diff_fn=None,
    local_tree_fn=None,
) -> dict[str, str]:
    if log is None:
        log = lambda msg: print(msg, file=sys.stderr)
    if os.environ.get("STILLFAIL_NO_MQ_REUSE") == "1":
        log("mq-reuse: disabled via STILLFAIL_NO_MQ_REUSE=1")
        return {"hit": "false"}

    gh_json_fn = gh_json_fn or _gh_json
    gh_download_fn = gh_download_fn or _gh_download
    repo = repo or os.environ.get("GITHUB_REPOSITORY", "")
    token = token or os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN") or ""
    api = (api or os.environ.get("GITHUB_API_URL") or "https://api.github.com").rstrip("/")

    if not repo or not token:
        log("mq-reuse: missing GITHUB_REPOSITORY or GITHUB_TOKEN; falling back to local build")
        return {"hit": "false"}

    deadline = time.monotonic() + max(1.0, float(timeout))
    try:
        current_pion_sha = read_toolchain_sha(toolchain_path)
    except Exception as e:
        log(f"mq-reuse: failed to read {toolchain_path} ({e}); falling back")
        return {"hit": "false"}

    try:
        cands = eligible_ancestors(
            kind=kind,
            max_depth=max_depth,
            workflow_path=workflow_path,
            log=log,
            commits_fn=commits_fn,
            diff_fn=diff_fn,
        )
    except Exception as e:
        log(f"mq-reuse: ancestor scan failed ({type(e).__name__}: {e}); falling back")
        return {"hit": "false"}

    if not cands:
        log("mq-reuse: no local commits found; falling back")
        return {"hit": "false"}

    run_cache: dict[int, dict | None] = {}
    tree_cache: dict[str, str | None] = {}
    for depth, (commit_sha, target_tree) in enumerate(cands):
        if time.monotonic() >= deadline:
            log("mq-reuse: deadline reached before matching artifact")
            return {"hit": "false"}
        want_name = artifact_name_for(kind, target_tree)
        try:
            art_resp = gh_json_fn(
                api,
                f"/repos/{repo}/actions/artifacts?name={urllib.parse.quote(want_name, safe='')}&per_page=10",
                token,
                deadline,
            )
        except Exception as e:
            log(f"mq-reuse: artifacts lookup for {want_name} failed ({type(e).__name__}: {e}); falling back")
            return {"hit": "false"}

        matching_arts = [
            art
            for art in (art_resp.get("artifacts") or [])
            if art.get("name") == want_name and not art.get("expired") and art.get("archive_download_url")
        ]
        matching_arts.sort(key=lambda a: int(a.get("id") or 0), reverse=True)

        for matched_art in matching_arts:
            if time.monotonic() >= deadline:
                log("mq-reuse: deadline reached while verifying candidate artifacts")
                return {"hit": "false"}
            rid = (matched_art.get("workflow_run") or {}).get("id")
            if not isinstance(rid, int):
                continue

            if rid not in run_cache:
                try:
                    run_cache[rid] = gh_json_fn(api, f"/repos/{repo}/actions/runs/{rid}", token, deadline)
                except Exception as e:
                    log(f"mq-reuse: run {rid} lookup failed ({type(e).__name__}: {e})")
                    run_cache[rid] = None
                    continue
            run = run_cache[rid]
            if not _is_valid_mg_run(run, repo):
                continue

            mg_sha = run["head_sha"]
            try:
                mg_tree = _resolve_commit_tree(
                    mg_sha, api, repo, token, deadline, tree_cache, gh_json_fn, local_tree_fn=local_tree_fn
                )
            except Exception as e:
                log(f"mq-reuse: commit {mg_sha[:12]} tree lookup failed ({type(e).__name__}: {e})")
                tree_cache[mg_sha] = None
                continue
            if mg_tree != target_tree:
                continue

            dest.parent.mkdir(parents=True, exist_ok=True)
            stage_root = Path(tempfile.mkdtemp(prefix=f".mq-reuse-{kind}-", dir=str(dest.parent)))
            try:
                zip_path = stage_root / "artifact.zip"
                extract_dir = stage_root / "extracted"
                extract_dir.mkdir(parents=True, exist_ok=True)
                gh_download_fn(str(matched_art["archive_download_url"]), token, zip_path, deadline)
                safe_extract_zip(zip_path, extract_dir)
                verify_extracted_dir(extract_dir, kind, target_tree, current_pion_sha)

                if dest.exists():
                    shutil.rmtree(dest)
                os.replace(extract_dir, dest)
                log(
                    f"mq-reuse: HIT kind={kind} run_id={rid} tree_id={target_tree[:12]} "
                    f"commit={commit_sha[:12]} depth={depth}"
                )
                return {
                    "hit": "true",
                    "run_id": str(rid),
                    "tree_id": target_tree,
                    "artifact_name": want_name,
                }
            except Exception as e:
                log(f"mq-reuse: artifact {want_name} from run {rid} rejected ({type(e).__name__}: {e})")
                continue
            finally:
                shutil.rmtree(stage_root, ignore_errors=True)

    log(f"mq-reuse: MISS kind={kind} (scanned {len(cands)} ancestor(s))")
    return {"hit": "false"}


def _emit_outputs(values: dict[str, str], github_output: str | None) -> None:
    lines = [f"{k}={v}" for k, v in values.items()]
    if github_output:
        with open(github_output, "a", encoding="utf-8") as f:
            for line in lines:
                f.write(line + "\n")
    for line in lines:
        print(line)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Pack or fetch verified merge_group artifacts from pion-ui.yml.")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_pack = sub.add_parser("pack", help="Pack outputs and write manifest.json with per-file SHA-256 digests.")
    p_pack.add_argument("--kind", required=True, choices=sorted(KIND_SPEC))
    p_pack.add_argument("--tree-id", required=True)
    p_pack.add_argument("--pion-sha", required=True)
    p_pack.add_argument("--src-dir", required=True)
    p_pack.add_argument("--out-dir", required=True)
    p_pack.add_argument("--github-output", default=None)

    p_fetch = sub.add_parser("fetch", help="Fetch and verify a merge_group artifact; always fail-open (exit 0).")
    p_fetch.add_argument("--kind", required=True, choices=sorted(KIND_SPEC))
    p_fetch.add_argument("--dest", required=True)
    p_fetch.add_argument("--max-depth", type=int, default=16)
    p_fetch.add_argument("--timeout", type=float, default=30.0)
    p_fetch.add_argument("--repo", default=None)
    p_fetch.add_argument("--workflow-path", default=WORKFLOW_PATH)
    p_fetch.add_argument("--toolchain-path", default="pion/app/TOOLCHAIN")
    p_fetch.add_argument("--github-output", default=None)

    args = parser.parse_args(argv)
    if args.cmd == "pack":
        manifest = pack_artifact(
            kind=args.kind,
            tree_id=args.tree_id,
            pion_sha=args.pion_sha,
            src_dir=Path(args.src_dir),
            out_dir=Path(args.out_dir),
        )
        name = artifact_name_for(args.kind, args.tree_id)
        print(
            f"mq-reuse: packed {len(manifest['files'])} file(s) for {name} -> {args.out_dir}",
            file=sys.stderr,
        )
        _emit_outputs(
            {"artifact_name": name, "tree_id": args.tree_id, "pion_sha": args.pion_sha},
            args.github_output,
        )
        return 0

    if args.cmd == "fetch":
        try:
            res = fetch_artifact(
                kind=args.kind,
                dest=Path(args.dest),
                max_depth=args.max_depth,
                timeout=args.timeout,
                repo=args.repo,
                workflow_path=Path(args.workflow_path),
                toolchain_path=Path(args.toolchain_path),
            )
        except Exception as e:
            print(f"mq-reuse: unexpected error ({type(e).__name__}: {e}); falling back", file=sys.stderr)
            res = {"hit": "false"}
        _emit_outputs(res, args.github_output)
        return 0

    return 2


if __name__ == "__main__":
    raise SystemExit(main())
