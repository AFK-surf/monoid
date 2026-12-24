#!/usr/bin/env python3
"""The station's darwin parts signed off a Mac (.github/sign-station.sh where STILLFAIL_SIGN_P12 is set: on Linux,
workflows/station-sign-parity.yml), with rcodesign (indygreg/apple-platform-rs' apple-codesign, .github/rcodesign.sh) and a
.p12 of the same Developer ID identity the keychain holds, so what macOS granted them (the launcher's Local Network
grant: by the designated requirement, team and identifier, never the hash) stays across releases.

    sign_rcodesign.py FILE IDENTIFIER [FILE IDENTIFIER]…    the pairs sign-station.sh takes, in its order

What differs from codesign (compared on the same parts, a throwaway identity, before it was used):
- A Mach-O is hashed in 4 KB pages (codesign's 16 KB on Apple silicon): the CDHash differs, the requirement does not.
- A bundle is signed whole: its Mach-Os are signed with it (here under the identifiers their own pairs give, by
  rcodesign's scoped settings), the one in its Resources too (the Helper's stillfail-duo-hid, ad hoc under codesign).
The hardened runtime and Apple's timestamp (rcodesign's default server), and no entitlements but the Helper's own
(station/native/helper/entitlements.plist, the bundle's main program's alone): as codesign signs them here.
The runtime flag is said for each Mach-O of a bundle by its path: unscoped, rcodesign 0.29.0 gives it to the bundle's
main program alone. The one in its Resources is not said, so it has no flag.
"""
import os
from pathlib import Path
import subprocess
import sys


HELPER = 'fail.still.helper'
TEAM = 'D9AAN3VJK8'
ENTITLEMENTS = Path(__file__).resolve().parents[1] / 'station/native/helper/entitlements.plist'


def main(args):
    if len(args) < 2 or len(args) % 2:
        sys.exit('usage: sign_rcodesign.py FILE IDENTIFIER [FILE IDENTIFIER]…')
    rcodesign = os.environ.get('RCODESIGN', 'rcodesign')
    key = ['--p12-file', os.environ['STILLFAIL_SIGN_P12'],
           '--p12-password-file', os.environ['STILLFAIL_SIGN_P12_PASSWORD_FILE']]
    pairs = [(Path(args[i]), args[i + 1]) for i in range(0, len(args), 2)]
    bundles = [path for path, _ in pairs if path.is_dir()]
    within = lambda path, bundle: bundle in path.parents
    for path, identifier in pairs:
        if any(within(path, bundle) for bundle in bundles):
            continue  # signed with its bundle, below
        inner = [(i, i_identifier) for i, i_identifier in pairs if within(i, path)]
        scoped = [a for i, i_identifier in inner for a in (
            '--binary-identifier', f'{i.relative_to(path)}:{i_identifier}',
            '--code-signature-flags', f'{i.relative_to(path)}:runtime')]
        subprocess.run([rcodesign, 'sign', *key, '--code-signature-flags', 'runtime', '--binary-identifier', identifier,
                        *(['--entitlements-xml-file', str(ENTITLEMENTS)] if identifier == HELPER else []),
                        *scoped, str(path)], check=True, stdout=subprocess.DEVNULL)
        # (what it wrote read back: each its identifier, a CMS signature, the runtime flag and a timestamp. `rcodesign
        # verify` says itself it is not to be trusted, and codesign --verify needs a Mac)
        said = subprocess.run([rcodesign, 'print-signature-info', str(path)], check=True, capture_output=True,
                              text=True).stdout
        for name in [identifier] + [i_identifier for _, i_identifier in inner]:
            if f'identifier: {name}\n' not in said:
                sys.exit(f'sign_rcodesign.py: {path} does not say identifier {name} after signing')
        if identifier == HELPER:
            if 'com.apple.security.device.audio-input' not in said:
                sys.exit(f'sign_rcodesign.py: {path} does not say its entitlement after signing')
            if f'team_name: {TEAM}\n' not in said:
                sys.exit(f'sign_rcodesign.py: {path} does not say team {TEAM} after signing')
        for what, line in (('CMS signature', 'slot: CMS Signature'),
                           ('hardened runtime flag', 'flags: CodeSignatureFlags(RUNTIME)'),
                           ('timestamp', 'time_stamp_token:')):
            if said.count(line) < 1 + len(inner):
                sys.exit(f'sign_rcodesign.py: {path} is missing a {what} after signing')


if __name__ == '__main__':
    main(sys.argv[1:])
