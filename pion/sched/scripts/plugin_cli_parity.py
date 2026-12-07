#!/usr/bin/env python3
"""Holds `stillfail-sched decide --plugin ... [--shadow-plugin ...]` to `sched_plugin` in process, byte for byte.

`stillfail-sched plugin-conformance <vectors> --emit` prints, for every case, the command line and input of the case
and the output `sched_plugin` gives it in process; each command is then run as its own process and must print exactly
that output. Run from the repository's root (the vectors' plugin paths are from there).

usage: plugin_cli_parity.py <stillfail-sched> [<vectors.json>]
"""

import json
import subprocess
import sys


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    exe = sys.argv[1]
    vectors = sys.argv[2] if len(sys.argv) > 2 else "pion/sched/vectors/plugin_conformance.json"
    emitted = subprocess.run([exe, "plugin-conformance", vectors, "--emit"], capture_output=True, check=True)
    lines = emitted.stdout.decode().splitlines()
    if not lines:
        sys.exit("plugin_cli_parity: no cases emitted")
    bad = []
    for line in lines:
        case = json.loads(line)
        run = subprocess.run([exe] + case["args"], input=case["input"].encode(), capture_output=True)
        got = run.stdout.decode()
        if got != case["output"] + "\n":
            bad.append(case["name"] + ": exit " + str(run.returncode) + ", " + (got[:300] or run.stderr.decode()[:300]))
    if bad:
        sys.exit("plugin_cli_parity: the CLI differs from sched_plugin:\n  " + "\n  ".join(bad))
    print("plugin_cli_parity: %d cases, CLI == in-process byte for byte" % len(lines))


if __name__ == "__main__":
    main()
