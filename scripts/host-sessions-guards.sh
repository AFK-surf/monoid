#!/bin/bash
# After an `--affected-from` run of the Mac's `host_sessions` tests whose output is SAID: run the 18 tests that read the
# Mac itself (runtime, symlinks, sockets, PTY, permissions) where that run skipped any test. No snapshot says how the
# machine stands. (The tests that scan sources live in host_static_guards.) What they say goes to GUARDS, which is not
# there where they had run already. `pipeline.yml` and `macos-pion-cache.yml` give both to `ci_core_reach.py check`.
# Usage: host-sessions-guards.sh SAID GUARDS
set -euo pipefail
said=$1 guards=$2
rm -f "$guards"
if python3 - "$said" <<'PY'
import json, sys
path = sys.argv[1]
try:
    lines = open(path, encoding="utf-8", errors="replace").read().splitlines()
except OSError:
    sys.exit(1)
for line in reversed(lines):
    if not line.startswith('{"ok":'):
        continue
    try:
        d = json.loads(line)
    except ValueError:
        sys.exit(1)
    sel = d.get("selection")
    pkgs = sel.get("packages") if isinstance(sel, dict) else None
    if d.get("ok") is not True or not isinstance(sel, dict) or sel.get("mode") != "affected":
        sys.exit(1)
    if not isinstance(pkgs, list) or not pkgs:
        sys.exit(1)
    if not any(isinstance(p, dict) and p.get("package") == "host_sessions" for p in pkgs):
        sys.exit(1)
    cand_sum = 0
    for p in pkgs:
        if not isinstance(p, dict):
            sys.exit(1)
        c = p.get("candidates")
        s = p.get("selected")
        k = p.get("skipped")
        if not (isinstance(c, int) and c > 0 and s == c and k == 0):
            sys.exit(1)
        cand_sum += c
    if d.get("total") != cand_sum:
        sys.exit(1)
    print(f"[host-sessions-guards] skipped (affected-v1 ran {cand_sum}/{cand_sum} tests, skipped=0)")
    sys.exit(0)
sys.exit(1)
PY
then
  exit 0
fi
rc=0
PION_NO_PROVENANCE=1 pionc test --json --timings --package host_sessions pion/station-host --jobs 8 \
  --filter "parity(skills-list): every built-in station skill has valid YAML frontmatter" \
  --filter "pty_descendant_pids finds grandchild process on linux and darwin and leaves no orphans" \
  --filter "parity(accounts-login): Kiro/Agy/Devin interactive PTY flows" \
  --filter "uploads_of and stage_connect_files handle symlinked data root (macOS /tmp -> /private/tmp)" \
  --filter "in-process agy machine import snapshots SQLite, streams UTF-8 across 64 KiB boundary, publishes via hard links" \
  --filter "a Codex session's rollouts are copied under the station's transcripts, rejecting traversal, symlinks" \
  --filter "1 MiB multi-chunk line reassembles whole, acks exact offset, and >104B data dir uses short socket" \
  --filter "B7 F-19: real machine_stats_json populates swapUsedBytes per platform contract" \
  --filter "a profile's Claude Code is kept off the keychain on a Mac alone" \
  --filter "parity(projects-jsonl-and-sync): chmod 0600 PROJECTS.jsonl is refused" \
  --filter "parity(hub-parts): agent_skills errno fail-closed on parent/SKILL.md chmod 000" \
  --filter "R13 P1-1/P1-2/P2-1: disk runners truth, hold_for_move/Moved detach, cancel-drain SpawnedOutcome, and unreadable runners dir fail-closed" \
  --filter "McpServers persists pending confirmation cards across restarts with 0600 mode and scrubbed secrets" \
  --filter "McpServers handles reconcile_startup, stale close_card, chmod errors, set-aside, and async WaitPool writes" \
  --filter "skill_file reads shared files beneath root and refuses symlinks, traversal and private files" \
  --filter "station workspace paths survive realpath, upload, and a second quote" \
  --filter "r2 p1-2: bring_back_target_path rejects symlinked station-back without creating dirs" \
  --filter "pool logins classify missing runtime CLI (spawn ENOENT and exit 127)" \
  > "$guards" 2>&1 || rc=$?
if [ "$rc" -ne 0 ]; then
  tail -n 40 "$guards"
  exit "$rc"
fi
python3 - "$guards" <<'PY'
import json, sys
found = False
for line in reversed(open(sys.argv[1], encoding="utf-8", errors="replace").read().splitlines()):
    if line.startswith('{"ok":'):
        d = json.loads(line)
        assert d.get("ok") is True and d.get("total", 0) >= 18, f"bad guard result: ok={d.get('ok')!r} total={d.get('total')!r}"
        t = d.get("timings") or {}
        print(f"[host-sessions-guards] ok={d.get('ok')} passed={d.get('passed')}/{d.get('total')} build_ms={t.get('build_ms')} run_ms={t.get('run_ms')}")
        found = True
        break
assert found, "missing JSON summary line"
PY
