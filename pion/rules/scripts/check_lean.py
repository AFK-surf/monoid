"""Extract the rules that Ref/ speaks of, check every proof, and check what the theorems rest on."""

import os
from pathlib import Path
import re
import shutil
import subprocess
import sys

from lean_build import build, closure

RULES = Path(__file__).resolve().parents[1]
ROOT = Path("pion").resolve()
HAND = ("Models", "Reps", "Ref", "RulesProofs")
FORBIDDEN = re.compile(r"\b(sorry|admit|axiom|unsafe|native_decide|bv_decide|implemented_by|extern)\b(?!\.\d)")
FUNCTION = re.compile(r"^theorem _root_\.Px\.(\S+?)\.ref\b", re.M)

# The theorems of RulesProofs/. Raise it with new ones, so that none goes missing unseen.
THEOREMS = 104

# (PionLean says what it refuses. `PionLean.Audit` is from the compiler's own commit.)
AUDIT = """
run_cmd do
  let (refs, others) ← PionLean.Audit.audit
  let own := others.filter (·.getRoot == `RulesProofs)
  IO.println s!"AUDIT {own.size} rule theorems and {refs.size} refinements, standard axioms only"
"""


def sources():
    """Copy the workspaces to ROOT, on dependencies that the proofs' Pion reads (proofs/DEPENDENCIES)."""
    skip = {RULES / "proofs", RULES / "test", RULES.parent / "client-core/test"}
    for name in ("base", "client-core", "plugin_registry", "plugin_sdk", "rules", "station/packages/sqlite_ffi"):
        shutil.copytree(RULES.parent / name, ROOT / name, ignore=lambda d, entries: [
            e for e in entries if e == "node_modules" or Path(d, e) in skip])
    lines = (RULES / "proofs/DEPENDENCIES").read_text().splitlines()
    pins = {old: commit for old, commit in (line.split() for line in lines if not line.startswith("#"))}
    workspace = (ROOT / "client-core/pion.toml").read_text()
    if stale := [old for old in pins if f'tag = "{old}"' not in workspace]:
        sys.exit(f"The client core has left {stale}: remove them from proofs/DEPENDENCIES")
    for path in ROOT.rglob("pion.toml"):
        text = path.read_text()
        path.write_text(re.sub(r'tag = "([^"]+)"', lambda m: f'rev = "{pins[m[1]]}"' if m[1] in pins else m[0], text))


def functions(package=None):
    """The functions of which Ref/ says that they do what their model does."""
    files = [Path("Ref", package.capitalize() + ".lean")] if package else sorted(Path("Ref").glob("*.lean"))
    return sorted({name for f in files for name in FUNCTION.findall(f.read_text())})


def extract(out, core, names):
    packages = sorted({name.split(".")[0] for name in names})
    command = [os.environ["PIONC"], "extract-lean", "--out", out, *(f"--pkg={p}" for p in packages),
               *("--only=" + name.replace(".", "::") for name in names), core]
    result = subprocess.run(command, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    if result.returncode:
        sys.exit(f"extract-lean failed:\n{result.stdout}")
    # The proved rules use no code of a dependency, so its version cannot change what is proved.
    used = {path.parent.name for path in (out / "Px").glob("*/*.lean")}
    if used != {p.capitalize() for p in packages}:
        sys.exit(f"Extracted code of {sorted(used)}, not of {packages} alone")


def prove():
    sources()
    for path in [Path("Eval.lean"), *sorted(p for root in HAND for p in Path(root).glob("*.lean"))]:
        code = re.sub(r"/-.*?-/|--.*", lambda c: "\n" * c[0].count("\n"), path.read_text(), flags=re.S)
        for number, line in enumerate(code.split("\n"), 1):
            if FORBIDDEN.search(line):
                sys.exit(f"Forbidden in a proof: {path}:{number}: {line.strip()}")
    names = functions()
    extract(Path("."), ROOT / "client-core", names)
    print(f"extracted {len(names)} functions", flush=True)
    modules = [f"{p.parent}.{p.stem}" for root in ("Ref", "RulesProofs") for p in sorted(Path(root).glob("*.lean"))]
    used = sorted(m for m in closure(modules) if m.split(".")[0] in HAND)
    if len([m for m in used if m.startswith("Models.")]) != len(list(Path("Models").glob("*.lean"))):
        sys.exit("A module of Models/ that no proof uses")
    Path("Audit.lean").write_text(
        "import PionLean.Audit\n" + "".join(f"import {m}\n" for m in used) + AUDIT)
    printed = build([*modules, "Eval", "Audit"], ".")
    audit = [line for line in printed["Audit"].splitlines() if "AUDIT " in line]
    if len(audit) != 1:
        sys.exit("No report of the axioms:\n" + printed["Audit"])
    theorems, refs = map(int, re.findall(r"\d+", audit[0].split("AUDIT ")[1])[:2])
    if theorems < THEOREMS or refs != len(names):
        sys.exit(f"{audit[0]}\nWanted {THEOREMS} rule theorems and a refinement for each of {len(names)} functions")
    print(audit[0])
    # Lean says `info: Eval.lean:<line>:<column>: ` before the first line that `#eval` prints.
    Path("lean.out").write_text(re.sub(r"^(info: )?Eval\.lean:\d+:\d+: (info: )?", "", printed["Eval"]))


if __name__ == "__main__":
    prove()
