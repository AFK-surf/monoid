#!/usr/bin/env python3
"""What workflows/station-sign-parity.yml checks on a Mac: the station's darwin parts as rcodesign signed them
(.github/sign_rcodesign.py) against the same parts of the released beta (codesign, .github/sign-station.sh), part by
part. A Markdown table on stdout; exit 1 on any difference, or any read that says nothing.

    station_sign_parity.py NEW_STILLFAIL_DIR SHIPPED_STILLFAIL_DIR

Both sides must be AFK's Developer ID (team TEAM, leaf AUTHORITY) by the same certificate chain (each certificate's
SHA-256, in order), say the same requirement, entitlements and -dvvv fields, and verify (--strict --deep). Not compared,
as they differ by design: the CDHash and the CodeDirectory's size and page count (rcodesign hashes 4 KB pages, codesign
16 KB), the signature's size and time. One exception: the Helper's Contents/Resources/stillfail-duo-hid, which codesign
leaves ad hoc and rcodesign signs, must be ad hoc in the beta and AFK's, under the same identifier, here; the Helper's
seal (its files' names) is compared without the hashes that change with it.
"""
import hashlib
from pathlib import Path
import plistlib
import re
import subprocess
import sys
import tempfile

TEAM = 'D9AAN3VJK8'
AUTHORITY = f'Developer ID Application: AFK AI, Inc. ({TEAM})'
HELPER = 'station/still.fail Helper.app'
DUO = f'{HELPER}/Contents/Resources/stillfail-duo-hid'
PARTS = ['mesh/target/release/stillfail-station', 'station/stillfail-runner', 'station/mesh.node',
         'rescue/stillfail-rescue', 'station/stillfail-station-pion', 'station/stillfail-cli',
         f'{HELPER}/Contents/MacOS/agent-desktop', f'{HELPER}/Contents/MacOS/agent-desktop-macos-helper', HELPER]
FIELDS = ('Identifier', 'Format', 'CodeDirectory', 'Hash type', 'Hash choices', 'Authority', 'TeamIdentifier',
          'Info.plist', 'Runtime', 'Timestamp', 'Sealed Resources', 'Internal requirements count')


def codesign(*args):
    got = subprocess.run(['codesign', *args], capture_output=True, text=True)
    return got.returncode, got.stdout + got.stderr


def fields(path):
    """-dvvv's lines that say what a signature is (the CodeDirectory's without its size and page count)."""
    code, said = codesign('-dvvv', str(path))
    lines = [l for l in said.splitlines() if l.split('=')[0] in FIELDS]
    lines = [re.sub(r' (size=\d+|hashes=\d+\+\d+)', '', l) if l.startswith('CodeDirectory') else l for l in lines]
    return code, lines


def chain(path):
    """The SHA-256 of each certificate of its signature, leaf first."""
    with tempfile.TemporaryDirectory() as d:
        code, _ = codesign('-d', f'--extract-certificates={d}/c.', str(path))
        found = sorted(Path(d).glob('c.*'), key=lambda p: int(p.suffix[1:]))
        return code, [hashlib.sha256(p.read_bytes()).hexdigest() for p in found]


def requirement(path):
    code, said = codesign('-d', '-r-', str(path))
    return code, [l for l in said.splitlines() if l.startswith('designated =>')]


def entitlements(path):
    return codesign('-d', '--entitlements', '-', '--xml', str(path))


def afk(lines, chain_):
    """Whether -dvvv says AFK's Developer ID, its team, a three-certificate chain."""
    authorities = [l for l in lines if l.startswith('Authority=')]
    return (f'TeamIdentifier={TEAM}' in lines and authorities[:1] == [f'Authority={AUTHORITY}']
            and len(chain_) == 3)


def seal(root):
    try:
        with open(root / HELPER / 'Contents/_CodeSignature/CodeResources', 'rb') as f:
            plist = plistlib.load(f)
    except OSError:
        return None
    return {k: sorted(plist.get(k, {})) for k in ('files', 'files2')}


def main(new, shipped):
    new, shipped = Path(new), Path(shipped)
    bad = []
    print('| part | -dvvv fields | certificate chain | requirement | entitlements | verify, new / beta |')
    print('|---|---|---|---|---|---|')
    for part in PARTS:
        row = []
        (fn_code, fn), (fs_code, fs) = fields(new / part), fields(shipped / part)
        (cn_code, cn), (cs_code, cs) = chain(new / part), chain(shipped / part)
        (rn_code, rn), (rs_code, rs) = requirement(new / part), requirement(shipped / part)
        (en_code, en), (es_code, es) = entitlements(new / part), entitlements(shipped / part)
        vn, _ = codesign('--verify', '--strict', '--deep', str(new / part))
        vs, _ = codesign('--verify', '--strict', '--deep', str(shipped / part))
        reads_ok = all(c == 0 for c in (fn_code, fs_code, cn_code, cs_code, rn_code, rs_code, en_code, es_code))
        row.append('equal' if fn == fs and fn else 'DIFFERS: ' + ' '.join(sorted(set(fn) ^ set(fs))))
        row.append('equal, AFK' if cn == cs and afk(fn, cn) and afk(fs, cs) else 'DIFFERS or not AFK')
        row.append('equal' if rn == rs and len(rn) == 1 else 'DIFFERS or unread')
        row.append('equal' if en == es else 'DIFFERS')
        row.append(f'{"ok" if vn == 0 else "FAILS"} / {"ok" if vs == 0 else "FAILS"}')
        if not reads_ok:
            row[0] = 'UNREAD'
        if not reads_ok or any(c.startswith(('DIFFERS', 'UNREAD')) for c in row[:4]) or vn or vs:
            bad.append(part)
        print(f'| `{part.split("/")[-1]}` | ' + ' | '.join(row) + ' |')
    # The Helper's seal: the same files, whatever their hashes.
    seal_ok = seal(new) is not None and seal(new) == seal(shipped) and seal(new)['files2']
    print(f'\nThe Helper\'s seal (the names of its files): {"equal" if seal_ok else "DIFFERS"}')
    if not seal_ok:
        bad.append('the Helper\'s seal')
    # stillfail-duo-hid: ad hoc in the beta, AFK's here, the same identifier.
    (_, dn), (_, ds) = fields(new / DUO), fields(shipped / DUO)
    _, dcn = chain(new / DUO)
    _, adhoc = codesign('-dv', str(shipped / DUO))
    ident = lambda lines: [l for l in lines if l.startswith('Identifier=')]
    duo_ok = ('Signature=adhoc' in adhoc.splitlines() and ident(dn) == ident(ds) and ident(dn) and afk(dn, dcn)
              and codesign('--verify', '--strict', str(new / DUO))[0] == 0)
    print(f'`stillfail-duo-hid`: beta ad hoc, here AFK\'s under {ident(dn)}: {"yes" if duo_ok else "NO"}')
    if not duo_ok:
        bad.append('stillfail-duo-hid')
    print()
    for part in PARTS:
        print(f'`{part.split("/")[-1]}`: {" ".join(requirement(new / part)[1])}')
    if bad:
        print(f'\nDiffers: {", ".join(bad)}')
        sys.exit(1)


if __name__ == '__main__':
    main(*sys.argv[1:3])
