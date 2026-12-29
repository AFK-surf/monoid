"""Check that the proofs reject changed Pion sources and weakened statements."""

from concurrent.futures import ThreadPoolExecutor, as_completed
from io import StringIO
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys

from check_lean import extract, functions, ROOT
from lean_build import WORKERS, closure, compile_module, source

# Each case changes one expression of a rule. The model of the rule stays the same, so `Px.<rule>.ref` must fail.
cases = [
    ("role", "owners >= 2", "owners >= 1", "keeps_owner"),
    ("history", "gone && next == prev", "false", "epoch_ok"),
    ("fork", "ha < hb", "ha <= hb", "ahead"),
    ("role", "if own_found {", "if false {", "replaces"),
    ("role", "if !live {\n    false", "if false {\n    false", "replaces"),
    ("role", "if !theirs {", "if false {", "admission"),
    ("role", "if !mine {", "if false {", "binds"),
    ("role", "!lone", "true", "person_changes"),
    ("role", "if !pinned {", "if false {", "person_admits"),
    ("role", "    ever\n", "    true\n", "cert_device_ok"),
    ("role", "if !own {", "if false {", "device_signs"),
    ("role", "if had_own {", "if false {", "own_device"),
    ("history", "  !was\n", "  true\n", "item_open"),
    ("fork", "      b = i", "      b = b", "best"),
    ("views", "sr <= cap", "sr >= cap", "vault_allows_scope"),
]


def replace_once(path, before, after):
    text = path.read_text()
    if text.count(before) != 1:
        sys.exit(f"Update the mutation for {before!r} in {path}")
    path.unlink()
    path.write_text(text.replace(before, after))


def reject(path, theorem, env, log):
    """Lean must refuse the file, and the first error must be in this theorem."""
    lines = path.read_text().splitlines()
    starts = [i for i, line in enumerate(lines, 1) if line.startswith(("theorem ", "def ", "end "))]
    start = next(i for i in starts if lines[i - 1].split()[1:2] == [theorem])
    end = next(i for i in [*starts, len(lines) + 1] if i > start)
    result = subprocess.run(["lean", "--json", path], text=True, stdout=subprocess.PIPE, env=env)
    errors = [d for d in map(json.loads, result.stdout.splitlines()) if d["severity"] == "error"]
    if result.returncode != 1 or not errors:
        sys.exit(f"{theorem} did not reject the mistake (exit {result.returncode})")
    # A broken import, a parser error or a resource limit must fail the whole test.
    for error in errors:
        if re.search(r"timeout|heartbeats|recursion depth|out of memory|unexpected|unknown|syntax", error["data"], re.I):
            sys.exit(error["data"])
    first = min(errors, key=lambda d: d["pos"]["line"])
    print(first["pos"], first["data"].splitlines()[0], file=log)
    if not start <= first["pos"]["line"] < end:
        sys.exit(f"Expected {theorem} to fail first")
    print(f"Rejected by {theorem}", file=log)


def plant(log, idx, package, before, after, function):
    d = Path.cwd() / f"case{idx}"
    sources, out = d / "pion", d / "lean"
    out.mkdir(parents=True)
    # Links to the sources of this run. The changed file is a new one.
    shutil.copytree(ROOT, sources, copy_function=os.link)
    if package == "views":
        file = sources / "client-core/packages/views/src/vault_crypto_view.pion"
    else:
        file = sources / f"rules/packages/{package}/src/{package}.pion"
    print(f"Changing {package}: {before!r} to {after!r}", file=log)
    replace_once(file, before, after)
    extract(out, sources / "client-core", functions(package))
    env = dict(lean_env, LEAN_PATH=f"{out}:{os.environ['LEAN_PATH']}")
    extracted = [m for m in closure([f"Ref.{package.capitalize()}"]) if m.startswith(("Px.", "Pt."))]
    changed = [m for m in extracted if (out / source(m)).read_bytes() != source(m).read_bytes()]
    if not changed or any(m.startswith("Pt.") for m in changed):
        sys.exit(f"{before!r} changed {changed or 'nothing'} in the extraction")
    # Lean looks for all of `Px` and `Pt` in the first directory that has one, so the rest goes there too.
    for module in set(extracted) - set(changed):
        os.link(source(module).with_suffix(".olean"), out / source(module).with_suffix(".olean"))
    for module in reversed(changed):
        compile_module(module, out, env, out)
    reject(source(f"Ref.{package.capitalize()}"), f"_root_.Px.{package}.{function}.ref", env, log)


# These were proof_require clauses in MoonBit. Drop exactly one premise
# from the Lean statement and replay the theorem with all the other inputs.
weakened = (
    ("chosen_in_any_part", "(winner : Chosen ws rs ts hs (part k))", "part k inside distinct"),
    ("beaten_never_chosen", "(beats : BeforeAt ws rs ts hs c.val.toNat x.val.toNat)", "c x inside"),
)


def weaken(log, idx, theorem, premise, arguments):
    text = Path("RulesProofs/ForkProofs.lean").read_text()
    signature = text.split("theorem " + theorem + " ", 1)[1].split(":= by", 1)[0]
    proof = Path(f"weakened{idx}/Weakened.lean")
    proof.parent.mkdir()
    proof.write_text(f"""import RulesProofs.ForkProofs
open Aeneas Aeneas.Std Pion RulesProofs.ForkP
theorem weakened {signature} := by
  apply {theorem} ws rs ts hs {arguments}
""")
    replace_once(proof, premise, "")
    reject(proof, "weakened", lean_env, log)
    print(f"Rejected {theorem} without {premise}", file=log)


def run(check, idx, case):
    log = StringIO()
    try:
        check(log, idx, *case)
    except BaseException:
        print(log.getvalue(), end="", file=sys.stderr)
        raise
    return log.getvalue()


# Start with the slowest cases, but report them in declaration order.
lean_env = dict(os.environ, LEAN_NUM_THREADS="1")
with ThreadPoolExecutor(WORKERS) as pool:
    order = sorted(range(len(cases)), key=lambda i: cases[i][0] != "views")
    jobs = {pool.submit(run, plant, i, cases[i]): i for i in order}
    for i, case in enumerate(weakened):
        jobs[pool.submit(run, weaken, i, case)] = len(cases) + i
    reports = [None] * len(jobs)
    try:
        for job in as_completed(jobs):
            reports[jobs[job]] = job.result()
    except BaseException:
        for job in jobs:
            job.cancel()
        raise
    for report in reports:
        print(report, end="", flush=True)
