#!/bin/sh
# Run Tamarin on each file with --prove. Give each missing result its own minute.
# For planted mistakes, --stop-on-trace=SEQDFS stops at the first counterexample.
# Run up to four processes by default and print results in declaration order.
set -eu
cd "$(dirname "$0")"

# Separate fields with ASCII US because replacements can span lines or be empty.
plant()  { printf '%s\037' lock "$@"; }
plantp() { printf '%s\037' person "$@"; }
plantr() { printf '%s\037' retire "$@"; }
cases() {
plant "a station takes an entry unsigned" each_key_taken_as_its_signer_approved \
  "In(<'device', pkNew, pk(signer), sign(<'device', pkNew>, signer)>)" "In(<'device', pkNew, pk(signer)>)"
plant "a device approves a key it was shown no code of" approved_only_as_shown \
  "In(pkNew), !Shown(h(pkNew)) ]" "In(pkNew) ]"
plant "a binding taken on an approval's signature (no tag of its own)" bound_only_as_proved \
  "In(<'bind', log, pk(signer), sign(<'bind', log>, signer)>) ]" "In(<'bind', log, pk(signer), sign(<'device', log>, signer)>) ]"
plant "a vault's key sealed to a box key no device certified" sealed_to_certified \
  "In(<'box', boxPub, pk(d), sign(<'box', boxPub>, d)>)" "In(<'box', boxPub, pk(d)>)"
plant "a verifier takes a reset receipt unsigned" reset_receipt_is_stations \
  "Eq(verify(sig, <'lock_reset', \$ws, stPk, \$gen, at>, stPk), true)," ""
plant "a reset receipt omits ws binding (cross-workspace replay)" reset_receipt_is_stations \
  "[ In(<'lock_reset', \$ws, stPk, \$gen, at, sig>) ]
  --[ Eq(verify(sig, <'lock_reset', \$ws, stPk, \$gen, at>, stPk), true)," \
  "[ In(<'lock_reset', \$ws, stPk, \$gen, at, sig>), In(otherWs) ]
  --[ Eq(verify(sig, <'lock_reset', otherWs, stPk, \$gen, at>, stPk), true),"
plant "a reset receipt omits genesis binding (cross-genesis replay)" reset_receipt_is_stations \
  "[ In(<'lock_reset', \$ws, stPk, \$gen, at, sig>) ]
  --[ Eq(verify(sig, <'lock_reset', \$ws, stPk, \$gen, at>, stPk), true)," \
  "[ In(<'lock_reset', \$ws, stPk, \$gen, at, sig>), In(otherGen) ]
  --[ Eq(verify(sig, <'lock_reset', \$ws, stPk, otherGen, at>, stPk), true),"
plant "a verifier checks a reset receipt against a key other than the named station" reset_receipt_is_stations \
  "[ In(<'lock_reset', \$ws, stPk, \$gen, at, sig>) ]
  --[ Eq(verify(sig, <'lock_reset', \$ws, stPk, \$gen, at>, stPk), true)," \
  "[ In(<'lock_reset', \$ws, stPk, \$gen, at, sig>), In(otherPk) ]
  --[ Eq(verify(sig, <'lock_reset', \$ws, stPk, \$gen, at>, otherPk), true),"
plant "a reset receipt reuses another station signature tag" reset_receipt_is_stations \
  "verify(sig, <'lock_reset', \$ws, stPk, \$gen, at>, stPk)" \
  "verify(sig, <'station_other', <\$ws, stPk, \$gen, at>>, stPk)"
plant "a station takes a succession of another moved chain (no old genesis bound)" moved_return_only_by_active_owner \
  "In(<'ws_succeed', ws, old, new, pk(o), sign(<'ws_succeed', ws, old, new>, o)>) ]" \
  "In(<'ws_succeed', ws, old, new, pk(o), sign(<'ws_succeed', ws, otherOld, new>, o)>), In(otherOld) ]"
plant "a station takes a succession of another workspace (no workspace bound)" moved_return_only_by_active_owner \
  "In(<'ws_succeed', ws, old, new, pk(o), sign(<'ws_succeed', ws, old, new>, o)>) ]" \
  "In(<'ws_succeed', ws, old, new, pk(o), sign(<'ws_succeed', otherWs, old, new>, o)>), In(otherWs) ]"
plant "a station takes a succession by a key that is no owner its roster has" moved_return_only_by_active_owner \
  "[ Pinned(st, ws, old), StOwner(st, ws, old, pk(o))," "[ Pinned(st, ws, old), StOwner(st, ws, old, anyOwner),"
plant "a station pins a moved chain it left again" moved_return_no_rollback \
  "--[ NotArchived(st, ws, g2), PinnedTo(st, ws, g2) ]->" "--[ PinnedTo(st, ws, g2) ]->"
plantp "a station takes a binding unsigned" bound_as_its_device_said \
  "In(<'person', root, pk(d), sign(<'person', root>, d)>)" "In(<'person', root, pk(d)>)"
plantp "a station goes along a chain unsigned" each_key_as_its_signer_approved \
  "In(<'pdevice', root, pkNew, wk, pk(s), sign(<'pdevice', root, pkNew, wk>, s)>)" "In(<'pdevice', root, pkNew, wk, pk(s)>)"
plantp "a signer taken of an entry unsigned" signer_as_its_approver_said \
  "In(<'pdevice', root, pkNew, wk, pk(s), sign(<'pdevice', root, pkNew, wk>, s)>)" "In(<'pdevice', root, pkNew, wk, pk(s)>)"
plantp "a device approves a key it was shown no code of" approved_only_as_shown \
  "In(<pkNew, wk>), !Shown(h(<pkNew, wk>)) ]" "In(<pkNew, wk>) ]"
plantp "a device approves a signer the code it was shown was not of" approved_only_as_shown \
  "In(<pkNew, wk>), !Shown(h(<pkNew, wk>)) ]" "In(<pkNew, wk>), !Shown(h(<pkNew, other>)) ]"
plantp "TOFU approval omits key/sign_key/box binding in base_sig (station replays real base_sig with swapped keys)" tofu_tuple_is_bases \
  "sign(<'tbase', \$ws, \$sub, pk(skNew), pk(swNew), boxPub>, sbNew)" "sign(<'tbase', \$ws, \$sub, otherK, otherW, otherBx>, sbNew)"
plantp "TOFU approval omits ws/sub binding in base_sig (cross-workspace/account replay)" tofu_tuple_is_bases \
  "sign(<'tbase', \$ws, \$sub, pk(skNew), pk(swNew), boxPub>, sbNew)" "sign(<'tbase', otherWs, otherSub, pk(skNew), pk(swNew), boxPub>, sbNew)"
plantp "TOFU approval accepts unsigned/unverified base_sig" tofu_tuple_is_bases \
  "In(sign(<'tsign', \$ws, \$sub, pk(sbNew), boxPub>, swNew)),
      In(sign(<'tbase', \$ws, \$sub, pk(skNew), pk(swNew), boxPub>, sbNew)) ]" \
  "In(sign(<'tsign', \$ws, \$sub, pk(sbNew), boxPub>, swNew)) ]"
plantp "B confirms compared root without !ShownRoot (unauthenticated genesis)" pinned_compared_is_begun \
  "sign(<'pdevice', pk(sa), pk(~k), pk(~w)>, sa)>),
      !ShownRoot(h(<pk(sa), pk(saBase), pk(sa), pkAW>)) ]" "sign(<'pdevice', pk(sa), pk(~k), pk(~w)>, sa)>) ]"
plantp "B confirms compared root without verifying B's approval entry on that root" pinned_compared_was_approved \
  "In(<'pdevice', pk(sa), pk(~k), pk(~w), pk(sa), sign(<'pdevice', pk(sa), pk(~k), pk(~w)>, sa)>)," "In(<'pdevice', pk(sa), pk(~k), pk(~w), pk(sa)>),"
plantp "a station accepts a pdevice entry across roots (cross-root replay by malicious cloud)" each_key_as_its_signer_approved \
  "sign(<'pdevice', root, pkNew, wk>, s)" "sign(<'pdevice', otherRoot, pkNew, wk>, s)"
plantp "a new device joins a chain of any root naming its key (no root said kept)" joined_late_root_was_said \
  "[ !OnPerson(root, ~a), !Signer(~k), !Shown(h(<pk(~k), wk>)) ]
  --[ SaidRoot(root, pk(~a), pk(~k)) ]->" \
  "[ !Signer(~k), In(root) ]
  -->"
plantp "a new device goes along a chain unsigned" joined_late_each_key_as_its_signer_approved \
  "In(<'pdevice', root, pkOn, wkOn, pk(t), sign(<'pdevice', root, pkOn, wkOn>, t)>)" \
  "In(<'pdevice', root, pkOn, wkOn, pk(t)>)"
plantr "a station accepts an unsigned device chain.retire" retire_by_device_is_authorized \
  "rule Station_Retires_Device:
    [ PersonCanAdmit(st, root), !PersonOn(st, root, pk(d)),
      In(<'pretire_dev', root, succ, pk(d), sign(<'pretire_dev', root, succ>, d)>) ]" \
  "rule Station_Retires_Device:
    [ PersonCanAdmit(st, root), !PersonOn(st, root, pk(d)),
      In(<'pretire_dev', root, succ, pk(d)>) ]"
plantr "a station accepts a device chain.retire with tampered successor" retire_by_device_is_authorized \
  "rule Station_Retires_Device:
    [ PersonCanAdmit(st, root), !PersonOn(st, root, pk(d)),
      In(<'pretire_dev', root, succ, pk(d), sign(<'pretire_dev', root, succ>, d)>) ]" \
  "rule Station_Retires_Device:
    [ PersonCanAdmit(st, root), !PersonOn(st, root, pk(d)),
      In(<'pretire_dev', root, succ, pk(d), sign(<'pretire_dev', root, otherSucc>, d)>) ]"
plantr "a station accepts an unsigned recovery chain.retire" retire_by_recovery_is_authorized \
  "rule Station_Retires_Recovery:
    [ PersonCanAdmit(st, root), !GenesisRecovery(st, root, pk(rk)),
      In(<'pretire_rec', root, succ, pk(rk), sign(<'pretire_rec', root, succ>, rk)>) ]" \
  "rule Station_Retires_Recovery:
    [ PersonCanAdmit(st, root), !GenesisRecovery(st, root, pk(rk)),
      In(<'pretire_rec', root, succ, pk(rk)>) ]"
plantr "a station accepts a recovery chain.retire replayed across roots" retire_by_recovery_is_authorized \
  "rule Station_Retires_Recovery:
    [ PersonCanAdmit(st, root), !GenesisRecovery(st, root, pk(rk)),
      In(<'pretire_rec', root, succ, pk(rk), sign(<'pretire_rec', root, succ>, rk)>) ]" \
  "rule Station_Retires_Recovery:
    [ PersonCanAdmit(st, root), !GenesisRecovery(st, root, pk(rk)),
      In(<'pretire_rec', root, succ, pk(rk), sign(<'pretire_rec', otherRoot, succ>, rk)>) ]"
plantr "a station binds genesis recovery_pub without checking its PoP signature" retire_recovery_was_in_genesis \
  "sign(<'rec_pop', pk(d), pk(rk)>, rk),
          sign(<'gen_rec', pk(d), pk(rk)>, d)>) ]" \
  "sign(<'gen_rec', pk(d), pk(rk)>, d)>) ]"
plantr "a station keeps admitting devices after chain.retire" no_admit_after_retire \
  "rule Station_Retires_Device:
    [ PersonCanAdmit(st, root), !PersonOn(st, root, pk(d)),
      In(<'pretire_dev', root, succ, pk(d), sign(<'pretire_dev', root, succ>, d)>) ]
  --[ StationRetired(st, root), StationRetiredDevice(st, root, pk(d), succ) ]->
    [ !PersonRetired(st, root) ]" \
  "rule Station_Retires_Device:
    [ PersonCanAdmit(st, root), !PersonOn(st, root, pk(d)),
      In(<'pretire_dev', root, succ, pk(d), sign(<'pretire_dev', root, succ>, d)>) ]
  --[ StationRetired(st, root), StationRetiredDevice(st, root, pk(d), succ) ]->
    [ PersonCanAdmit(st, root), !PersonRetired(st, root) ]"
}

exec python3 - "$(cases)" <<'PY'
import os
import re
import signal
import subprocess
import sys
import tempfile
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

cpus = len(os.sched_getaffinity(0)) if hasattr(os, "sched_getaffinity") else os.cpu_count()
workers = max(1, int(os.getenv("RULES_PROTOCOL_WORKERS") or min(4, cpus or 1)))
models = {name: Path(name + ".spthy").read_text() for name in ("lock", "person", "retire")}
fields = sys.argv[1].split("\x1f")
if fields.pop() or len(fields) % 5:
    sys.exit("invalid protocol cases")
cases = [fields[i:i+5] for i in range(0, len(fields), 5)]

active = set()
lock = threading.Lock()
stopped = 0


def stop(sig, frame):
    global stopped
    if stopped:
        return
    stopped = sig
    with lock:
        for proc in active:
            if proc.poll() is None:
                try:
                    os.killpg(proc.pid, sig)
                except ProcessLookupError:
                    pass


signal.signal(signal.SIGINT, stop)
signal.signal(signal.SIGTERM, stop)


def prove(path, *options):
    cmd = ["timeout", "60", "tamarin-prover", "+RTS", "-N1", "-RTS", *options, path]
    with lock:
        if stopped:
            return {}
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                start_new_session=True, text=True)
        active.add(proc)
    try:
        output, _ = proc.communicate()
    finally:
        with lock:
            active.remove(proc)
    return dict(re.findall(r"^ +([a-z_]+) \(.*?\b(verified|falsified)\b", output, re.M))


def original(model):
    path = model + ".spthy"
    results = prove(path, "--prove")
    lines = []
    prefix = "" if model == "lock" else model + ": "
    for lemma in re.findall(r"^lemma ([a-z_]+)", models[model], re.M):
        result = results.get(lemma)
        if not result:
            result = prove(path, "--prove=" + lemma).get(lemma)
        lines.append((result == "verified", f"{prefix}{lemma}: {result or 'not ended in a minute'}"))
    return lines


def planted(index, model, name, lemma, before, after):
    source = models[model]
    if source.count(before) != 1:
        return [(False, f'"{name}" is not in {model}.spthy as it was; update pion/rules/protocol/check.sh')]
    path = Path(work) / f"{index}.spthy"
    path.write_text(source.replace(before, after))
    result = prove(path, "--stop-on-trace=SEQDFS", "--prove=" + lemma).get(lemma)
    line = f"planted, {name}: {lemma} {result or 'not ended in a minute'}"
    if result != "falsified":
        line += ", not caught" if model == "lock" else ", not falsified"
    return [(result == "falsified", line)]


with tempfile.TemporaryDirectory() as work, ThreadPoolExecutor(max_workers=workers) as pool:
    jobs = {model: [pool.submit(original, model)] for model in models}
    for index, case in enumerate(cases):
        jobs[case[0]].append(pool.submit(planted, index, *case))

bad = 0
for group in jobs.values():
    for job in group:
        for ok, line in job.result():
            print("protocol:", line, file=sys.stdout if ok else sys.stderr, flush=True)
            if not ok:
                bad = 1
sys.exit(128 + stopped if stopped else bad)
PY
