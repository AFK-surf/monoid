"""Run the Linux TAP command. Keep progress and diagnostics off its stdout."""
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time


def progress(directory):
    try:
        return read_progress(directory)
    except Exception as error:
        print(f"e2e progress unavailable: {error}", file=sys.stderr)
        return [], []


def read_progress(directory):
    active = {}
    finished = []
    for line in (directory / "files").read_text().splitlines():
        try:
            row = json.loads(line)
        except json.JSONDecodeError:  # interrupted append
            continue
        key = row["pid"], row["born"]
        if row["event"] == "start":
            active[key] = row
        else:
            active.pop(key, None)
            finished.append(row)
    return active.values(), finished


def stat(pid):
    # The command name can contain spaces and parentheses.
    return Path(f"/proc/{pid}/stat").read_text().rsplit(") ", 1)[1].split()


def sample(wrapper, row):
    # env execs with-timeout, which starts node --test, which forks the test files.
    # Pin the PID before checking its birth time and ancestry. Never signal the runner.
    pid, runner = row["pid"], row["runner"]

    def skip(reason):
        print(f"e2e sample skipped pid={pid}: {reason}", file=sys.stderr)

    if not row["ready"]:
        return skip("handler not ready")
    if pid <= 1 or runner <= 1:
        return skip("invalid pid or runner")
    fd = os.pidfd_open(pid)
    try:
        fields = stat(pid)
        if fields[19] != row["born"]:
            return skip("birth time changed")
        if int(fields[1]) != runner:
            return skip("parent changed")
        if int(stat(runner)[1]) != wrapper:
            return skip("wrapper changed")
        signal.pidfd_send_signal(fd, signal.SIGUSR2)
    finally:
        os.close(fd)


def sample_active(wrapper, directory, sampled):
    for row in progress(directory)[0]:
        key = row.get("pid"), row.get("born"), row.get("ready")
        if key in sampled:
            continue
        sampled.add(key)
        try:
            sample(wrapper, row)
        except Exception as error:
            print(f"e2e sample unavailable pid={row.get('pid')}: {error}", file=sys.stderr)


def tree(root):
    children = {}
    output = subprocess.check_output(["ps", "-eo", "pid=,ppid=,comm="], errors="replace", timeout=1)
    for line in output.splitlines():
        if len(line.split(None, 2)) != 3:
            continue
        pid, parent, name = line.split(None, 2)
        children.setdefault(int(parent), []).append((int(pid), name))
    print("e2e PID PPID COMM", file=sys.stderr)
    pending = [root]
    while pending:
        parent = pending.pop()
        for pid, name in children.get(parent, []):
            print(f"  {pid} {parent} {name}", file=sys.stderr)
            pending.append(pid)


def ordered_command(directory, command):
    # Node 24 sorts even explicit --test paths. Give the trailing suite files
    # sortable names. Node resolves each link before it loads the module.
    start = command.index("--test") + 1
    for i in range(len(command) - 1, start - 1, -1):
        arg = command[i]
        if arg.startswith("-") or not arg.endswith((".test.ts", ".test.mjs")):
            break
        path = Path(arg)
        link = directory / f"test-{i:04d}-{path.name}"
        link.symlink_to(path.absolute())
        command[i] = str(link)
    return command


def run(directory):
    (directory / "files").touch()
    os.environ["STILLFAIL_TEST_HUNG"] = str(directory)
    deadline = int(sys.argv[1])
    with subprocess.Popen(ordered_command(directory, sys.argv[2:])) as command:
        try:
            command.wait(timeout=max(0, deadline - time.time() - 2))
        except subprocess.TimeoutExpired:
            sampled = set()
            sample_active(command.pid, directory, sampled)
            try:
                tree(command.pid)
            except Exception as error:
                print(f"e2e process snapshot unavailable: {error}", file=sys.stderr)
            # A file can register after the snapshot. Leave time to write its report before SIGTERM.
            while command.poll() is None:
                left = deadline - time.time() - 0.5
                if left <= 0:
                    command.wait()
                    break
                try:
                    command.wait(timeout=min(0.2, left))
                except subprocess.TimeoutExpired:
                    sample_active(command.pid, directory, sampled)
        status = command.returncode
    active, finished = progress(directory)
    for row in finished:
        print(f"e2e {row['file']} {row['ms']} ms", file=sys.stderr)
    if status:
        print("e2e test files (PID PPID COMM)", file=sys.stderr)
        for row in [*finished, *active]:
            print(f"  {row['pid']} {row['runner']} node {row['file']}", file=sys.stderr)
        for row in active:
            print(f"e2e unfinished {row['file']} pid={row['pid']}", file=sys.stderr)
        for report in directory.glob("[0-9]*"):
            try:
                print(report.read_text(), file=sys.stderr)
            except Exception as error:
                print(f"e2e report unavailable: {error}", file=sys.stderr)
    return status if status >= 0 else 128 - status


with tempfile.TemporaryDirectory(dir=os.environ["RUNNER_TEMP"]) as temp:
    sys.exit(run(Path(temp)))
