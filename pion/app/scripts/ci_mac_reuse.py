"""Reuse only the executable from a successful main push. Build the rest of the app here."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile
import time
import urllib.request
import zipfile

import ci_mq_artifact as mq

WORKFLOW = ".github/workflows/pipeline.yml"
BINARY = "youdid.wtf.app/Contents/MacOS/youdid.wtf"
MANIFEST = "mac-reuse-manifest.json"
DEST = Path("pion/app/out/pion-ui/macos/stillfail")
LIMIT = 256 * 1024 * 1024


def compatible(paths):
    if not all(os.getenv(key, "").strip() for key in ("SHELL_KEY", "GHOSTTY_VT_KEY")):
        return False
    try:
        workflow = Path(WORKFLOW).read_text(encoding="utf-8")
        blocks = re.findall(r"^          SPARSE_PATHS: &pipeline-desktop-build-paths \|\n"
                            r"((?:            .*\n|\n)+)", workflow, re.MULTILINE)
        if len(blocks) != 1:
            return False
        rules = [line[12:] for line in blocks[0].splitlines() if line.strip()]
        if not any(not line.startswith(("#", "!")) for line in rules):
            return False
        # Let Git apply the same ordered non-cone patterns to both added and deleted paths.
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8") as patterns:
            patterns.write("\n".join(rules) + "\n")
            patterns.flush()
            matches = subprocess.check_output(
                ["git", "sparse-checkout", "check-rules", "--no-cone", "-z", "--rules-file", patterns.name],
                input=b"".join(path.encode() + b"\0" for path in paths), timeout=5)
            return not matches
    except (OSError, UnicodeError, subprocess.SubprocessError):
        return False


def git(*args):
    return subprocess.check_output(["git", *args], timeout=5).decode("utf-8")


def metadata(sha):
    return dict(schema_version=1, kind="mac-arm64", commit_sha=sha,
                tree_sha=git("rev-parse", sha + "^{tree}").strip(),
                pion_sha=mq.read_toolchain_sha("pion/app/TOOLCHAIN"),
                shell_key=os.environ["SHELL_KEY"], ghostty_vt_key=os.environ["GHOSTTY_VT_KEY"],
                macos_min="12.0", binary_path=BINARY)


def write_manifest():
    data = metadata(git("rev-parse", "HEAD").strip())
    data["binary_sha256"] = mq.sha256_file(Path("pion/app/out/mac") / BINARY)
    path = Path(os.environ["RUNNER_TEMP"]) / "mac-unsigned" / MANIFEST
    path.write_text(json.dumps(data, sort_keys=True) + "\n")


def regular(item, maximum):
    # GitHub's ZIP writer may supply permissions without a Unix file type.
    if (item.is_dir() or stat.S_IFMT(item.external_attr >> 16) not in (0, stat.S_IFREG)
            or item.orig_filename != item.filename or not 0 < item.file_size <= maximum):
        raise ValueError("unexpected ZIP member type or size")


def copy_bounded(src, dst, digest=None):
    total = 0
    while chunk := src.read(256 * 1024):
        total += len(chunk)
        if total > LIMIT:
            raise ValueError("artifact stream too large")
        if digest is not None:
            digest.update(chunk)
        dst.write(chunk)


def unpack(archive, expected, output):
    with zipfile.ZipFile(archive) as outer:
        if sorted(outer.namelist()) != sorted([MANIFEST, "bundle.zip"]):
            raise ValueError("unexpected artifact members")
        regular(outer.getinfo(MANIFEST), 4096)
        regular(outer.getinfo("bundle.zip"), LIMIT)
        data = json.loads(outer.read(MANIFEST))
        digest = data.pop("binary_sha256")
        if type(data["schema_version"]) is not int or data != expected:
            raise ValueError("manifest does not match inputs")
        # A seekable temporary file holds the inner ZIP. Never extract the app tree.
        with tempfile.TemporaryFile() as bundle, outer.open("bundle.zip") as src:
            copy_bounded(src, bundle)
            with zipfile.ZipFile(bundle) as inner:
                if inner.namelist().count(BINARY) != 1:
                    raise ValueError("missing or duplicate executable")
                parents = {str(p) for p in Path(BINARY).parents}
                for item in inner.infolist():
                    name = item.filename
                    if (name.startswith("/") or "\\" in name or ".." in name.split("/")
                            or item.orig_filename != name):
                        raise ValueError("invalid bundle path")
                    if name.rstrip("/") in parents and (
                            not item.is_dir() or stat.S_IFMT(item.external_attr >> 16) not in (0, stat.S_IFDIR)):
                        raise ValueError("invalid executable parent")
                regular(inner.getinfo(BINARY), LIMIT)
                h = hashlib.sha256()
                with inner.open(BINARY) as src, output.open("wb") as dst:
                    copy_bounded(src, dst, h)
                if h.hexdigest() != digest:
                    raise ValueError("executable digest mismatch")


def trusted(run, repo):
    return (run["repository"]["full_name"] == repo == run["head_repository"]["full_name"]
            and run["path"] == WORKFLOW and run["event"] in ("schedule", "workflow_dispatch") and run["head_branch"] == "main"
            and run["status"] == "completed" and run["conclusion"] == "success")


def lookup(output):
    deadline = time.monotonic() + 19
    repo = os.environ["GITHUB_REPOSITORY"]
    api = os.environ["GITHUB_API_URL"]
    token = os.environ["GH_TOKEN"]
    base = f"/repos/{repo}/actions"

    def get(path):
        return mq._gh_json(api, base + path, token, deadline)

    commits = git("rev-list", "--first-parent", "--max-count=64", "HEAD").splitlines()
    runs = get("/workflows/pipeline.yml/runs?branch=main&status=success&per_page=100")
    by_sha = {}
    for run in runs["workflow_runs"]:
        if trusted(run, repo):
            # Newest first. The oldest of a commit built it: later half hours found it released and built nothing.
            by_sha[run["head_sha"]] = int(run["id"])
    for sha in commits:
        if sha not in by_sha:
            continue
        paths = git("diff", "--no-renames", "--name-only", "-z", sha + "..HEAD").split("\0")
        if not compatible([p for p in paths if p]):
            print(f"{sha}: changed or unknown build inputs")
            continue
        name = "mac-unsigned-" + sha
        artifacts = get(f"/runs/{by_sha[sha]}/artifacts?name={name}")["artifacts"]
        for artifact in artifacts:
            if (artifact["name"] != name or artifact["expired"] is not False
                    or not 0 < artifact["size_in_bytes"] <= LIMIT):
                continue
            url = f"{api}{base}/artifacts/{int(artifact['id'])}/zip"
            archive = output.with_suffix(".zip")
            req = urllib.request.Request(url, headers={"Authorization": "Bearer " + token})
            with mq._make_opener().open(req, timeout=10) as src, archive.open("wb") as dst:
                copy_bounded(src, dst)
            unpack(archive, metadata(sha), output)
            print(f"Reusing macOS executable from {sha}")
            return True
    print("No eligible main artifact")
    return False


def fetch():
    hit = False
    try:
        if os.getenv("STILLFAIL_NO_MAC_REUSE") == "1":
            print("Mac reuse disabled")
        else:
            DEST.parent.mkdir(parents=True, exist_ok=True)
            # Bound DNS, redirects, all reads and validation together. Only the parent installs the result.
            with tempfile.TemporaryDirectory(dir=DEST.parent) as temp:
                candidate = Path(temp) / "candidate"
                result = subprocess.run([sys.executable, __file__, "lookup", str(candidate)], timeout=19)
                if result.returncode == 0:
                    candidate.chmod(0o755)
                    candidate.replace(DEST)
                    hit = True
                else:
                    print("Mac reuse missed, building locally")
    except Exception as error:
        print(f"Mac reuse unavailable: {type(error).__name__}")
    with open(os.environ["GITHUB_OUTPUT"], "a") as out:
        print("hit=" + str(hit).lower(), file=out)


if __name__ == "__main__":
    if sys.argv[1:] == ["write-manifest"]:
        write_manifest()
    elif sys.argv[1:] == ["fetch"]:
        fetch()
    elif len(sys.argv) == 3 and sys.argv[1] == "lookup":
        try:
            sys.exit(0 if lookup(Path(sys.argv[2])) else 1)
        except Exception as error:
            print(f"Mac artifact lookup failed: {type(error).__name__}")
            sys.exit(1)
    else:
        sys.exit("usage: ci_mac_reuse.py fetch|write-manifest")
