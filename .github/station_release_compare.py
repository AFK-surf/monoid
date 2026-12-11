#!/usr/bin/env python3
"""A branch's station release (pipeline.yml's station under release_smoke: built on ubuntu-24.04, its darwin parts
laid out and signed apart, STILLFAIL_STATION_LAID_OUT) against the beta's packages now in the releases: for each of the
five platforms, the files each package holds and their sizes. A Markdown table on stdout; exit 1 when a package is
missing, holds no files, or holds another set of files than the beta's (the branch and the beta are a few commits
apart; a file added or taken out by those commits shows here as one, by name), or when the feed is not this commit's.
Not counted as files: the AppleDouble entries (`._name`) a Mac's tar writes into the beta's darwin package for extended
attributes (the runner's com.apple.provenance), which a Mac folds back into attributes; one in the branch's is a file
(scripts/native.ts dropAppleDouble) and differs. Nor the PostHog key (dist/admin/posthog.json), main's secret alone.

    station_release_compare.py RELEASE_DIR [RELEASES_URL]
"""
import base64
import io
import json
import os
from pathlib import Path
import sys
import tarfile
import urllib.request
import zipfile

PLATFORMS = ['darwin-arm64', 'linux-x64', 'linux-arm64', 'win32-x64', 'win32-arm64']


def package(platform):
    return f'stillfail-station-{platform}.zip' if platform.startswith('win32-') else f'stillfail-station-{platform}.tar.gz'


POSTHOG = 'stillfail/dist/admin/posthog.json'


def files(data, name, metadata=False):
    """Each regular file's path and size, and each file's mode where it says one (the tarballs); with metadata, a Mac
    tar's AppleDouble entries left out (their count returned beside)."""
    if name.endswith('.zip'):
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            return {i.filename: (i.file_size, None) for i in z.infolist() if not i.is_dir()}, 0
    out, doubles = {}, 0
    with tarfile.open(fileobj=io.BytesIO(data), mode='r:gz') as t:
        for m in t.getmembers():
            if not m.isfile():
                continue
            if metadata and m.name.rsplit('/', 1)[-1].startswith('._') and t.extractfile(m).read(4) == b'\x00\x05\x16\x07':
                doubles += 1
                continue
            out[m.name] = (m.size, m.mode & 0o111)
    return out, doubles


def main(release_dir, releases='https://app.still.fail/releases'):
    beta = Path(release_dir) / 'beta'
    bad = []
    print('| platform | package, branch / beta | files, branch / beta | only in branch | only in beta | executable bits differ | largest size changes |')
    print('|---|---|---|---|---|---|---|')
    for platform in PLATFORMS:
        name = package(platform)
        try:
            ours = (beta / name).read_bytes()
        except OSError:
            print(f'| {platform} | MISSING | | | | | |')
            bad.append(platform)
            continue
        # (with curl's agent: the releases' front refuses Python's default one)
        ask = urllib.request.Request(f'{releases}/beta/{name}', headers={'User-Agent': 'curl/8'})
        with urllib.request.urlopen(ask, timeout=60) as r:
            theirs = r.read()
        a, _ = files(ours, name)
        b, doubles = files(theirs, name, metadata=True)
        b.pop(POSTHOG, None)
        only_a, only_b = sorted(set(a) - set(b)), sorted(set(b) - set(a))
        modes = sorted(f for f in set(a) & set(b) if a[f][1] != b[f][1])
        changes = sorted(((a[f][0] - b[f][0], f) for f in set(a) & set(b) if a[f][0] != b[f][0]), key=lambda c: -abs(c[0]))
        top = ', '.join(f'`{f.split("/")[-1]}` {d:+,} B' for d, f in changes[:3]) or 'none'
        mb = lambda n: f'{n / 1e6:.1f} MB'
        print(f'| {platform} | {mb(len(ours))} / {mb(len(theirs))} | {len(a)} / {len(b)}{f" (+{doubles} AppleDouble)" if doubles else ""} | '
              f'{" ".join(f"`{f}`" for f in only_a) or "none"} | {" ".join(f"`{f}`" for f in only_b) or "none"} | '
              f'{" ".join(f"`{f}`" for f in modes) or "none"} | {top} |')
        if not a or only_a or only_b or modes:
            bad.append(platform)
    # (the feed, release-sign.ts: unsigned, as a branch's is, it holds only the version, build and commit; signed, its
    # words, base64 JSON whose builds name each platform's archive)
    try:
        feed = json.loads((Path(release_dir) / 'station-beta.json').read_text())
        words = feed.get('release')
        named = sorted(json.loads(base64.b64decode(words))['builds']) if words else None
    except (OSError, KeyError, ValueError) as e:
        feed, named = {}, None
        print(f'\nThe feed (station-beta.json) cannot be read: {e}')
    commit = os.environ.get('GITHUB_SHA')
    print(f'\nThe feed (station-beta.json): {feed.get("version")}, build {feed.get("build")}, commit {feed.get("commit")}, '
          + (f'names {", ".join(named) or "nothing"}' if named is not None else 'unsigned (names no builds)'))
    if not feed.get('version') or not feed.get('build') or (commit and feed.get('commit') != commit) \
            or (named is not None and not set(PLATFORMS) <= set(named)):
        bad.append('the feed')
    if bad:
        print(f'\nDiffers: {", ".join(bad)}')
        sys.exit(1)


if __name__ == '__main__':
    main(*sys.argv[1:3])
