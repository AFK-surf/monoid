#!/usr/bin/env python3
"""A branch's station release (pipeline.yml's station under release_smoke: built on ubuntu-24.04, its darwin parts
laid out and signed apart, STILLFAIL_STATION_LAID_OUT) against the beta's packages now in the releases: for each of the
five platforms, the files each package holds and their sizes. A Markdown table on stdout; exit 1 when a package is
missing, holds no files, or holds another set of files than the beta's (the branch and the beta are a few commits
apart; a file added or taken out by those commits shows here as one, by name), or when the feed does not name all five.

    station_release_compare.py RELEASE_DIR [RELEASES_URL]
"""
import base64
import io
import json
from pathlib import Path
import sys
import tarfile
import urllib.request
import zipfile

PLATFORMS = ['darwin-arm64', 'linux-x64', 'linux-arm64', 'win32-x64', 'win32-arm64']


def package(platform):
    return f'stillfail-station-{platform}.zip' if platform.startswith('win32-') else f'stillfail-station-{platform}.tar.gz'


def files(data, name):
    """Each regular file's path and size, and each file's mode where it says one (the tarballs)."""
    if name.endswith('.zip'):
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            return {i.filename: (i.file_size, None) for i in z.infolist() if not i.is_dir()}
    with tarfile.open(fileobj=io.BytesIO(data), mode='r:gz') as t:
        return {m.name: (m.size, m.mode & 0o111) for m in t.getmembers() if m.isfile()}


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
        a, b = files(ours, name), files(theirs, name)
        only_a, only_b = sorted(set(a) - set(b)), sorted(set(b) - set(a))
        modes = sorted(f for f in set(a) & set(b) if a[f][1] != b[f][1])
        changes = sorted(((a[f][0] - b[f][0], f) for f in set(a) & set(b) if a[f][0] != b[f][0]), key=lambda c: -abs(c[0]))
        top = ', '.join(f'`{f.split("/")[-1]}` {d:+,} B' for d, f in changes[:3]) or 'none'
        mb = lambda n: f'{n / 1e6:.1f} MB'
        print(f'| {platform} | {mb(len(ours))} / {mb(len(theirs))} | {len(a)} / {len(b)} | '
              f'{" ".join(f"`{f}`" for f in only_a) or "none"} | {" ".join(f"`{f}`" for f in only_b) or "none"} | '
              f'{" ".join(f"`{f}`" for f in modes) or "none"} | {top} |')
        if not a or only_a or only_b or modes:
            bad.append(platform)
    # (the feed's words, release-sign.ts: base64url JSON whose builds name each platform's archive)
    try:
        words = json.loads((Path(release_dir) / 'station-beta.json').read_text())['release']
        named = sorted(json.loads(base64.urlsafe_b64decode(words + '=' * (-len(words) % 4)))['builds'])
    except (OSError, KeyError, ValueError) as e:
        named = []
        print(f'\nThe feed (station-beta.json) cannot be read: {e}')
    print(f'\nThe feed (station-beta.json, unsigned on a branch) names: {", ".join(named) or "nothing"}')
    if not set(PLATFORMS) <= set(named):
        bad.append('the feed')
    if bad:
        print(f'\nDiffers: {", ".join(bad)}')
        sys.exit(1)


if __name__ == '__main__':
    main(*sys.argv[1:3])
