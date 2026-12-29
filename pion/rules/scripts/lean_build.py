"""Compile Lean modules and the local modules they import: lean_build.py <output directory> <module or directory>..."""

from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
import os
from pathlib import Path
import re
import subprocess
import sys

WORKERS = max(1, min(4, int(os.environ.get("RULES_LEAN_WORKERS") or os.cpu_count() or 4)))


class LeanError(Exception):
    """A module that Lean refuses, with what Lean says of it."""

    def __init__(self, module, output):
        super().__init__(f"{module}\n{output}")
        self.module, self.output = module, output


def source(module):
    return Path(module.replace(".", "/") + ".lean")


def imports(path):
    return re.findall(r"^(?:public )?import (\S+)", path.read_text(), re.M)


def closure(modules, root=Path(".")):
    """The local modules under root among these and all they import, each with its local imports."""
    found, todo = {}, list(modules)
    while todo:
        module = todo.pop()
        if module not in found:
            found[module] = [m for m in imports(root / source(module)) if (root / source(m)).exists()]
            todo += found[module]
    return found


def compile_module(module, out, env=None, cwd=None):
    target = Path(out) / source(module).with_suffix(".olean")
    target.parent.mkdir(parents=True, exist_ok=True)
    result = subprocess.run(["lean", "-DElab.async=true", "-o", target, source(module)], cwd=cwd, env=env,
                            text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    if result.returncode or "declaration uses 'sorry'" in result.stdout or "declaration uses `sorry`" in result.stdout:
        raise LeanError(module, result.stdout)
    return result.stdout


def build(modules, out):
    """Compile the closure of these modules. Returns what Lean printed for each."""
    deps, printed, running = closure(modules), {}, {}
    with ThreadPoolExecutor(WORKERS) as pool:
        while len(printed) < len(deps):
            for module in deps:
                if module not in printed and module not in running.values() and all(d in printed for d in deps[module]):
                    running[pool.submit(compile_module, module, out)] = module
            if not running:
                sys.exit("Import cycle")
            done, _ = wait(running, return_when=FIRST_COMPLETED)
            for job in done:
                module = running.pop(job)
                try:
                    printed[module] = job.result()
                except LeanError as error:
                    for other in running:
                        other.cancel()
                    sys.exit(f"Lean refuses {error}")
    return printed


if __name__ == "__main__":
    names = []
    for name in sys.argv[2:]:
        files = [f for f in (source(name), *sorted(Path(name).rglob("*.lean"))) if f.exists()]
        names += [".".join(f.with_suffix("").parts) for f in files]
    print(f"compiled {len(build(names, sys.argv[1]))} modules")
