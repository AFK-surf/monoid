#!/usr/bin/env bash
# Full deterministic verification suite for `pion/updater`:
# 1. `pionc fmt --check` + `pionc check --json` + `pionc test --json` (updater_cli)
# 2. Real native binary build (`stillfail-updater`)
# 3. E2E fault-injection tests against the real `stillfail-updater` binary (4a–4k):
#    - 4a: Atomic swap happy path (apply-mac + env nonce + ppid default + backup cleanup + lkg.json)
#    - 4a': A trial that commits its health and quits at once is committed, not taken for a crash
#    - 4b: Atomic swap immediate crash -> fast zombie-reap detection + rollback + quarantine + relaunch old
#    - 4b': A new build macOS refuses to open is asked for again; refused every time, it is given back, never
#           quarantined, recorded with a longer hold each time, and the old build is opened. One that crashes is quarantined,
#           also where it was refused before or nobody saw it run, and is never recorded as opened
#    - 4b'': (macOS) An update from an archive marked as downloaded is cleared of the mark, read-only files too, and put in
#           place; one that keeps the mark is not swapped, not quarantined, and holds every build
#    - 4c: Real TS `release-sign.ts` (desktop + station) -> `verify-manifest` -> `stage` -> `launch-slot` -> `commit-health` + GC
#    - 4d: Immutable slot crash (fast reap) + hung trial child termination -> rollback + quarantine
#    - 4d': A slot that crashes once is launched again within its attempts and committed, not quarantined
#    - 4d'': A slot that commits its health and quits at once is committed on its first start, not launched again
#    - 4e: `recover` under unwritable target parent preserves backup & state, then recovers idempotently
#    - 4f: `apply-mac` refuses in-flight `Trial` without destroying existing backup
#    - 4g: Crash mid-`Swapping` after RENAME_SWAP before backup rename -> `recover` restores OLD without blacklisting candidate
#    - 4g': Giving a refused build back, cut short -> `recover` restores OLD without blacklisting candidate
#    - 4h: Crash mid-`RollingBack` after rollback swap -> `recover` does NOT double-swap BAD back
#    - 4i: `commit-health` rejects invalid/self PID and missing nonce during watched trial
#    - 4i': (macOS) a nonce-less `commit-health` adopts the trial only for the trial's process inside the target bundle
#    - 4i'': (macOS) `recover` committing a trial leaves no LaunchServices record of an older updater's `backup.app`
#    - 4i''': (macOS) a process of the replaced build, started by LaunchServices from the target, is never the trial's
#    - 4j: Concurrent double `launch-slot` during active `Trial` does not clobber nonce or quarantine healthy build
#    - 4k: Corrupt `state.json` falls back strictly to `lkg.json` (never boots unverified highest slot)
#    - 4m': (macOS) a build that crashes as it starts is quarantined, one ended as the system ends an app it refuses (SIGKILL) is only given back
#    - 4n-3': (macOS) `station-apply` leaves the installed station alone when the staged one keeps its quarantine mark
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
UPDATER_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ROOT="$(cd "$UPDATER_DIR/../.." && pwd)"
STATION_PION_DIR="$ROOT/pion/station"

ENV_OUT="$(sh "$STATION_PION_DIR/scripts/ensure-pionc.sh" --print-env)" || exit $?
eval "$ENV_OUT"

echo "=== [1/3] pionc fmt / check / test ==="
"$PIONC" fmt --check "$UPDATER_DIR"
"$PIONC" check --json "$UPDATER_DIR"
"$PIONC" test --json --package updater_cli "$UPDATER_DIR"

work="$(mktemp -d "${TMPDIR:-/tmp}/pion-updater-test.XXXXXX")"
LANE_PIDS=()
LANE_NAMES=()
LANE_LOGS=()
cleanup() {
  local pid
  for pid in "${LANE_PIDS[@]-}"; do
    if [ -n "$pid" ] && [ "$pid" -gt 0 ] 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
    fi
  done
  for pid in "${LANE_PIDS[@]-}"; do
    if [ -n "$pid" ] && [ "$pid" -gt 0 ] 2>/dev/null; then
      wait "$pid" 2>/dev/null || true
    fi
  done
  chflags -R nouchg "$work" 2>/dev/null || true
  chmod -R u+rwx "$work" 2>/dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT

echo "=== [2/3] Build native stillfail-updater binary ==="
BIN="$work/stillfail-updater"
UPDATER_HOST_CC=1 bash "$SCRIPT_DIR/build.sh" "" "$BIN"
VER="$("$BIN" --version)"
echo "built: $VER ($(wc -c < "$BIN" | tr -d ' ') bytes)"
echo "$VER" | grep -q "stillfail-updater 0.1.0"
echo "$VER" | grep -q "commands:.*station-apply"
echo "$VER" | grep -q "station-apply-abi=4"
echo "$VER" | grep -q "station-apply-abi=4 rev=3"
ABI_HITS="$(grep -aoE 'stillfail-station-apply-abi=[0-9]+;rev=[0-9]+;' "$BIN" | sort -u)"
[ "$ABI_HITS" = "stillfail-station-apply-abi=4;rev=3;" ] || { echo "FAIL: unexpected ABI markers in binary: $ABI_HITS" >&2; exit 1; }


echo "=== [3/3] E2E fault-injection tests against real stillfail-updater binary ==="

wait_file_eq() {
  local path="$1" expected="$2" tries="${3:-20}" step="${4:-0.05}"
  local _i actual=""
  for _i in $(seq 1 "$tries"); do
    if [ -s "$path" ]; then
      actual="$(cat "$path" 2>/dev/null || true)"
      if [ "$actual" = "$expected" ]; then
        return 0
      fi
      echo "FAIL: $path expected '$expected', got '$actual'" >&2
      return 1
    fi
    sleep "$step"
  done
  echo "FAIL: $path expected '$expected', got '<missing/empty>'" >&2
  return 1
}

wait_file_grep() {
  local path="$1" pattern="$2" tries="${3:-20}" step="${4:-0.05}"
  local _i
  for _i in $(seq 1 "$tries"); do
    if [ -s "$path" ] && grep -Fq -- "$pattern" "$path" 2>/dev/null; then
      return 0
    fi
    sleep "$step"
  done
  echo "FAIL: $path did not match '$pattern' (contents: $(cat "$path" 2>/dev/null || echo '<missing>'))" >&2
  return 1
}

wait_file_pid() {
  local path="$1" tries="${2:-20}" step="${3:-0.05}"
  local _i
  for _i in $(seq 1 "$tries"); do
    if [ -s "$path" ] && grep -Eq '^[0-9]+$' "$path" 2>/dev/null; then
      return 0
    fi
    sleep "$step"
  done
  echo "FAIL: $path did not contain a PID (contents: $(cat "$path" 2>/dev/null || echo '<missing>'))" >&2
  return 1
}


FAKE_LAUNCHER_BIN=""
case "$(uname -s)" in
  Linux|Darwin)
    FAKE_LAUNCHER_BIN="$work/fake-launcher-bin"
    cat > "$work/fake-launcher.c" <<'EOF'
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static volatile sig_atomic_t g_usr2 = 0;
static volatile sig_atomic_t g_stop = 0;

static void on_usr2(int sig) { (void)sig; g_usr2 = 1; }
static void on_stop(int sig) { (void)sig; g_stop = 1; }

static void write_file_atomic(const char *path, const char *body) {
  char tmp[4096];
  int n = snprintf(tmp, sizeof(tmp), "%s.tmp", path);
  if (n <= 0 || (size_t)n >= sizeof(tmp)) return;
  FILE *fp = fopen(tmp, "wb");
  if (!fp) return;
  fputs(body, fp);
  fclose(fp);
  rename(tmp, path);
}

static void write_receipt(const char *run_dir, long long started) {
  char path[4096];
  char body[256];
  snprintf(path, sizeof(path), "%s/station.json", run_dir);
  snprintf(body, sizeof(body), "{\"pid\":%ld,\"startedAt\":%lld,\"handoff\":1,\"renew\":1}\n",
           (long)getpid(), started);
  write_file_atomic(path, body);
}

int main(int argc, char **argv) {
  if (argc < 4) return 2;
  const char *run_dir = argv[1];
  long long init_started = atoll(argv[2]);
  const char *mode = argv[3];
  const char *sig_mark = (argc >= 5 && argv[4][0] != '\0') ? argv[4] : NULL;
  struct sigaction sa_u, sa_s;
  memset(&sa_u, 0, sizeof(sa_u));
  sa_u.sa_handler = on_usr2;
  sigaction(SIGUSR2, &sa_u, NULL);
  memset(&sa_s, 0, sizeof(sa_s));
  sa_s.sa_handler = on_stop;
  sigaction(SIGTERM, &sa_s, NULL);
  sigaction(SIGINT, &sa_s, NULL);
  write_receipt(run_dir, init_started);
  while (!g_stop) {
    if (g_usr2) {
      g_usr2 = 0;
      if (sig_mark && strcmp(mode, "die_fake_pid") != 0) write_file_atomic(sig_mark, "usr2\n");
      if (strcmp(mode, "ok") == 0) {
        write_receipt(run_dir, init_started + 1);
      } else if (strcmp(mode, "fail") == 0) {
        char p_err[4096], p_fail[4096];
        snprintf(p_err, sizeof(p_err), "%s/handoff-error", run_dir);
        snprintf(p_fail, sizeof(p_fail), "%s/handoff-failed", run_dir);
        write_file_atomic(p_err, "port busy\n");
        write_file_atomic(p_fail, "new station failed to start\n");
      } else if (strcmp(mode, "die") == 0) {
        return 0;
      } else if (strcmp(mode, "die_supersede") == 0) {
        char p_started[4096];
        snprintf(p_started, sizeof(p_started), "%s/update.started", run_dir);
        write_file_atomic(p_started, "{\"run\":\"9999\",\"at\":9999}\n");
        return 0;
      } else if (strcmp(mode, "die_change_app") == 0) {
        char p_started[4096], p_ver[4096];
        snprintf(p_started, sizeof(p_started), "%s/update.started", run_dir);
        if (unlink(p_started) != 0) _exit(9);
        snprintf(p_ver, sizeof(p_ver), "%s/../app/VERSION", run_dir);
        write_file_atomic(p_ver, "0.9.999\n");
        return 0;
      } else if (strcmp(mode, "die_zero") == 0) {
        char path[4096];
        char body[256];
        snprintf(path, sizeof(path), "%s/station.json", run_dir);
        snprintf(body, sizeof(body), "{\"pid\":%ld,\"startedAt\":0,\"handoff\":1,\"renew\":1}\n",
                 (long)getpid());
        write_file_atomic(path, body);
        if (sig_mark) {
          char pbuf[64];
          snprintf(pbuf, sizeof(pbuf), "%ld\n", (long)getpid());
          write_file_atomic(sig_mark, pbuf);
        }
        for (int k = 0; k < 200 && !g_stop; k++) usleep(50000);
        return 0;
      } else if (strcmp(mode, "die_fake_pid") == 0) {
        long long fake_pid = 0;
        if (sig_mark) {
          FILE *fp = fopen(sig_mark, "rb");
          if (fp) {
            char pbuf[64];
            if (fgets(pbuf, sizeof(pbuf), fp)) fake_pid = atoll(pbuf);
            fclose(fp);
          }
        }
        if (fake_pid > 0) {
          char path[4096];
          char body[256];
          snprintf(path, sizeof(path), "%s/station.json", run_dir);
          snprintf(body, sizeof(body), "{\"pid\":%lld,\"startedAt\":%lld,\"handoff\":1,\"renew\":1}\n",
                   fake_pid, init_started + 99);
          write_file_atomic(path, body);
        }
        return 0;
      }
    }
    usleep(20000);
  }
  return 0;
}
EOF
    "${CC:-cc}" -O2 -Wall -Wextra -Werror -o "$FAKE_LAUNCHER_BIN" "$work/fake-launcher.c"
    cat > "$work/launcher-reaper.c" <<'EOF'
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

static volatile sig_atomic_t g_stop = 0;
static void on_stop(int sig) { (void)sig; g_stop = 1; }

static void write_file_atomic(const char *path, const char *body) {
  char tmp[4096];
  int n = snprintf(tmp, sizeof(tmp), "%s.tmp", path);
  if (n <= 0 || (size_t)n >= sizeof(tmp)) return;
  FILE *fp = fopen(tmp, "wb");
  if (!fp) return;
  fputs(body, fp);
  fclose(fp);
  rename(tmp, path);
}

int main(int argc, char **argv) {
  if (argc < 7) return 2;
  const char *launcher = argv[1];
  const char *run_dir = argv[2];
  const char *started = argv[3];
  const char *trigger = argv[4];
  const char *reaped = argv[5];
  const char *pid_file = argv[6];
  struct sigaction sa;
  memset(&sa, 0, sizeof(sa));
  sa.sa_handler = on_stop;
  sigaction(SIGTERM, &sa, NULL);
  sigaction(SIGINT, &sa, NULL);
  pid_t child = fork();
  if (child < 0) return 3;
  if (child == 0) {
    execl(launcher, launcher, run_dir, started, "ignore", (char *)NULL);
    _exit(127);
  }
  char pbuf[64];
  snprintf(pbuf, sizeof(pbuf), "%ld\n", (long)child);
  write_file_atomic(pid_file, pbuf);
  int status = 0;
  for (int i = 0; i < 6000 && !g_stop; i++) {
    if (access(trigger, F_OK) == 0) break;
    pid_t r = waitpid(child, &status, WNOHANG);
    if (r == child) {
      write_file_atomic(reaped, "reaped\n");
      return 0;
    }
    usleep(5000);
  }
  kill(child, SIGTERM);
  pid_t r;
  do {
    r = waitpid(child, &status, 0);
  } while (r < 0 && errno == EINTR);
  if (r == child) {
    write_file_atomic(reaped, "reaped\n");
    return 0;
  }
  return 4;
}
EOF
    LAUNCHER_REAPER_BIN="$work/launcher-reaper-bin"
    "${CC:-cc}" -O2 -Wall -Wextra -Werror -o "$LAUNCHER_REAPER_BIN" "$work/launcher-reaper.c"
    FAIL_SIGUSR2_SO=""
    if [ "$(uname -s)" = "Linux" ]; then
      cat > "$work/fail-sigusr2.c" <<'EOF'
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/types.h>
#include <unistd.h>

int kill(pid_t pid, int sig) {
  static int (*real_kill)(pid_t, int) = NULL;
  if (!real_kill) real_kill = (int (*)(pid_t, int))dlsym(RTLD_NEXT, "kill");
  if (sig == SIGUSR2 && real_kill) {
    const char *kill_pid = getenv("STILLFAIL_TEST_KILL_BEFORE_SIGUSR2_PID");
    if (kill_pid && kill_pid[0] != '\0' && (long long)pid == atoll(kill_pid)) {
      const char *trigger = getenv("STILLFAIL_TEST_KILL_TRIGGER_FILE");
      const char *reaped = getenv("STILLFAIL_TEST_KILL_REAPED_FILE");
      if (trigger && trigger[0] != '\0' && reaped && reaped[0] != '\0') {
        FILE *fp = fopen(trigger, "wb");
        if (fp) {
          fputs("kill\n", fp);
          fclose(fp);
        }
        for (int i = 0; i < 250 && access(reaped, F_OK) != 0; i++) {
          poll(NULL, 0, 20);
        }
      }
    }
    const char *target = getenv("STILLFAIL_TEST_FAIL_SIGUSR2_PID");
    if (target && target[0] != '\0' && (long long)pid == atoll(target)) {
      errno = EPERM;
      return -1;
    }
  }
  return real_kill ? real_kill(pid, sig) : -1;
}
EOF
      FAIL_SIGUSR2_SO="$work/fail-sigusr2.so"
      "${CC:-cc}" -O2 -Wall -Wextra -Werror -shared -fPIC -o "$FAIL_SIGUSR2_SO" "$work/fail-sigusr2.c" -ldl
    fi
    ;;
esac

lane_nongui() {
  set -euo pipefail
# 4a. Atomic swap happy path: env STILLFAIL_UPDATER_NONCE + default ppid (no --pid / --nonce flags!)
T1="$work/e2e-swap-ok"
mkdir -p "$T1/target" "$T1/staged" "$T1/state"
printf 'OLD-100' > "$T1/target/version.txt"
printf 'NEW-101' > "$T1/staged/version.txt"
cat > "$T1/fake-launch-ok.sh" <<EOF
#!/bin/sh
sdir="\$2"
# Omit --pid and --nonce to verify ppid default and STILLFAIL_UPDATER_NONCE propagation
"$BIN" commit-health --state-dir "\$sdir" --build 101
sleep 1
EOF
chmod +x "$T1/fake-launch-ok.sh"
"$BIN" apply-mac --target "$T1/target" --staged "$T1/staged" --state-dir "$T1/state" \
  --build 101 --prev-build 100 --reopen 1 --health-timeout-ms 4000 \
  --skip-mac-bundle-check 1 --launch-cmd "$T1/fake-launch-ok.sh"
[ "$(cat "$T1/target/version.txt")" = "NEW-101" ]
grep -q '"phase":"committed"' "$T1/state/state.json"
grep -q '"build":101' "$T1/state/lkg.json"
[ ! -d "$T1/state/backup/100/prev.bundle" ]
# No copy of the app other than the target is left as a `*.app` (LaunchServices would list it as a second app).
[ -z "$(find "$T1" -name '*.app' 2>/dev/null)" ]
echo "E2E 4a PASS: atomic swap + env nonce + ppid health commit + lkg.json + backup cleaned, no *.app left"

# Order a trial's quit before its watcher's next look, whatever the scheduler does: the trial stops its watcher
# (`$PPID`) before it writes its receipt, and this resumes the watcher only once the trial has exited (a zombie the
# stopped watcher has not reaped yet, or gone).
RESUME_AFTER_EXIT="$work/resume-after-exit.sh"
cat > "$RESUME_AFTER_EXIT" <<'EOF'
#!/bin/sh
app="$1" watcher="$2"
[ "$app" -gt 1 ] && [ "$watcher" -gt 1 ] || exit 2
while kill -0 "$app" 2>/dev/null && [ "$(ps -o stat= -p "$app" | cut -c1)" != Z ]; do :; done
kill -CONT "$watcher"
EOF
chmod +x "$RESUME_AFTER_EXIT"

# 4a'. A trial that commits its health and quits at once: `apply-mac` holds `updater.lock`, so the receipt in
# `health.json` is the only evidence; seeing the process gone must not drop it as an early crash.
T1Q="$work/e2e-swap-ok-quit"
mkdir -p "$T1Q/target" "$T1Q/staged" "$T1Q/state"
printf 'OLD-110' > "$T1Q/target/version.txt"
printf 'NEW-111' > "$T1Q/staged/version.txt"
cat > "$T1Q/fake-launch-ok-quit.sh" <<EOF
#!/bin/sh
echo "launch" >> "$T1Q/launched.log"
w=\$PPID; [ "\$w" -gt 1 ] || exit 3
kill -STOP "\$w"
"$RESUME_AFTER_EXIT" \$\$ "\$w" &
"$BIN" commit-health --state-dir "\$2" --build 111
EOF
chmod +x "$T1Q/fake-launch-ok-quit.sh"
"$BIN" apply-mac --target "$T1Q/target" --staged "$T1Q/staged" --state-dir "$T1Q/state" \
  --build 111 --prev-build 110 --reopen 1 --health-timeout-ms 4000 \
  --skip-mac-bundle-check 1 --launch-cmd "$T1Q/fake-launch-ok-quit.sh"
[ "$(cat "$T1Q/target/version.txt")" = "NEW-111" ]
[ "$(grep -c launch "$T1Q/launched.log")" = 1 ] || { echo "FAIL: trial that committed and quit was opened again" >&2; exit 1; }
grep -q '"phase":"committed"' "$T1Q/state/state.json"
grep -q '"build":111' "$T1Q/state/lkg.json"
echo "E2E 4a' PASS: a trial that committed its health and quit at once was committed"

# 4b. Atomic swap crash -> fast exit detection (no zombie hang) + rollback + quarantine + relaunch old
T2="$work/e2e-swap-rollback"
mkdir -p "$T2/target" "$T2/staged" "$T2/state"
printf 'OLD-200' > "$T2/target/version.txt"
printf 'BAD-201' > "$T2/staged/version.txt"
cat > "$T2/fake-launch-crash.sh" <<EOF
#!/bin/sh
target="\$1"
ver=\$(cat "\$target/version.txt")
echo "\$ver" >> "$T2/launched.log"
exit 1
EOF
chmod +x "$T2/fake-launch-crash.sh"
t0=$(date +%s)
if "$BIN" apply-mac --target "$T2/target" --staged "$T2/staged" --state-dir "$T2/state" \
  --build 201 --prev-build 200 --reopen 1 --health-timeout-ms 6000 \
  --skip-mac-bundle-check 1 --launch-cmd "$T2/fake-launch-crash.sh"; then
  echo "FAIL: apply-mac should exit non-zero on rollback" >&2
  exit 1
fi
t1=$(date +%s)
[ $((t1 - t0)) -lt 4 ] || { echo "FAIL: apply-mac waited $((t1 - t0))s instead of reaping crashed child rapidly" >&2; exit 1; }
[ "$(cat "$T2/target/version.txt")" = "OLD-200" ]
grep -q '"currentBuild":200' "$T2/state/state.json"
grep -q '"badBuilds":\[201\]' "$T2/state/state.json"
for _ in 1 2 3 4 5 6 7 8 9 10; do
  grep -q 'OLD-200' "$T2/launched.log" 2>/dev/null && break
  sleep 0.05
done
grep -q 'OLD-200' "$T2/launched.log"
echo "E2E 4b PASS: crashed new build reaped fast, rolled back, quarantined 201, and relaunched OLD-200"

# 4b'. The system refuses to open the new build (nothing of it ran), told from a build that crashes.
T2R="$work/e2e-swap-refused"
mkdir -p "$T2R/state"
cat > "$T2R/open.sh" <<EOF
#!/bin/sh
ver=\$(cat "\$1/version.txt")
echo "\$ver" >> "$T2R/launched.log"
[ "\$ver" = NEW-211 ] && "$BIN" commit-health --state-dir "\$2" --build 211 && sleep 1
case "\$ver" in CRASH-*) exit 134 ;; esac
exit 0
EOF
chmod +x "$T2R/open.sh"
refused_update() { # <refusals> <version text> <build> <launch-cmd> [health timeout ms]
  rm -rf "$T2R/target" "$T2R/staged"
  : > "$T2R/launched.log"
  mkdir -p "$T2R/target" "$T2R/staged"
  printf 'OLD-210' > "$T2R/target/version.txt"
  printf '%s' "$2" > "$T2R/staged/version.txt"
  STILLFAIL_UPDATER_TEST_REFUSE_OPENS="$1" "$BIN" apply-mac --target "$T2R/target" --staged "$T2R/staged" \
    --state-dir "$T2R/state" --build "$3" --prev-build 210 --reopen 1 --health-timeout-ms "${5:-6000}" \
    --skip-mac-bundle-check 1 --launch-cmd "$4"
}
given_back() { # <build>: the old build is back, the new one kept for later and not called bad
  [ "$(cat "$T2R/target/version.txt")" = "OLD-210" ]
  grep -q '"phase":"idle"' "$T2R/state/state.json"
  grep -q '"currentBuild":210' "$T2R/state/state.json"
  grep -q '"badBuilds":\[\]' "$T2R/state/state.json"
  ! grep -q "$1" "$T2R/launched.log" || { echo "FAIL: build $1 ran though it was refused" >&2; exit 1; }
}
record_field() { sed -n 's/.*"'"$1"'":\([0-9a-z]*\).*/\1/p' "$T2R/state/open-failures.json"; }
# (nothing the system can start at all: neither build opens, and the new one is not to blame)
if refused_update 0 GONE-212 212 "$T2R/no-such-program"; then
  echo "FAIL: apply-mac should exit non-zero when the new build does not open" >&2
  exit 1
fi
given_back 212
[ "$(record_field build) $(record_field opened) $(record_field count) $(record_field tries)" = "212 false 1 7" ]
[ $(($(record_field retryAt) - $(record_field at))) = 1800 ]
# (the same build again: held longer; the old build is refused twice too, and opened all the same)
if refused_update 9 GONE-212 212 "$T2R/open.sh"; then
  echo "FAIL: apply-mac should exit non-zero when the new build does not open" >&2
  exit 1
fi
given_back 212
[ "$(record_field count)" = 2 ]
[ $(($(record_field retryAt) - $(record_field at))) = 7200 ]
wait_file_eq "$T2R/launched.log" "OLD-210" 20 0.05
# (no answer in time, then the new build comes up by itself and crashes before anyone sees it: quarantined)
if refused_update unanswered CRASH-214 214 "$T2R/open.sh" 3000; then
  echo "FAIL: apply-mac should exit non-zero on rollback" >&2
  exit 1
fi
[ "$(cat "$T2R/target/version.txt")" = "OLD-210" ]
grep -q CRASH-214 "$T2R/launched.log"
grep -q '"badBuilds":\[214\]' "$T2R/state/state.json" || { echo "FAIL: a build that crashed unseen was not quarantined" >&2; exit 1; }
[ "$(record_field build) $(record_field count)" = "212 2" ]
# (refused before, then refused and not answered for: never told as opened, and the refusals counted so far stay)
if refused_update refused,unanswered HANG-212 212 "$T2R/open.sh" 3000; then
  echo "FAIL: apply-mac should exit non-zero on rollback" >&2
  exit 1
fi
grep -q '"badBuilds":\[214,212\]' "$T2R/state/state.json"
[ "$(record_field build) $(record_field opened) $(record_field count)" = "212 false 2" ] ||
  { echo "FAIL: an open nobody saw was told as opened: $(cat "$T2R/state/open-failures.json")" >&2; exit 1; }
# (refused, then it crashes both times it runs: quarantined, as any crash is)
if refused_update 1 CRASH-213 213 "$T2R/open.sh"; then
  echo "FAIL: apply-mac should exit non-zero on rollback" >&2
  exit 1
fi
[ "$(cat "$T2R/target/version.txt")" = "OLD-210" ]
grep -q '"badBuilds":\[214,212,213\]' "$T2R/state/state.json"
[ "$(grep -c CRASH-213 "$T2R/launched.log")" = 2 ]
# (refused twice, then it opens: committed, and told as opened)
refused_update 2 NEW-211 211 "$T2R/open.sh"
[ "$(cat "$T2R/target/version.txt")" = "NEW-211" ]
grep -q '"phase":"committed"' "$T2R/state/state.json"
[ "$(grep -c NEW-211 "$T2R/launched.log")" = 1 ]
[ "$(record_field build) $(record_field opened) $(record_field tries) $(record_field retryAt)" = "211 true 3 0" ]
echo "E2E 4b' PASS: a refused build is asked for again, given back without quarantine and held longer each time; a crash still quarantines"

# 4b''. (macOS) An update's archive some other program marked, with a file its owner may not write: the mark is taken off
# and the update goes on. A mark that cannot be taken off (a file locked in the Finder): not swapped, the app not told to
# end, the build not called bad, every build held for a day.
if [ "$(uname -s)" = Darwin ]; then
  T2M="$work/e2e-swap-marked"
  marked_update() { # <flags of the file macOS marked>
    rm -rf "$T2M/target" "$T2M/out" "$T2M/accepted"
    mkdir -p "$T2M/target" "$T2M/state" "$T2M/New.app"
    printf 'OLD-220' > "$T2M/target/version.txt"
    printf 'NEW-221' > "$T2M/New.app/version.txt"
    chmod 444 "$T2M/New.app/version.txt"
    ditto -c -k --keepParent "$T2M/New.app" "$T2M/a.zip"
    chmod 644 "$T2M/New.app/version.txt"
    xattr -w com.apple.quarantine '0081;00000000;Test;' "$T2M/a.zip"
    ditto -x -k "$T2M/a.zip" "$T2M/out"
    xattr -p com.apple.quarantine "$T2M/out/New.app/version.txt" >/dev/null
    chflags "$1" "$T2M/out/New.app/version.txt"
    "$BIN" apply-mac --target "$T2M/target" --staged "$T2M/out/New.app" --state-dir "$T2M/state" \
      --build 221 --prev-build 220 --reopen 0 --skip-mac-bundle-check 1 --accept-file "$T2M/accepted"
  }
  marked_rc=0
  marked_update uchg || marked_rc=$?
  [ "$marked_rc" = 3 ] || { echo "FAIL: a build that keeps its quarantine mark: status $marked_rc, not 3" >&2; exit 1; }
  [ "$(cat "$T2M/target/version.txt")" = OLD-220 ]
  [ ! -e "$T2M/accepted" ] || { echo "FAIL: the app was told to end" >&2; exit 1; }
  ! grep -q 221 "$T2M/state/state.json" 2>/dev/null || { echo "FAIL: held against the build" >&2; exit 1; }
  grep -q '"build":221,"from":220,"opened":false,"count":1,"tries":0,"reason":"quarantine mark left errno=1",' "$T2M/state/open-failures.json"
  grep -q '"anyBuild":true' "$T2M/state/open-failures.json"
  chflags nouchg "$T2M/out/New.app/version.txt"
  marked_update nouchg
  [ "$(cat "$T2M/target/version.txt")" = NEW-221 ]
  ! xattr -p com.apple.quarantine "$T2M/target/version.txt" 2>/dev/null
  echo "E2E 4b'' PASS: a marked archive's build is cleared and put in place; one that keeps the mark is refused before the app ends"
fi

# 4c. Full TS release-sign.ts -> verify-manifest (desktop + station) -> stage --slot-root -> launch-slot -> commit-health + GC
# NOTE: releases/301 is NOT pre-created; `stage --slot-root` itself verifies the signed tar.gz and extracts it atomically!
T3="$work/e2e-slot-ok"
mkdir -p "$T3/releases/298" "$T3/releases/300" "$T3/src-301" "$T3/state" "$T3/dist"
cat > "$T3/releases/300/app" <<EOF
#!/bin/sh
echo "boot-300" > "$T3/boot300.txt"
EOF
cat > "$T3/src-301/app" <<EOF
#!/bin/sh
"$BIN" commit-health --state-dir "$T3/state" --build 301
echo "ran-301" > "$T3/ran.txt"
while [ ! -f "$T3/done" ]; do sleep 0.05; done
EOF
chmod +x "$T3/releases/300/app" "$T3/src-301/app"
if command -v node >/dev/null 2>&1 && [ -f "$ROOT/scripts/release-sign.ts" ]; then
  PUB_KEY="$(env -u CI node "$ROOT/scripts/release-sign.ts" keygen "$T3/test-key.pem" | awk '{print $1}' | tr -d '\r\n')"
  tar -czf "$T3/dist/stillfail-mbui-301-x64-linux.tar.gz" -C "$T3/src-301" app
  env -u CI RELEASE_SIGNING_KEY="$(cat "$T3/test-key.pem")" node "$ROOT/scripts/release-sign.ts" file \
    "$T3/dist/stillfail-mbui-301-x64-linux.tar.gz" \
    --kind stillfail-desktop-linux --build 301 --expires 1999999999 --raw-archive
  ART_SHA="$(node -e 'const c=require("crypto"),f=require("fs");console.log(c.createHash("sha256").update(f.readFileSync(process.argv[1])).digest("hex"))' "$T3/dist/stillfail-mbui-301-x64-linux.tar.gz")"
  ART_SIZE="$(wc -c < "$T3/dist/stillfail-mbui-301-x64-linux.tar.gz" | tr -d ' ')"
  SIG_JSON="$(tr -d '\r\n' < "$T3/dist/stillfail-mbui-301-x64-linux.tar.gz.sig")"
  printf '{"versionCode":301,"versionName":"0.1.301","file":"linux/stillfail-mbui-301-x64-linux.tar.gz","sha256":"%s","size":%s,"signed":%s}\n' \
    "$ART_SHA" "$ART_SIZE" "$SIG_JSON" > "$T3/latest.json"

  # Verify station manifest interop too (release-sign.ts station -> verify-manifest --kind stillfail-station-release)
  env -u CI RELEASE_SIGNING_KEY="$(cat "$T3/test-key.pem")" node "$ROOT/scripts/release-sign.ts" station \
    "$T3/station.json" --build 301 --commit deadbeef1234 "linux-x64=$T3/dist/stillfail-mbui-301-x64-linux.tar.gz"
  "$BIN" verify-manifest --manifest "$T3/station.json" --kind stillfail-station-release \
    --platform linux-x64 --current-build 300 --keys "$PUB_KEY" | grep -q '"build":301'

  # 4c.1. Serve only public fixtures. Read the bound port from the server's first line.
  (
    plan="$work/station-plan"
    mkdir -p "$plan/public/releases" "$plan/state"
    env -u CI -u RELEASE_SIGNING_KEY_PQ RELEASE_SIGNING_KEY="$(cat "$T3/test-key.pem")" \
      node "$ROOT/scripts/release-sign.ts" station "$plan/public/releases/station.json" \
      --build 16801 --commit deadbeef1234 "linux-x64=$T3/dist/stillfail-mbui-301-x64-linux.tar.gz"
    mkfifo "$plan/ready"
    python3 -u -m http.server 0 --bind 127.0.0.1 --directory "$plan/public" > "$plan/ready" &
    server_pid=$!
    stop_plan_server() {
      if [ "$server_pid" -gt 1 ]; then
        kill "$server_pid" 2>/dev/null || true
        wait "$server_pid" 2>/dev/null || true
      fi
    }
    trap stop_plan_server EXIT
    IFS= read -r ready < "$plan/ready"
    [[ "$ready" =~ port[[:space:]]+([0-9]+) ]]
    origin="http://127.0.0.1:${BASH_REMATCH[1]}"
    STILLFAIL_RELEASE_KEYS="$PUB_KEY" NO_PROXY=127.0.0.1 no_proxy=127.0.0.1 \
      python3 - "$BIN" "$origin" "$plan" "$ART_SHA" "$ART_SIZE" "$T1/state/state.json" <<'PY'
import json, os, pathlib, subprocess, sys

binary, origin, root, sha, size, state = sys.argv[1:]
root = pathlib.Path(root)
downloads = root / "nested/downloads"
assert not downloads.exists()
feed = root / "public/releases/station.json"
signed = json.loads(feed.read_text())

def run(*args, reject=False):
    p = subprocess.run([binary, "station-plan", "--origin", origin + "///", "--platform", "linux-x64",
                        "--work-dir", str(downloads), *args], capture_output=True, text=True)
    assert downloads.is_dir(), downloads
    assert not list(downloads.iterdir()), list(downloads.iterdir())
    if reject:
        assert p.returncode == 1 and not p.stdout and "station-plan: rejected: " in p.stderr, p
        return p.stderr
    assert p.returncode == 0 and p.stdout.endswith("\n") and len(p.stdout.splitlines()) == 1, p
    return json.loads(p.stdout)

script = str(root / 'install "station".sh')
assert run("--current-build", "16800", "--script", script, "--lang", "zh") == {
    "ok": True, "update": True, "kind": "stillfail-station-release", "version": "0.1.16801",
    "build": 16801, "commit": "deadbeef1234", "platform": "linux-x64", "channel": "stable",
    "origin": origin, "sha256": sha, "size": int(size), "nodeSha256": "0"*64, "keyId": signed["key"],
    "script": script, "env": {"STILLFAIL_ORIGIN": origin, "STILLFAIL_CHANNEL": "stable",
        "STILLFAIL_RELEASE_BUILD": "16801", "STILLFAIL_RELEASE_SHA256": sha,
        "STILLFAIL_NODE_SHA256": "0"*64, "STILLFAIL_INSTALL_LANG": "zh"}}
assert run("--current-build", "16801") == {"ok": True, "update": False, "reason": "up_to_date",
    "channel": "stable", "platform": "linux-x64", "currentBuild": 16801}
run("--bad-builds", "16801", reject=True)
run("--keys", "", reject=True)
sig = signed["signature"]
(root / "public/bad.json").write_text(json.dumps(dict(signed, signature=("B" if sig[0] == "A" else "A") + sig[1:])))
run("--feed-url", origin + "/bad.json", "--current-build", "16801", reject=True)
run("--feed-url", origin + "/missing.json", reject=True)
offline = run("--manifest", str(feed), "--channel", "beta", "--keys", os.environ["STILLFAIL_RELEASE_KEYS"])
assert "script" not in offline and offline["env"]["STILLFAIL_INSTALL_LANG"] == "en" and offline["channel"] == "beta"
saved = json.loads(pathlib.Path(state).read_text())
saved["badBuilds"] = [16801]
(root / "state/state.json").write_text(json.dumps(saved))
run("--state-dir", str(root / "state"), "--bad-builds", "1", reject=True)
with (root / "large.json").open("wb") as f:
    f.truncate(16777217)
assert "16 MiB" in run("--manifest", str(root / "large.json"), reject=True)
PY
  )
  echo "E2E 4c.1 PASS: station-plan signed HTTP update, current, quarantine, tampering, trust, 404, cleanup and offline size limit"

  # Full chain with ZERO hand-written state.json and ZERO pre-created releases/301!
  "$BIN" launch-slot --root "$T3" --state-dir "$T3/state" --exe app --initial-build 300
  [ ! -d "$T3/releases/301" ]
  "$BIN" stage --manifest "$T3/latest.json" --kind stillfail-desktop-linux \
    --state-dir "$T3/state" --artifact "$T3/dist/stillfail-mbui-301-x64-linux.tar.gz" \
    --slot-root "$T3" --keys "$PUB_KEY" | grep -q '"build":301'
  [ -d "$T3/releases/301" ]
  [ -f "$T3/releases/301/.updater-slot-verified" ]
else
  cp -a "$T3/src-301" "$T3/releases/301"
  printf 'build=301\nsha256=test\n' > "$T3/releases/301/.updater-slot-verified"
  printf '{"schemaVersion":1,"phase":"staged","currentBuild":300,"previousBuild":298,"pendingBuild":301,"trialBuild":0,"trialNonce":"","trialPid":0,"trialAttempts":0,"maxTrialAttempts":2,"stagedPath":"%s","stagedSha256":"test","backupPath":"","targetPath":"","badBuilds":[],"lastError":"","updatedAt":1}\n' "$T3/releases/301" > "$T3/state/state.json"
fi
"$BIN" launch-slot --root "$T3" --state-dir "$T3/state" --exe app --health-timeout-ms 4000
touch "$T3/done"
grep -q '"phase":"committed"' "$T3/state/state.json"
grep -q '"currentBuild":301' "$T3/state/state.json"
grep -q '"build":301' "$T3/state/lkg.json"
[ -d "$T3/releases/301" ]
[ -d "$T3/releases/300" ]
[ ! -d "$T3/releases/298" ]
echo "E2E 4c PASS: TS release-sign.ts (desktop+station) -> verify-manifest -> stage --slot-root -> launch-slot -> commit-health + GC"

# 4d. Immutable slots launcher: (1) immediate crash fast reap + rollback; (2) hung child terminated before rollback
T4="$work/e2e-slot-rollback"
mkdir -p "$T4/releases/400" "$T4/releases/401" "$T4/releases/402" "$T4/state"
cat > "$T4/releases/400/app" <<EOF
#!/bin/sh
echo "fallback-400" >> "$T4/ran.txt"
EOF
cat > "$T4/releases/401/app" <<EOF
#!/bin/sh
exit 139
EOF
cat > "$T4/releases/402/app" <<EOF
#!/bin/sh
printf '%s\n' \$\$ > "$T4/hung.pid.tmp" && mv "$T4/hung.pid.tmp" "$T4/hung.pid"
exec sleep 30
EOF
chmod +x "$T4/releases/400/app" "$T4/releases/401/app" "$T4/releases/402/app"
printf 'build=401\nsha256=test\n' > "$T4/releases/401/.updater-slot-verified"
printf 'build=402\nsha256=test\n' > "$T4/releases/402/.updater-slot-verified"
printf '{"schemaVersion":1,"phase":"staged","currentBuild":400,"previousBuild":0,"pendingBuild":401,"trialBuild":0,"trialNonce":"","trialPid":0,"trialAttempts":0,"maxTrialAttempts":2,"stagedPath":"%s","stagedSha256":"test","backupPath":"","targetPath":"","badBuilds":[],"lastError":"","updatedAt":1}\n' \
  "$T4/releases/401" > "$T4/state/state.json"
t0=$(date +%s)
"$BIN" launch-slot --root "$T4" --state-dir "$T4/state" --exe app --health-timeout-ms 6000
t1=$(date +%s)
[ $((t1 - t0)) -lt 4 ] || { echo "FAIL: launch-slot waited $((t1 - t0))s on zombie child" >&2; exit 1; }
for _ in 1 2 3 4 5 6 7 8 9 10; do grep -q 'fallback-400' "$T4/ran.txt" 2>/dev/null && break; sleep 0.05; done
grep -q 'fallback-400' "$T4/ran.txt"
grep -q '"currentBuild":400' "$T4/state/state.json"
grep -q '"badBuilds":\[401\]' "$T4/state/state.json"

# Now stage hung build 402 and verify launch-slot terminates hung process BEFORE rolling back!
printf '{"schemaVersion":1,"phase":"staged","currentBuild":400,"previousBuild":0,"pendingBuild":402,"trialBuild":0,"trialNonce":"","trialPid":0,"trialAttempts":0,"maxTrialAttempts":2,"stagedPath":"%s","stagedSha256":"test","backupPath":"","targetPath":"","badBuilds":[401],"lastError":"","updatedAt":2}\n' \
  "$T4/releases/402" > "$T4/state/state.json"
"$BIN" launch-slot --root "$T4" --state-dir "$T4/state" --exe app --health-timeout-ms 400
HUNG_PID="$(cat "$T4/hung.pid")"
if kill -0 "$HUNG_PID" 2>/dev/null; then
  echo "FAIL: hung trial process $HUNG_PID was NOT terminated on rollback" >&2
  kill -9 "$HUNG_PID" 2>/dev/null || true
  exit 1
fi
grep -q '"badBuilds":\[401,402\]' "$T4/state/state.json"
echo "E2E 4d PASS: crashing slot reaped fast & hung trial child killed before rollback"

# 4d'. A slot that dies on its first start and comes up on its second (an app that steps around its own crash on the next
# start) is launched again within its attempts and committed, never quarantined for the one crash.
T4B="$work/e2e-slot-crash-once"
mkdir -p "$T4B/releases/450" "$T4B/releases/451" "$T4B/state"
cat > "$T4B/releases/450/app" <<EOF
#!/bin/sh
echo "fallback-450" >> "$T4B/ran.txt"
EOF
cat > "$T4B/releases/451/app" <<EOF
#!/bin/sh
echo "start-451" >> "$T4B/ran.txt"
[ -f "$T4B/crashed-once" ] || { : > "$T4B/crashed-once"; exit 139; }
"$BIN" commit-health --state-dir "$T4B/state" --build 451
EOF
chmod +x "$T4B/releases/450/app" "$T4B/releases/451/app"
printf 'build=451\nsha256=test\n' > "$T4B/releases/451/.updater-slot-verified"
printf '{"schemaVersion":1,"phase":"staged","currentBuild":450,"previousBuild":0,"pendingBuild":451,"trialBuild":0,"trialNonce":"","trialPid":0,"trialAttempts":0,"maxTrialAttempts":2,"stagedPath":"%s","stagedSha256":"test","backupPath":"","targetPath":"","badBuilds":[],"lastError":"","updatedAt":1}\n' \
  "$T4B/releases/451" > "$T4B/state/state.json"
"$BIN" launch-slot --root "$T4B" --state-dir "$T4B/state" --exe app --health-timeout-ms 6000
[ "$(grep -c 'start-451' "$T4B/ran.txt")" = 2 ] || { echo "FAIL: build 451 was not launched exactly twice" >&2; cat "$T4B/ran.txt" >&2; exit 1; }
! grep -q 'fallback-450' "$T4B/ran.txt" || { echo "FAIL: rolled back to 450 after one crash" >&2; exit 1; }
grep -q '"phase":"committed"' "$T4B/state/state.json"
grep -q '"currentBuild":451' "$T4B/state/state.json"
grep -q '"badBuilds":\[\]' "$T4B/state/state.json"
grep -q 'exited before its health commit; launching it again attempt=2' "$T4B/state/updater.log"
echo "E2E 4d' PASS: a slot that crashed once was launched again and committed, not quarantined"

# 4d''. A slot that commits its health and quits at once: its `commit-health` may land while `launch-slot` still holds
# `updater.lock` (then it only writes `health.json`), and the slot is gone before the watcher looks again.
T4Q="$work/e2e-slot-ok-quit"
mkdir -p "$T4Q/releases/460" "$T4Q/releases/461" "$T4Q/state"
cat > "$T4Q/releases/460/app" <<EOF
#!/bin/sh
echo "fallback-460" >> "$T4Q/ran.txt"
EOF
cat > "$T4Q/releases/461/app" <<EOF
#!/bin/sh
echo "start-461" >> "$T4Q/ran.txt"
w=\$PPID; [ "\$w" -gt 1 ] || exit 3
kill -STOP "\$w"
"$RESUME_AFTER_EXIT" \$\$ "\$w" &
"$BIN" commit-health --state-dir "$T4Q/state" --build 461
EOF
chmod +x "$T4Q/releases/460/app" "$T4Q/releases/461/app"
printf 'build=461\nsha256=test\n' > "$T4Q/releases/461/.updater-slot-verified"
printf '{"schemaVersion":1,"phase":"staged","currentBuild":460,"previousBuild":0,"pendingBuild":461,"trialBuild":0,"trialNonce":"","trialPid":0,"trialAttempts":0,"maxTrialAttempts":2,"stagedPath":"%s","stagedSha256":"test","backupPath":"","targetPath":"","badBuilds":[],"lastError":"","updatedAt":1}\n' \
  "$T4Q/releases/461" > "$T4Q/state/state.json"
"$BIN" launch-slot --root "$T4Q" --state-dir "$T4Q/state" --exe app --health-timeout-ms 6000
[ "$(grep -c 'start-461' "$T4Q/ran.txt")" = 1 ] || { echo "FAIL: build 461 was not launched exactly once" >&2; cat "$T4Q/ran.txt" >&2; exit 1; }
! grep -q 'fallback-460' "$T4Q/ran.txt" || { echo "FAIL: rolled back to 460 after a healthy start" >&2; exit 1; }
grep -q '"phase":"committed"' "$T4Q/state/state.json"
grep -q '"currentBuild":461' "$T4Q/state/state.json"
echo "E2E 4d'' PASS: a slot that committed its health and quit at once was committed on its first start"

# 4e. (R1) recover with unwritable target parent MUST fail non-zero and preserve backup & state; then succeed idempotently
T5="$work/e2e-recover-ro"
mkdir -p "$T5/apps/target" "$T5/state/backup/500/backup.app"
printf 'BAD-501' > "$T5/apps/target/version.txt"
printf '501\n' > "$T5/apps/target/.updater-build"
printf 'OLD-500' > "$T5/state/backup/500/backup.app/version.txt"
printf '500\n' > "$T5/state/backup/500/backup.app/.updater-build"
printf '{"schemaVersion":1,"phase":"rolling_back","currentBuild":500,"previousBuild":500,"pendingBuild":0,"trialBuild":501,"trialNonce":"","trialPid":0,"trialAttempts":1,"maxTrialAttempts":2,"stagedPath":"","backupPath":"%s","targetPath":"%s","badBuilds":[501],"lastError":"crashed","updatedAt":1}\n' \
  "$T5/state/backup/500/backup.app" "$T5/apps/target" > "$T5/state/state.json"
chmod 555 "$T5/apps"
if "$BIN" recover --state-dir "$T5/state" 2>/dev/null; then
  chmod 755 "$T5/apps"
  echo "FAIL: recover should fail when target parent dir is read-only" >&2
  exit 1
fi
chmod 755 "$T5/apps"
[ -d "$T5/state/backup/500/backup.app" ]
grep -q '"phase":"rolling_back"' "$T5/state/state.json"
# Now writable -> recover restores OLD-500, and second recover is an idempotent no-op!
"$BIN" recover --state-dir "$T5/state"
[ "$(cat "$T5/apps/target/version.txt")" = "OLD-500" ]
grep -q '"phase":"idle"' "$T5/state/state.json"
"$BIN" recover --state-dir "$T5/state"
[ "$(cat "$T5/apps/target/version.txt")" = "OLD-500" ]
echo "E2E 4e PASS: recover preserves backup/state on unwritable target, then restores idempotently"

# 4f. (R2) apply-mac during active Trial MUST refuse AND preserve existing backup untouched!
T6="$work/e2e-inflight-refuse"
mkdir -p "$T6/target" "$T6/staged" "$T6/state/backup/600/backup.app"
printf 'CUR-601' > "$T6/target/version.txt"
printf 'NEW-602' > "$T6/staged/version.txt"
printf 'LKG-600' > "$T6/state/backup/600/backup.app/version.txt"
printf '{"schemaVersion":1,"phase":"trial","currentBuild":600,"previousBuild":600,"pendingBuild":0,"trialBuild":601,"trialNonce":"abc","trialPid":0,"trialAttempts":1,"maxTrialAttempts":2,"stagedPath":"","backupPath":"%s","targetPath":"%s","badBuilds":[],"lastError":"","updatedAt":1}\n' \
  "$T6/state/backup/600/backup.app" "$T6/target" > "$T6/state/state.json"
if "$BIN" apply-mac --target "$T6/target" --staged "$T6/staged" --state-dir "$T6/state" \
  --build 602 --prev-build 600 --reopen 0 --skip-mac-bundle-check 1 2>/dev/null; then
  echo "FAIL: apply-mac should refuse while Trial is in flight" >&2
  exit 1
fi
[ "$(cat "$T6/state/backup/600/backup.app/version.txt")" = "LKG-600" ]
grep -q '"phase":"trial"' "$T6/state/state.json"
echo "E2E 4f PASS: apply-mac rejects in-flight Trial without touching backup"

# 4g. (R3) Crash mid-Swapping AFTER RENAME_SWAP before rename(staged, backup): target=NEW, staged=OLD, backup missing
T7="$work/e2e-swapping-post-swap"
mkdir -p "$T7/target" "$T7/staged" "$T7/state"
printf 'NEW-701' > "$T7/target/version.txt"
printf '701\n' > "$T7/target/.updater-build"
printf 'OLD-700' > "$T7/staged/version.txt"
printf '700\n' > "$T7/staged/.updater-build"
printf '{"schemaVersion":1,"phase":"swapping","currentBuild":700,"previousBuild":700,"pendingBuild":701,"trialBuild":701,"trialNonce":"","trialPid":0,"trialAttempts":0,"maxTrialAttempts":2,"stagedPath":"%s","backupPath":"%s","targetPath":"%s","badBuilds":[],"lastError":"","updatedAt":1}\n' \
  "$T7/staged" "$T7/state/backup/700/backup.app" "$T7/target" > "$T7/state/state.json"
"$BIN" recover --state-dir "$T7/state"
[ "$(cat "$T7/target/version.txt")" = "OLD-700" ]
grep -q '"phase":"idle"' "$T7/state/state.json"
grep -q '"currentBuild":700' "$T7/state/state.json"
grep -q '"badBuilds":\[\]' "$T7/state/state.json"
echo "E2E 4g PASS: post-swap/pre-rename Swapping crash recovered OLD-700 from staged without blacklisting 701"

# 4g'. The same phase with the old build already in the backup, as a give-back of a refused build cut short leaves it.
T7R="$work/e2e-recover-give-back"
mkdir -p "$T7R/target" "$T7R/state/backup/710/prev.bundle"
printf '711\n' > "$T7R/target/.updater-build"
printf '710\n' > "$T7R/state/backup/710/prev.bundle/.updater-build"
printf '{"schemaVersion":1,"phase":"swapping","currentBuild":710,"previousBuild":710,"pendingBuild":0,"trialBuild":711,"trialNonce":"","trialPid":0,"trialAttempts":1,"maxTrialAttempts":2,"stagedPath":"%s","stagedSha256":"","backupPath":"%s","targetPath":"%s","badBuilds":[],"lastError":"","updatedAt":1}\n' \
  "$T7R/staged" "$T7R/state/backup/710/prev.bundle" "$T7R/target" > "$T7R/state/state.json"
"$BIN" recover --state-dir "$T7R/state" --skip-mac-bundle-check 1
grep -q '710' "$T7R/target/.updater-build"
grep -q '"phase":"idle"' "$T7R/state/state.json"
grep -q '"badBuilds":\[\]' "$T7R/state/state.json"
echo "E2E 4g' PASS: a give-back cut short recovers the old build without blacklisting the new one"

# 4h. Interrupted RollingBack AFTER rollback swap already restored OLD-750 to target -> recover must NOT double-swap!
T8="$work/e2e-double-swap-guard"
mkdir -p "$T8/target" "$T8/state/backup/750/backup.app"
printf 'OLD-750' > "$T8/target/version.txt"
printf '750\n' > "$T8/target/.updater-build"
printf 'BAD-751' > "$T8/state/backup/750/backup.app/version.txt"
printf '751\n' > "$T8/state/backup/750/backup.app/.updater-build"
printf '{"schemaVersion":1,"phase":"rolling_back","currentBuild":750,"previousBuild":750,"pendingBuild":0,"trialBuild":751,"trialNonce":"","trialPid":0,"trialAttempts":1,"maxTrialAttempts":2,"stagedPath":"","backupPath":"%s","targetPath":"%s","badBuilds":[751],"lastError":"crashed","updatedAt":1}\n' \
  "$T8/state/backup/750/backup.app" "$T8/target" > "$T8/state/state.json"
"$BIN" recover --state-dir "$T8/state"
[ "$(cat "$T8/target/version.txt")" = "OLD-750" ]
[ ! -d "$T8/state/backup/750/backup.app" ]
grep -q '"phase":"idle"' "$T8/state/state.json"
echo "E2E 4h PASS: interrupted RollingBack after swap did not double-swap BAD back"

# 4i. (R4 + Astra #5) commit-health rejects missing nonce during watched trial (trialPid > 0)
T9="$work/e2e-commit-guard"
mkdir -p "$T9/state"
read -r T9_PID < <(exec sh -c 'echo $PPID')
printf '{"schemaVersion":1,"phase":"trial","currentBuild":800,"previousBuild":800,"pendingBuild":0,"trialBuild":801,"trialNonce":"secret-nonce","trialPid":%s,"trialAttempts":1,"maxTrialAttempts":2,"stagedPath":"","backupPath":"","targetPath":"","badBuilds":[],"lastError":"","updatedAt":1}\n' \
  "$T9_PID" > "$T9/state/state.json"
if STILLFAIL_UPDATER_NONCE="" "$BIN" commit-health --state-dir "$T9/state" --build 801 2>/dev/null; then
  echo "FAIL: commit-health should reject missing nonce during watched trial" >&2
  exit 1
fi
STILLFAIL_UPDATER_NONCE="secret-nonce" "$BIN" commit-health --state-dir "$T9/state" --build 801
grep -q '"phase":"committed"' "$T9/state/state.json"
echo "E2E 4i PASS: commit-health enforces nonce during watched trial and accepts env nonce + ppid"

# 4i'. (macOS) commit-health without a nonce adopts the trial only for a process of the new build inside the target
# bundle (one LaunchServices answered the helper's launch with): never one outside it, as a process of the replaced
# build is once the swap moved its files to the backup; never another PID than the trial's.
if [ "$(uname -s)" = Darwin ]; then
  T9A="$work/e2e-commit-adopt"
  mkdir -p "$T9A/state" "$T9A/Apps/App.app/Contents/MacOS" "$T9A/backup/prev.bundle/Contents/MacOS"
  cat > "$T9A/Apps/App.app/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.example.adopt</string><key>CFBundleVersion</key><string>901</string></dict></plist>
PLIST
  cat > "$T9A/backup/prev.bundle/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.example.adopt</string><key>CFBundleVersion</key><string>900</string></dict></plist>
PLIST
  # Built here (the linker signs it ad hoc): a copy of a system binary is killed at exec inside a bundle, and on some
  # macOS releases even once re-signed ad hoc.
  printf '#include <unistd.h>\nint main(void) { sleep(30); return 0; }\n' > "$T9A/sample.c"
  cc -o "$T9A/Apps/App.app/Contents/MacOS/App" "$T9A/sample.c"
  cp "$T9A/Apps/App.app/Contents/MacOS/App" "$T9A/backup/prev.bundle/Contents/MacOS/App"
  "$T9A/Apps/App.app/Contents/MacOS/App" &
  IN_PID=$!
  "$T9A/backup/prev.bundle/Contents/MacOS/App" &
  OUT_PID=$!
  adopt_state() {
    printf '{"schemaVersion":1,"phase":"trial","currentBuild":900,"previousBuild":900,"pendingBuild":0,"trialBuild":901,"trialNonce":"adopt-nonce","trialPid":%s,"trialAttempts":1,"maxTrialAttempts":2,"stagedPath":"","backupPath":"%s","targetPath":"%s","badBuilds":[],"lastError":"","updatedAt":1}\n' \
      "$1" "$T9A/backup/prev.bundle" "${2:-$T9A/Apps/App.app}" > "$T9A/state/state.json"
    rm -f "$T9A/state/health.json"
  }
  adopt() { STILLFAIL_UPDATER_NONCE="" "$BIN" commit-health --state-dir "$T9A/state" --build "$1" --pid "$2" --bundle-path "$3" 2>/dev/null; }
  sleep 0.2
  adopt_state "$OUT_PID"
  if adopt 901 "$OUT_PID" "$T9A/Apps/App.app"; then echo "FAIL: adopted a process outside the target (the replaced build's)" >&2; exit 1; fi
  adopt_state 0
  if adopt 901 "$OUT_PID" "$T9A/Apps/App.app"; then echo "FAIL: adopted a process outside the target with no trial pid" >&2; exit 1; fi
  adopt_state 999999
  if adopt 901 "$IN_PID" "$T9A/Apps/App.app"; then echo "FAIL: adopted another pid than the trial's" >&2; exit 1; fi
  adopt_state "$IN_PID"
  if adopt 901 "$IN_PID" "$T9A/backup/prev.bundle"; then echo "FAIL: adopted with a bundle path other than the target" >&2; exit 1; fi
  # Another build than the trial's is no trial receipt at all: commit-health records it as a steady one (exit 0, as
  # before), never with the trial's nonce, and the trial stays open.
  adopt 902 "$IN_PID" "$T9A/Apps/App.app" || true
  if grep -q 'adopt-nonce' "$T9A/state/health.json" 2>/dev/null; then echo "FAIL: adopted another build than the trial's" >&2; exit 1; fi
  grep -q '"phase":"trial"' "$T9A/state/state.json"
  # A target bundle whose CFBundleVersion does not match trial_build must never be adopted without a nonce. A bundle of
  # its own: macOS may refuse to change the files of an app that runs.
  mkdir -p "$T9A/Apps/Other.app/Contents/MacOS"
  cp "$T9A/backup/prev.bundle/Contents/Info.plist" "$T9A/Apps/Other.app/Contents/Info.plist"
  cp "$T9A/backup/prev.bundle/Contents/MacOS/App" "$T9A/Apps/Other.app/Contents/MacOS/App"
  "$T9A/Apps/Other.app/Contents/MacOS/App" &
  OTHER_PID=$!
  sleep 0.2
  adopt_state 0 "$T9A/Apps/Other.app"
  if adopt 901 "$OTHER_PID" "$T9A/Apps/Other.app"; then echo "FAIL: adopted a target bundle whose CFBundleVersion did not match trial_build" >&2; exit 1; fi
  adopt_state "$IN_PID"
  adopt 901 "$IN_PID" "$T9A/Apps/App.app"
  grep -q '"phase":"committed"' "$T9A/state/state.json"
  grep -q 'adopt-nonce' "$T9A/state/health.json"
  adopt_state 0
  adopt 901 "$IN_PID" "$T9A/Apps/App.app"
  grep -q '"phase":"committed"' "$T9A/state/state.json"
  kill "$IN_PID" "$OUT_PID" "$OTHER_PID" 2>/dev/null || true
  wait "$IN_PID" "$OUT_PID" "$OTHER_PID" 2>/dev/null || true
  echo "E2E 4i' PASS: commit-health adopts the trial only for the trial's process inside the target bundle"
fi


# 4i'''. (macOS) A process of the replaced build that LaunchServices started from the target: after the swap its files lie
# in the backup, but `NSRunningApplication.bundleURL` still names the target. Neither `adopts_trial` nor a receipt with the
# trial's nonce may take it for the new build's.
if [ "$(uname -s)" = Darwin ]; then
  T9C="$work/e2e-stale-bundle"
  SB_APP="$T9C/Apps/App.app"
  mkdir -p "$T9C/state" "$T9C/backup" "$SB_APP/Contents/MacOS" "$T9C/next.bundle/Contents/MacOS"
  sb_plist() {
    printf '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.example.stale.p%s</string><key>CFBundleExecutable</key><string>App</string><key>CFBundlePackageType</key><string>APPL</string><key>LSUIElement</key><true/><key>CFBundleVersion</key><string>%s</string></dict></plist>\n' "$$" "$1"
  }
  sb_plist 920 > "$SB_APP/Contents/Info.plist"
  sb_plist 921 > "$T9C/next.bundle/Contents/Info.plist"
  # Says its PID once it has checked in.
  cat > "$T9C/app.m" <<'OBJC'
#import <Cocoa/Cocoa.h>
@interface D : NSObject <NSApplicationDelegate>
@end
@implementation D
- (void)applicationDidFinishLaunching:(NSNotification *)n {
  NSString *out = NSProcessInfo.processInfo.arguments[1];
  [[NSString stringWithFormat:@"%d", getpid()] writeToFile:out atomically:YES encoding:NSUTF8StringEncoding error:nil];
  [NSTimer scheduledTimerWithTimeInterval:60 repeats:NO block:^(NSTimer *t) { exit(0); }];
}
@end
int main(void) {
  @autoreleasepool {
    D *d = [D new];
    NSApplication.sharedApplication.delegate = d;
    [NSApp run];
  }
}
OBJC
  cat > "$T9C/url.m" <<'OBJC'
#import <Cocoa/Cocoa.h>
int main(int c, char **v) {
  @autoreleasepool {
    NSRunningApplication *a = [NSRunningApplication runningApplicationWithProcessIdentifier:atoi(v[1])];
    puts(a.bundleURL.path.lastPathComponent.UTF8String ?: "");
  }
}
OBJC
  cc -fobjc-arc -framework Cocoa -o "$SB_APP/Contents/MacOS/App" "$T9C/app.m"
  cc -fobjc-arc -framework Cocoa -o "$T9C/url" "$T9C/url.m"
  cp "$SB_APP/Contents/MacOS/App" "$T9C/next.bundle/Contents/MacOS/App"
  open -g "$SB_APP" --args "$T9C/pid"
  for _ in $(seq 100); do [ -s "$T9C/pid" ] && break; sleep 0.1; done
  SB_PID="$(cat "$T9C/pid")"
  mv "$SB_APP" "$T9C/backup/prev.bundle"
  mv "$T9C/next.bundle" "$SB_APP"
  # What makes the case: the system still names the target for it.
  [ "$("$T9C/url" "$SB_PID")" = App.app ] || echo "note: the system no longer names the target for the replaced process"
  sb_state() {
    printf '{"schemaVersion":1,"phase":"trial","currentBuild":920,"previousBuild":920,"pendingBuild":0,"trialBuild":921,"trialNonce":"sb-nonce","trialPid":%s,"trialAttempts":1,"maxTrialAttempts":2,"stagedPath":"","backupPath":"%s","targetPath":"%s","badBuilds":[],"lastError":"","updatedAt":1}\n' \
      "$1" "$T9C/backup/prev.bundle" "$SB_APP" > "$T9C/state/state.json"
    rm -f "$T9C/state/health.json"
  }
  sb_health() { STILLFAIL_UPDATER_NONCE="$1" "$BIN" commit-health --state-dir "$T9C/state" --build 921 --pid "$SB_PID" --bundle-path "$SB_APP" 2>/dev/null; }
  SB_FAIL=""
  sb_state 0
  if sb_health ""; then SB_FAIL="adopted a process of the replaced build as the trial's"; fi
  sb_state 0
  if [ -z "$SB_FAIL" ] && sb_health sb-nonce; then SB_FAIL="took the receipt of a process of the replaced build"; fi
  [ -n "$SB_FAIL" ] || [ -d "$T9C/backup/prev.bundle" ] || SB_FAIL="the good build is gone"
  kill "$SB_PID" 2>/dev/null || true
  /System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/LaunchServices.framework/Versions/A/Support/lsregister -u "$SB_APP" 2>/dev/null || true
  [ -z "$SB_FAIL" ] || { echo "FAIL: $SB_FAIL" >&2; exit 1; }
  echo "E2E 4i''' PASS: a process of the replaced build is never taken for the trial's, though the system still names the target for it"
fi

# 4j. (R5) Concurrent double launch-slot during active Trial MUST NOT clobber nonce or quarantine healthy build!
T10="$work/e2e-concurrent-slot"
mkdir -p "$T10/releases/850" "$T10/releases/851" "$T10/state"
cat > "$T10/releases/851/app" <<EOF
#!/bin/sh
sleep 0.3
"$BIN" commit-health --state-dir "$T10/state" --build 851
sleep 0.5
EOF
chmod +x "$T10/releases/851/app"
printf 'build=851\nsha256=test\n' > "$T10/releases/851/.updater-slot-verified"
printf '{"schemaVersion":1,"phase":"staged","currentBuild":850,"previousBuild":0,"pendingBuild":851,"trialBuild":0,"trialNonce":"","trialPid":0,"trialAttempts":0,"maxTrialAttempts":2,"stagedPath":"%s","stagedSha256":"test","backupPath":"","targetPath":"","badBuilds":[],"lastError":"","updatedAt":1}\n' \
  "$T10/releases/851" > "$T10/state/state.json"
"$BIN" launch-slot --root "$T10" --state-dir "$T10/state" --exe app --health-timeout-ms 4000 &
P1=$!
sleep 0.08
"$BIN" launch-slot --root "$T10" --state-dir "$T10/state" --exe app --health-timeout-ms 4000 &
P2=$!
wait "$P1"
wait "$P2"
grep -q '"phase":"committed"' "$T10/state/state.json"
grep -q '"currentBuild":851' "$T10/state/state.json"
grep -q '"badBuilds":\[\]' "$T10/state/state.json"
echo "E2E 4j PASS: concurrent double launch-slot preserved active trial nonce and committed build 851"

# 4k. (Astra #6) Corrupt state.json falls back strictly to lkg.json (never boots unverified highest slot 901)
T11="$work/e2e-corrupt-state"
mkdir -p "$T11/releases/900" "$T11/releases/901" "$T11/state"
cat > "$T11/releases/900/app" <<EOF
#!/bin/sh
echo "booted-lkg-900" > "$T11/booted.txt.tmp" && mv "$T11/booted.txt.tmp" "$T11/booted.txt"
EOF
cat > "$T11/releases/901/app" <<EOF
#!/bin/sh
echo "booted-bad-901" > "$T11/booted.txt.tmp" && mv "$T11/booted.txt.tmp" "$T11/booted.txt"
EOF
chmod +x "$T11/releases/900/app" "$T11/releases/901/app"
printf '{"build":900,"updatedAt":1}\n' > "$T11/state/lkg.json"
printf '{CORRUPT JSON' > "$T11/state/state.json"
"$BIN" launch-slot --root "$T11" --state-dir "$T11/state" --exe app
wait_file_eq "$T11/booted.txt" "booted-lkg-900" 10 0.05
echo "E2E 4k PASS: corrupt state.json booted lkg.json build 900 instead of unverified highest slot 901"

# 4l. (R7 + Astra #6/#7) Quit-time update preserved by recover, ambiguous missing-target rejected, missing state.json consults lkg.json
T12="$work/e2e-quit-recover"
mkdir -p "$T12/target" "$T12/staged" "$T12/state"
printf 'OLD-1000' > "$T12/target/version.txt"
printf 'NEW-1001' > "$T12/staged/version.txt"
"$BIN" apply-mac --target "$T12/target" --staged "$T12/staged" --state-dir "$T12/state" \
  --build 1001 --prev-build 1000 --reopen 0 --skip-mac-bundle-check 1
# Running recover before cold launch MUST NOT roll back or quarantine 1001!
"$BIN" recover --state-dir "$T12/state"
[ "$(cat "$T12/target/version.txt")" = "NEW-1001" ]
grep -q '"phase":"trial"' "$T12/state/state.json"
grep -q '"badBuilds":\[\]' "$T12/state/state.json"
# Cold launch commit-health with --allow-cold-commit commits cleanly
"$BIN" commit-health --state-dir "$T12/state" --build 1001 --allow-cold-commit
grep -q '"phase":"committed"' "$T12/state/state.json"
grep -q '"currentBuild":1001' "$T12/state/state.json"

# Ambiguous missing-target where ONLY candidate B sits in staged MUST fail recover (never rename B into target!)
T13="$work/e2e-ambiguous-missing-target"
mkdir -p "$T13/staged" "$T13/state"
printf 'BAD-1051' > "$T13/staged/version.txt"
printf '1051\n' > "$T13/staged/.updater-build"
printf '{"schemaVersion":1,"phase":"swapping","currentBuild":1050,"previousBuild":1050,"pendingBuild":1051,"trialBuild":1051,"trialNonce":"","trialPid":0,"trialAttempts":0,"maxTrialAttempts":2,"stagedPath":"%s","backupPath":"%s","targetPath":"%s","badBuilds":[],"lastError":"","updatedAt":1}\n' \
  "$T13/staged" "$T13/state/backup/1050/backup.app" "$T13/target" > "$T13/state/state.json"
if "$BIN" recover --state-dir "$T13/state" 2>/dev/null; then
  echo "FAIL: recover must reject ambiguous missing-target with only candidate B in staged" >&2
  exit 1
fi
[ ! -e "$T13/target" ]
grep -q '"phase":"swapping"' "$T13/state/state.json"

# Missing state.json with existing lkg.json MUST boot LKG 1100 (NOT higher unverified slot 1101!)
T14="$work/e2e-missing-state-lkg"
mkdir -p "$T14/releases/1100" "$T14/releases/1101" "$T14/state"
cat > "$T14/releases/1100/app" <<EOF
#!/bin/sh
echo "booted-lkg-1100" > "$T14/booted.txt.tmp" && mv "$T14/booted.txt.tmp" "$T14/booted.txt"
EOF
cat > "$T14/releases/1101/app" <<EOF
#!/bin/sh
echo "booted-unverified-1101" > "$T14/booted.txt.tmp" && mv "$T14/booted.txt.tmp" "$T14/booted.txt"
EOF
chmod +x "$T14/releases/1100/app" "$T14/releases/1101/app"
printf '{"build":1100,"updatedAt":1}\n' > "$T14/state/lkg.json"
"$BIN" launch-slot --root "$T14" --state-dir "$T14/state" --exe app
wait_file_eq "$T14/booted.txt" "booted-lkg-1100" 10 0.05
# Unverified staged slot (missing .updater-slot-verified) MUST be cleared instead of launched!
printf '{"schemaVersion":1,"phase":"staged","currentBuild":1100,"previousBuild":0,"pendingBuild":1101,"trialBuild":0,"trialNonce":"","trialPid":0,"trialAttempts":0,"maxTrialAttempts":2,"stagedPath":"%s","backupPath":"","targetPath":"","badBuilds":[],"lastError":"","updatedAt":2}\n' \
  "$T14/releases/1101" > "$T14/state/state.json"
rm -f "$T14/booted.txt"
"$BIN" launch-slot --root "$T14" --state-dir "$T14/state" --exe app
wait_file_eq "$T14/booted.txt" "booted-lkg-1100" 10 0.05
grep -q '"phase":"idle"' "$T14/state/state.json"
# Cold-launch quit-time update watchdog: process exits before commit-health -> rolls back & relaunches old!
T12B="$work/e2e-cold-watch"
mkdir -p "$T12B/target" "$T12B/staged" "$T12B/state"
printf 'OLD-1020' > "$T12B/target/version.txt"
printf 'BAD-1021' > "$T12B/staged/version.txt"
"$BIN" apply-mac --target "$T12B/target" --staged "$T12B/staged" --state-dir "$T12B/state" \
  --build 1021 --prev-build 1020 --reopen 0 --skip-mac-bundle-check 1
cat > "$T12B/relaunch.sh" <<EOF
#!/bin/sh
cat "$T12B/target/version.txt" > "$T12B/relaunched.txt.tmp" && mv "$T12B/relaunched.txt.tmp" "$T12B/relaunched.txt"
EOF
chmod +x "$T12B/relaunch.sh"
sh -c 'exit 1' &
COLD_PID=$!
wait "$COLD_PID" || true
"$BIN" recover --state-dir "$T12B/state" --watch-cold-pid "$COLD_PID" --health-timeout-ms 3000 --launch-cmd "$T12B/relaunch.sh"
[ "$(cat "$T12B/target/version.txt")" = "OLD-1020" ]
grep -q '"currentBuild":1020' "$T12B/state/state.json"
grep -q '"badBuilds":\[1021\]' "$T12B/state/state.json"
wait_file_eq "$T12B/relaunched.txt" "OLD-1020" 20 0.05

echo "E2E 4l PASS: quit-time recover guard, cold-launch watchdog, ambiguous missing-target refusal, missing-state LKG fallback, and unverified slot rejection verified"

# 4n. Preflight --accept-file handshake, badBuilds rejection, commit-health --bundle-path binding, and recover caller handoff + reopen
T16="$work/e2e-handshake-recover"
mkdir -p "$T16/apps/target" "$T16/staged" "$T16/state"
printf 'OLD-1300' > "$T16/apps/target/version.txt"
printf 'NEW-1301' > "$T16/staged/version.txt"
printf '{"schemaVersion":1,"phase":"idle","currentBuild":1300,"previousBuild":0,"pendingBuild":0,"trialBuild":0,"trialNonce":"","trialPid":0,"trialAttempts":0,"maxTrialAttempts":2,"stagedPath":"","backupPath":"","targetPath":"","badBuilds":[1301],"lastError":"","updatedAt":1}\n' > "$T16/state/state.json"
# Quarantined build MUST NOT create --accept-file and must fail preflight cleanly!
if "$BIN" apply-mac --target "$T16/apps/target" --staged "$T16/staged" --state-dir "$T16/state" \
  --build 1301 --prev-build 1300 --reopen 1 --skip-mac-bundle-check 1 --accept-file "$T16/accept-bad" 2>/dev/null; then
  echo "FAIL: apply-mac must reject quarantined build 1301" >&2
  exit 1
fi
[ ! -f "$T16/accept-bad" ]
# Build 1302 passes preflight -> writes --accept-file BEFORE waiting on --wait-pid, swaps, commits!
cat > "$T16/launch1302.sh" <<EOF
#!/bin/sh
"$BIN" commit-health --state-dir "$T16/state" --build 1302 --bundle-path "$T16/apps/target" --skip-mac-bundle-check 1
sleep 1
EOF
chmod +x "$T16/launch1302.sh"
"$BIN" apply-mac --target "$T16/apps/target" --staged "$T16/staged" --state-dir "$T16/state" \
  --build 1302 --prev-build 1300 --reopen 1 --skip-mac-bundle-check 1 \
  --accept-file "$T16/accept-ok" --launch-cmd "$T16/launch1302.sh"
[ -f "$T16/accept-ok" ]
grep -q '"phase":"committed"' "$T16/state/state.json"
# Mismatched --bundle-path MUST be rejected by commit-health during Trial!
printf '{"schemaVersion":1,"phase":"trial","currentBuild":1302,"previousBuild":1302,"pendingBuild":0,"trialBuild":1303,"trialNonce":"n-1303","trialPid":0,"trialAttempts":1,"maxTrialAttempts":2,"stagedPath":"","backupPath":"","targetPath":"%s","badBuilds":[],"lastError":"","updatedAt":1}\n' \
  "$T16/apps/target" > "$T16/state/state.json"
if "$BIN" commit-health --state-dir "$T16/state" --build 1303 --nonce "n-1303" --bundle-path "$T16/other-copy" --skip-mac-bundle-check 1 2>/dev/null; then
  echo "FAIL: commit-health must reject mismatched --bundle-path" >&2
  exit 1
fi
# Interrupted Swapping with candidate on disk + caller-pid handoff -> writes accept-file, restores OLD, relaunches OLD!
T16R="$work/e2e-recover-handoff"
mkdir -p "$T16R/target" "$T16R/staged" "$T16R/state"
printf 'CAND-1401' > "$T16R/target/version.txt"
printf '1401\n' > "$T16R/target/.updater-build"
printf 'GOOD-1400' > "$T16R/staged/version.txt"
printf '1400\n' > "$T16R/staged/.updater-build"
printf '{"schemaVersion":1,"phase":"swapping","currentBuild":1400,"previousBuild":1400,"pendingBuild":1401,"trialBuild":1401,"trialNonce":"","trialPid":0,"trialAttempts":0,"maxTrialAttempts":2,"stagedPath":"%s","backupPath":"%s","targetPath":"%s","badBuilds":[],"lastError":"","updatedAt":1}\n' \
  "$T16R/staged" "$T16R/state/backup/1400/backup.app" "$T16R/target" > "$T16R/state/state.json"
cat > "$T16R/reopen.sh" <<EOF
#!/bin/sh
cat "$T16R/target/version.txt" > "$T16R/reopened.txt.tmp" && mv "$T16R/reopened.txt.tmp" "$T16R/reopened.txt"
EOF
chmod +x "$T16R/reopen.sh"
sh -c 'while [ ! -f "'"$T16R"'/rec-accept" ]; do sleep 0.02; done; exit 0' &
CALLER_PID=$!
"$BIN" recover --state-dir "$T16R/state" --caller-pid "$CALLER_PID" --reopen 1 \
  --accept-file "$T16R/rec-accept" --skip-mac-bundle-check 1 --launch-cmd "$T16R/reopen.sh"
wait "$CALLER_PID" || true
[ -f "$T16R/rec-accept" ]
[ "$(cat "$T16R/target/version.txt")" = "GOOD-1400" ]
wait_file_eq "$T16R/reopened.txt" "GOOD-1400" 20 0.05
echo "E2E 4n PASS: accept-file preflight handshake, bundle-path binding, and recover caller handoff + reopen verified"


echo "=== [4o] E2E: post-swap Trial WAL write failure rolls back immediately and relaunches old build ==="
T16="$work/e2e-post-swap-wal-fail"
mkdir -p "$T16/Target.app" "$T16/Staged.app" "$T16/state"
echo "1400" > "$T16/Target.app/.updater-build"
echo "1401" > "$T16/Staged.app/.updater-build"
cat > "$T16/launch1400.sh" <<EOF
#!/bin/sh
echo "relaunched-\$(cat "$T16/Target.app/.updater-build")" > "$T16/relaunched.txt.tmp" && mv "$T16/relaunched.txt.tmp" "$T16/relaunched.txt"
EOF
chmod +x "$T16/launch1400.sh"
if STILLFAIL_UPDATER_TEST_FAIL_TRIAL_SAVE=1 "$BIN" apply-mac \
  --target "$T16/Target.app" --staged "$T16/Staged.app" --state-dir "$T16/state" \
  --build 1401 --prev-build 1400 --reopen 1 --skip-mac-bundle-check 1 --require-signed 0 \
  --launch-cmd "$T16/launch1400.sh"; then
  echo "FAIL: apply-mac should return non-zero on post-swap Trial WAL write failure" >&2
  exit 1
fi
[ "$(cat "$T16/Target.app/.updater-build")" = "1400" ]
wait_file_grep "$T16/relaunched.txt" 'relaunched-1400' 20 0.05
grep -q '"currentBuild":1400' "$T16/state/state.json"
echo "E2E 4o PASS: post-swap Trial WAL failure rolled back to 1400 and relaunched previous build"

echo "=== [4q] E2E: stage-slot + launch-slot --wait-pid (happy commit + GC, crash rollback, quarantine rejection) ==="
T18="$work/e2e-stage-slot"
mkdir -p "$T18/root/releases/1499" "$T18/root/releases/1500" "$T18/root/releases/1501" "$T18/state"
cat > "$T18/root/releases/1500/app" <<EOF
#!/bin/sh
echo "ran-1500" >> "$T18/ran.log"
EOF
cat > "$T18/root/releases/1501/app" <<EOF
#!/bin/sh
echo "ran-1501" >> "$T18/ran.log"
"$BIN" commit-health --state-dir "$T18/state" --build 1501
sleep 1
EOF
chmod +x "$T18/root/releases/1500/app" "$T18/root/releases/1501/app"

# Fresh install 1500 -> Idle + LKG
"$BIN" stage-slot --root "$T18/root" --state-dir "$T18/state" --build 1500 --exe app
grep -q '"currentBuild":1500' "$T18/state/state.json"
grep -q '"build":1500' "$T18/state/lkg.json"
[ -f "$T18/root/releases/1500/.updater-slot-verified" ]

# Stage 1501 over 1500, wait for old pid to exit, commit health, GC older 1499 while keeping previous 1500
"$BIN" stage-slot --root "$T18/root" --state-dir "$T18/state" --build 1501 --exe app
grep -q '"phase":"staged"' "$T18/state/state.json"
OLD_APP_PID=$(sh -c 'sleep 0.2 >/dev/null 2>&1 & echo $!')
"$BIN" launch-slot --root "$T18/root" --state-dir "$T18/state" --exe app --wait-pid "$OLD_APP_PID" --health-timeout-ms 4000
grep -q '"phase":"committed"' "$T18/state/state.json"
grep -q '"currentBuild":1501' "$T18/state/state.json"
grep -q '"build":1501' "$T18/state/lkg.json"
[ -d "$T18/root/releases/1500" ]
[ ! -d "$T18/root/releases/1499" ]

# Stage crashing 1502 over 1501 -> launch-slot rolls back to 1501, quarantines 1502, and subsequent stage-slot rejects 1502
mkdir -p "$T18/root/releases/1502"
cat > "$T18/root/releases/1502/app" <<EOF
#!/bin/sh
echo "crash-1502" >> "$T18/ran.log"
exit 1
EOF
chmod +x "$T18/root/releases/1502/app"
"$BIN" stage-slot --root "$T18/root" --state-dir "$T18/state" --build 1502 --exe app
"$BIN" launch-slot --root "$T18/root" --state-dir "$T18/state" --exe app --health-timeout-ms 2000
grep -q '"currentBuild":1501' "$T18/state/state.json"
grep -q '"badBuilds":\[1502\]' "$T18/state/state.json"
if "$BIN" stage-slot --root "$T18/root" --state-dir "$T18/state" --build 1502 --exe app 2>/dev/null; then
  echo "FAIL: stage-slot must reject quarantined build 1502" >&2
  exit 1
fi
echo "E2E 4q PASS: stage-slot + launch-slot --wait-pid happy commit, GC, rollback, and quarantine verified"


echo "=== [4s] E2E: launch-slot --run-dir current (fixed path, cwd=root, rollback, live-instance deferral, repair, fallbacks) ==="
T20="$work/e2e-run-dir"
mkdir -p "$T20/root/releases/1600" "$T20/state"
T20_ROOT_REAL="$(cd "$T20/root" && pwd -P)"
make_slot_app() {
  dir="$1"; ver="$2"; mode="$3"
  mkdir -p "$dir"
  cat > "$dir/app" <<EOF
#!/bin/sh
echo "ver=$ver path=\$0 cwd=\$(pwd -P) nonce=\$STILLFAIL_UPDATER_NONCE args=\$*" >> "$T20/ran.log"
if [ "$mode" = "crash" ]; then
  exit 1
fi
if [ "$mode" = "commit" ] && [ -n "\$STILLFAIL_UPDATER_NONCE" ]; then
  "$BIN" commit-health --state-dir "$T20/state" --build $ver
  sleep 0.3
fi
EOF
  chmod +x "$dir/app"
  printf 'hbc-%s\n' "$ver" > "$dir/core.hbc"
}
make_slot_app "$T20/root/releases/1600" 1600 ok

# Invalid --run-dir names rejected with exit 2
for bad_rd in "../escape" "12345" "a/b" "a\\b" ".hidden"; do
  set +e
  "$BIN" launch-slot --root "$T20/root" --state-dir "$T20/state" --exe app --run-dir "$bad_rd" 2>/dev/null
  bad_rc=$?
  set -e
  if [ "$bad_rc" != 2 ]; then
    echo "FAIL: invalid --run-dir '$bad_rd' expected rc=2, got $bad_rc" >&2
    exit 1
  fi
done

# 1. Fresh 1600 -> materializes releases/current once, runs from releases/current/app with cwd=root; second steady launch is an idempotent no-op
"$BIN" stage-slot --root "$T20/root" --state-dir "$T20/state" --build 1600 --exe app
"$BIN" launch-slot --root "$T20/root" --state-dir "$T20/state" --exe app --run-dir current
wait_file_grep "$T20/ran.log" "ver=1600 path=$T20/root/releases/current/app cwd=$T20_ROOT_REAL nonce= args=" 30 0.05
cmp -s "$T20/root/releases/1600/.updater-slot-verified" "$T20/root/releases/current/.updater-slot-verified"
"$BIN" launch-slot --root "$T20/root" --state-dir "$T20/state" --exe app --run-dir current
mat_count="$(grep -Fc 'materialized build=1600 into current' "$T20/state/updater.log")"
[ "$mat_count" = "1" ]

# 2. Upgrade 1600 -> 1601 -> 1602 with stale temp dirs: fixed path preserved, GC keeps current + 1601, deletes 1600 + stale temps
make_slot_app "$T20/root/releases/1601" 1601 commit
"$BIN" stage-slot --root "$T20/root" --state-dir "$T20/state" --build 1601 --exe app
"$BIN" launch-slot --root "$T20/root" --state-dir "$T20/state" --exe app --run-dir current --health-timeout-ms 4000
grep -Fq '"currentBuild":1601' "$T20/state/state.json"
grep -Fq "ver=1601 path=$T20/root/releases/current/app cwd=$T20_ROOT_REAL" "$T20/ran.log"

mkdir -p "$T20/root/releases/current.staging-999999" "$T20/root/releases/current.replaced-999998"
make_slot_app "$T20/root/releases/1602" 1602 commit
"$BIN" stage-slot --root "$T20/root" --state-dir "$T20/state" --build 1602 --exe app
"$BIN" launch-slot --root "$T20/root" --state-dir "$T20/state" --exe app --run-dir current --health-timeout-ms 4000
grep -Fq '"phase":"committed"' "$T20/state/state.json"
grep -Fq '"currentBuild":1602' "$T20/state/state.json"
grep -Fq "ver=1602 path=$T20/root/releases/current/app cwd=$T20_ROOT_REAL" "$T20/ran.log"
[ -d "$T20/root/releases/current" ]
[ -d "$T20/root/releases/1601" ]
[ ! -d "$T20/root/releases/1600" ]
[ ! -d "$T20/root/releases/current.staging-999999" ]
[ ! -d "$T20/root/releases/current.replaced-999998" ]

# 3. Crashing build 1603 -> rolls back to 1602, quarantines 1603, re-materializes current to 1602, relaunches from current
: > "$T20/ran.log"
make_slot_app "$T20/root/releases/1603" 1603 crash
"$BIN" stage-slot --root "$T20/root" --state-dir "$T20/state" --build 1603 --exe app
"$BIN" launch-slot --root "$T20/root" --state-dir "$T20/state" --exe app --run-dir current --health-timeout-ms 2000
wait_file_grep "$T20/ran.log" "ver=1602 path=$T20/root/releases/current/app cwd=$T20_ROOT_REAL nonce=" 30 0.05
grep -Fq '"currentBuild":1602' "$T20/state/state.json"
grep -Fq '"badBuilds":[1603]' "$T20/state/state.json"
cmp -s "$T20/root/releases/1602/.updater-slot-verified" "$T20/root/releases/current/.updater-slot-verified"

# 4. Live-instance Staged deferral: while current/app is busy, launching with args forwards to 1602 without quarantining 1604
: > "$T20/ran.log"
make_slot_app "$T20/root/releases/1604" 1604 commit
"$BIN" stage-slot --root "$T20/root" --state-dir "$T20/state" --build 1604 --exe app
STILLFAIL_UPDATER_TEST_IN_USE_PATH="$T20/root/releases/current/app" \
  "$BIN" launch-slot --root "$T20/root" --state-dir "$T20/state" --exe app --run-dir current --health-timeout-ms 2000 -- "monoid://deep-link"
wait_file_grep "$T20/ran.log" "ver=1602 path=$T20/root/releases/current/app cwd=$T20_ROOT_REAL nonce= args=monoid://deep-link" 30 0.05
grep -Fq '"phase":"staged"' "$T20/state/state.json"
grep -Fq '"pendingBuild":1604' "$T20/state/state.json"
grep -Fq '"badBuilds":[1603]' "$T20/state/state.json"
# Once no longer busy, next launch activates and commits 1604 from releases/current/app
"$BIN" launch-slot --root "$T20/root" --state-dir "$T20/state" --exe app --run-dir current --health-timeout-ms 4000
grep -Fq '"phase":"committed"' "$T20/state/state.json"
grep -Fq '"currentBuild":1604' "$T20/state/state.json"
grep -Fq "ver=1604 path=$T20/root/releases/current/app cwd=$T20_ROOT_REAL" "$T20/ran.log"

# 4b. Active Trial with --run-dir current: concurrent second launch forwards via releases/current without disturbing trial nonce
mkdir -p "$T20/root/releases/1605"
cat > "$T20/root/releases/1605/app" <<EOF
#!/bin/sh
echo "ver=1605 path=\$0 cwd=\$(pwd -P) nonce=\$STILLFAIL_UPDATER_NONCE args=\$*" >> "$T20/ran.log"
if [ -n "\$STILLFAIL_UPDATER_NONCE" ]; then
  sleep 0.6
  "$BIN" commit-health --state-dir "$T20/state" --build 1605
  sleep 0.2
fi
EOF
chmod +x "$T20/root/releases/1605/app"
printf 'hbc-1605\n' > "$T20/root/releases/1605/core.hbc"
"$BIN" stage-slot --root "$T20/root" --state-dir "$T20/state" --build 1605 --exe app
: > "$T20/ran.log"
"$BIN" launch-slot --root "$T20/root" --state-dir "$T20/state" --exe app --run-dir current --health-timeout-ms 5000 &
TRIAL_BG=$!
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
  grep -Fq '"phase":"trial"' "$T20/state/state.json" 2>/dev/null && break
  sleep 0.05
done
"$BIN" launch-slot --root "$T20/root" --state-dir "$T20/state" --exe app --run-dir current -- "monoid://during-trial"
wait "$TRIAL_BG"
grep -Fq '"phase":"committed"' "$T20/state/state.json"
grep -Fq '"currentBuild":1605' "$T20/state/state.json"
wait_file_grep "$T20/ran.log" "ver=1605 path=$T20/root/releases/current/app cwd=$T20_ROOT_REAL nonce= args=monoid://during-trial" 30 0.05

# 5. Integrity recovery & same-build EQUAL-LENGTH repair invalidation
rm -f "$T20/root/releases/current/core.hbc"
: > "$T20/ran.log"
"$BIN" launch-slot --root "$T20/root" --state-dir "$T20/state" --exe app --run-dir current
wait_file_grep "$T20/ran.log" "ver=1605 path=$T20/root/releases/current/app" 30 0.05
[ -f "$T20/root/releases/current/core.hbc" ]

mkdir -p "$T20/repair-1605"
cp "$T20/root/releases/1605/app" "$T20/repair-1605/app"
# Exact same byte length (9 bytes) as 'hbc-1605\n' with unchanged exe SHA-256!
printf 'FIX-1605\n' > "$T20/repair-1605/core.hbc"
"$BIN" stage-slot --root "$T20/root" --state-dir "$T20/state" --build 1605 --exe app --promote-from "$T20/repair-1605"
[ ! -f "$T20/root/releases/current/.updater-slot-verified" ]
: > "$T20/ran.log"
"$BIN" launch-slot --root "$T20/root" --state-dir "$T20/state" --exe app --run-dir current
wait_file_grep "$T20/ran.log" "ver=1605 path=$T20/root/releases/current/app" 30 0.05
grep -Fq 'FIX-1605' "$T20/root/releases/current/core.hbc"

# 6. Corrupt state.json with FRESH releases/current boots from releases/current read-only
cp "$T20/state/state.json" "$T20/state/state.json.bak"
printf '{corrupt\n' > "$T20/state/state.json"
: > "$T20/ran.log"
"$BIN" launch-slot --root "$T20/root" --state-dir "$T20/state" --exe app --run-dir current
wait_file_grep "$T20/ran.log" "ver=1605 path=$T20/root/releases/current/app cwd=$T20_ROOT_REAL" 30 0.05
mv "$T20/state/state.json.bak" "$T20/state/state.json"

# 7. Fallbacks: legacy-flat rollback invalidates quarantined build's current marker + subdirectory slot runs in place
printf 'source=legacy-flat\n' >> "$T20/root/releases/1605/.updater-slot-verified"
make_slot_app "$T20/root/releases/1606" 1606 crash
"$BIN" stage-slot --root "$T20/root" --state-dir "$T20/state" --build 1606 --exe app
: > "$T20/ran.log"
"$BIN" launch-slot --root "$T20/root" --state-dir "$T20/state" --exe app --run-dir current --health-timeout-ms 2000
wait_file_grep "$T20/ran.log" "ver=1605 path=$T20/root/releases/1605/app cwd=$T20_ROOT_REAL" 30 0.05
grep -Fq '"currentBuild":1605' "$T20/state/state.json"
grep -Fq '"badBuilds":[1603,1606]' "$T20/state/state.json"
[ ! -f "$T20/root/releases/current/.updater-slot-verified" ]

mkdir -p "$T20/root/releases/1607/resources"
make_slot_app "$T20/root/releases/1607" 1607 commit
printf 'asar\n' > "$T20/root/releases/1607/resources/app.asar"
"$BIN" stage-slot --root "$T20/root" --state-dir "$T20/state" --build 1607 --exe app
: > "$T20/ran.log"
"$BIN" launch-slot --root "$T20/root" --state-dir "$T20/state" --exe app --run-dir current --health-timeout-ms 4000
grep -Fq '"currentBuild":1607' "$T20/state/state.json"
grep -Fq "ver=1607 path=$T20/root/releases/1607/app cwd=$T20_ROOT_REAL" "$T20/ran.log"

# Corrupt state.json with stale/missing current -> read-only boot from LKG slot (1607)
printf '{corrupt\n' > "$T20/state/state.json"
: > "$T20/ran.log"
"$BIN" launch-slot --root "$T20/root" --state-dir "$T20/state" --exe app --run-dir current
wait_file_grep "$T20/ran.log" "ver=1607 path=$T20/root/releases/1607/app cwd=$T20_ROOT_REAL" 30 0.05
echo "E2E 4s PASS: launch-slot --run-dir current fixed path, cwd=root, idempotency, active-trial forward, rollback marker invalidation, live-instance deferral, equal-length repair, and fallbacks verified"

# 4t. Manual installer `--clear-quarantine` unblocks a previously quarantined build while keeping other badBuilds and downgrade guard
T21="$work/e2e-clear-quarantine"
mkdir -p "$T21/root/releases/1700" "$T21/root/releases/1702" "$T21/root/releases/1699" "$T21/state"
for b in 1699 1700 1702; do
  printf '#!/bin/sh\nexit 0\n' > "$T21/root/releases/$b/app"
  chmod +x "$T21/root/releases/$b/app"
done
printf '{"schemaVersion":1,"phase":"idle","currentBuild":1700,"previousBuild":0,"pendingBuild":0,"trialBuild":0,"trialNonce":"","trialPid":0,"trialAttempts":0,"maxTrialAttempts":2,"stagedPath":"","stagedSha256":"","backupPath":"","targetPath":"","badBuilds":[1701,1702],"lastError":"trial failed","updatedAt":1}\n' \
  > "$T21/state/state.json"
if "$BIN" stage-slot --root "$T21/root" --state-dir "$T21/state" --build 1702 --exe app 2>/dev/null; then
  echo "FAIL: stage-slot without --clear-quarantine must refuse quarantined build 1702" >&2
  exit 1
fi
if "$BIN" stage-slot --root "$T21/root" --state-dir "$T21/state" --build 1699 --exe app --clear-quarantine 2>/dev/null; then
  echo "FAIL: stage-slot --clear-quarantine must still refuse downgrade 1699 < 1700" >&2
  exit 1
fi
"$BIN" stage-slot --root "$T21/root" --state-dir "$T21/state" --build 1702 --exe app --clear-quarantine
grep -Fq '"phase":"staged"' "$T21/state/state.json"
grep -Fq '"pendingBuild":1702' "$T21/state/state.json"
grep -Fq '"badBuilds":[1701]' "$T21/state/state.json"
grep -q 'stage-slot: cleared quarantine for build=1702' "$T21/state/updater.log"
echo "E2E 4t PASS: stage-slot --clear-quarantine unblocks target build, preserves other badBuilds and downgrade guard"
}

lane_ls_recover() {
  set -euo pipefail
# 4i''. (macOS) A trial whose receipt is on disk but was never committed: `recover` commits it and lets the replaced
# build go. An older updater kept that build as `backup.app`, an app of its own to LaunchServices, whose record must go
# with it (`lsregister -u` once the bundle is removed finds nothing to drop).
if [ "$(uname -s)" = Darwin ]; then
  T9B="$work/e2e-recover-commit"
  LSREGISTER=/System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/LaunchServices.framework/Versions/A/Support/lsregister
  RC_ID="dev.example.recover-commit.p$$"
  RC_BACKUP="$T9B/state/backup/910/backup.app"
  mkdir -p "$T9B/Apps/App.app/Contents/MacOS" "$RC_BACKUP/Contents/MacOS"
  rc_plist() {
    printf '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>%s</string><key>CFBundleExecutable</key><string>App</string><key>CFBundlePackageType</key><string>APPL</string><key>CFBundleVersion</key><string>%s</string></dict></plist>\n' "$RC_ID" "$1"
  }
  rc_plist 911 > "$T9B/Apps/App.app/Contents/Info.plist"
  rc_plist 910 > "$RC_BACKUP/Contents/Info.plist"
  printf '#include <unistd.h>\nint main(void) { sleep(30); return 0; }\n' > "$T9B/sample.c"
  cc -o "$T9B/Apps/App.app/Contents/MacOS/App" "$T9B/sample.c"
  cp "$T9B/Apps/App.app/Contents/MacOS/App" "$RC_BACKUP/Contents/MacOS/App"
  # This run's alone: a run that failed here left its record behind.
  rc_records() { "$LSREGISTER" -dump Bundle | grep -E '^path:' | grep -cF "/$(basename "$work")/e2e-recover-commit/state/backup/910/backup.app" || true; }
  "$LSREGISTER" -f "$RC_BACKUP"
  [ "$(rc_records)" -ge 1 ] || { echo "FAIL: backup.app was not registered to begin with" >&2; exit 1; }
  "$T9B/Apps/App.app/Contents/MacOS/App" &
  RC_PID=$!
  printf '{"schemaVersion":1,"phase":"trial","currentBuild":910,"previousBuild":910,"pendingBuild":0,"trialBuild":911,"trialNonce":"rc-nonce","trialPid":%s,"trialAttempts":1,"maxTrialAttempts":2,"stagedPath":"","backupPath":"%s","targetPath":"%s","badBuilds":[],"lastError":"","updatedAt":1}\n' \
    "$RC_PID" "$RC_BACKUP" "$T9B/Apps/App.app" > "$T9B/state/state.json"
  printf '{"build":911,"pid":%s,"nonce":"rc-nonce","recordedAt":1}\n' "$RC_PID" > "$T9B/state/health.json"
  "$BIN" recover --state-dir "$T9B/state"
  grep -q '"phase":"committed"' "$T9B/state/state.json"
  [ ! -e "$RC_BACKUP" ]
  kill "$RC_PID" 2>/dev/null || true
  wait "$RC_PID" 2>/dev/null || true
  RC_LEFT="$(rc_records)"
  "$LSREGISTER" -u "$T9B/Apps/App.app" 2>/dev/null || true
  [ "$RC_LEFT" = 0 ] || { echo "FAIL: $RC_LEFT LaunchServices record(s) of the removed backup.app left" >&2; exit 1; }
  echo "E2E 4i'' PASS: recover committed the trial and left no LaunchServices record of backup.app"
fi
}

lane_mac_gui() {
  set -euo pipefail
# 4m. macOS real NSWorkspace production path (no --launch-cmd): pre-check-in commit AND pre-check-in hang termination + rollback
if [ "$(uname -s)" = "Darwin" ] && [ "$(launchctl managername 2>/dev/null || true)" = "Aqua" ]; then
  T15="$work/e2e-mac-nsworkspace"
  mkdir -p "$T15/Old.app/Contents/MacOS" "$T15/NewCommit.app/Contents/MacOS" "$T15/NewHang.app/Contents/MacOS" "$T15/state1" "$T15/state2"
  make_mac_plist() {
    cat > "$1/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>fail.still.updater.e2etest</string>
  <key>CFBundleName</key><string>UpdaterE2E</string>
  <key>CFBundleVersion</key><string>$2</string>
  <key>CFBundleExecutable</key><string>stillfail</string>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <key>LSBackgroundOnly</key><true/>
</dict></plist>
PLIST
  }
  make_mac_plist "$T15/Old.app" 1200
  make_mac_plist "$T15/NewCommit.app" 1201
  make_mac_plist "$T15/NewHang.app" 1202
  # Tiny Mach-O binaries (no AppKit check-in -> exercises NSWorkspace timeout/pending path directly!)
  cat > "$T15/old.c" <<'EOF'
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>
int main(void) {
  const char *f = getenv("TEST_OLD_MARKER");
  if (f) {
    char tmp[1024];
    int n = snprintf(tmp, sizeof tmp, "%s.tmp", f);
    if (n > 0 && (size_t)n < sizeof tmp) {
      FILE *fp = fopen(tmp, "w");
      if (fp) { fprintf(fp, "old-1200\n"); fclose(fp); rename(tmp, f); }
    }
  }
  return 0;
}
EOF
  cat > "$T15/commit.c" <<EOF
#include <stdlib.h>
#include <unistd.h>
#include <sys/wait.h>
int main(void) {
  const char *sd = getenv("STILLFAIL_UPDATER_STATE_DIR");
  if (sd) {
    pid_t p = fork();
    if (p == 0) {
      execl("$BIN", "$BIN", "commit-health", "--state-dir", sd, "--build", "1201", (char *)NULL);
      _exit(127);
    }
    int st = 0; waitpid(p, &st, 0);
  }
  sleep(3);
  return 0;
}
EOF
  cat > "$T15/hang.c" <<EOF
#include <stdio.h>
#include <unistd.h>
int main(void) {
  FILE *fp = fopen("$T15/hang.pid.tmp", "w");
  if (fp) { fprintf(fp, "%d\n", (int)getpid()); fclose(fp); rename("$T15/hang.pid.tmp", "$T15/hang.pid"); }
  sleep(30);
  return 0;
}
EOF
  cc -O2 "$T15/old.c" -o "$T15/Old.app/Contents/MacOS/stillfail"
  cc -O2 "$T15/commit.c" -o "$T15/NewCommit.app/Contents/MacOS/stillfail"
  cc -O2 "$T15/hang.c" -o "$T15/NewHang.app/Contents/MacOS/stillfail"
  codesign --force --deep -s - "$T15/Old.app" "$T15/NewCommit.app" "$T15/NewHang.app" 2>/dev/null

  # Case 1: Pre-check-in commit (NSWorkspace open times out -> pending -> health receipt commits cleanly!)
  cp -a "$T15/Old.app" "$T15/Target1.app"
  "$BIN" apply-mac --target "$T15/Target1.app" --staged "$T15/NewCommit.app" --state-dir "$T15/state1" \
    --build 1201 --prev-build 1200 --reopen 1 --health-timeout-ms 3000 --require-signed 0
  grep -q '"phase":"committed"' "$T15/state1/state.json"
  grep -q '"currentBuild":1201' "$T15/state1/state.json"

  # Case 2: Pre-check-in hang (NSWorkspace open times out -> health times out -> bundle process killed -> rolled back to 1200!)
  cp -a "$T15/Old.app" "$T15/Target2.app"
  if TEST_OLD_MARKER="$T15/old_ran.txt" "$BIN" apply-mac --target "$T15/Target2.app" --staged "$T15/NewHang.app" \
    --state-dir "$T15/state2" --build 1202 --prev-build 1200 --reopen 1 --health-timeout-ms 2500 --require-signed 0; then
    echo "FAIL: apply-mac should roll back hung pre-check-in macOS bundle" >&2
    exit 1
  fi
  grep -q '"currentBuild":1200' "$T15/state2/state.json"
  grep -q '"badBuilds":\[1202\]' "$T15/state2/state.json"
  [ -f "$T15/hang.pid" ]
  HPID="$(cat "$T15/hang.pid")"
  if kill -0 "$HPID" 2>/dev/null; then
    echo "FAIL: hung pre-check-in macOS process $HPID survived rollback" >&2
    kill -9 "$HPID" 2>/dev/null || true
    exit 1
  fi
  wait_file_grep "$T15/old_ran.txt" 'old-1200' 20 0.1
  echo "E2E 4m PASS: macOS NSWorkspace pre-check-in commit & pre-check-in hang termination + rollback + old relaunch verified"

  # Case 3: LaunchServices answers "no error, no process" both of a build that crashes as it starts and of one the system
  # does not let run. The first is quarantined after its two starts, the second only given back.
  mkdir -p "$T15/NewCrash.app/Contents/MacOS" "$T15/NewKilled.app/Contents/MacOS" "$T15/state3" "$T15/state4"
  make_mac_plist "$T15/NewCrash.app" 1203
  make_mac_plist "$T15/NewKilled.app" 1204
  printf '#include <stdlib.h>\nint main(void) { abort(); }\n' > "$T15/crash.c"
  # (ended by SIGKILL, as the system ends an app it does not let run. An app of an altered page would leave it to the
  # machine: the macOS 26 runners run one. invar's own updater_sys test covers the kernel's refusal)
  printf '#include <signal.h>\nint main(void) { return raise(SIGKILL); }\n' > "$T15/killed.c"
  cc -O2 "$T15/crash.c" -o "$T15/NewCrash.app/Contents/MacOS/stillfail"
  cc -O2 "$T15/killed.c" -o "$T15/NewKilled.app/Contents/MacOS/stillfail"
  codesign --force --deep -s - "$T15/NewCrash.app" "$T15/NewKilled.app" 2>/dev/null
  cp -a "$T15/Old.app" "$T15/Target3.app"
  cp -a "$T15/Old.app" "$T15/Target4.app"
  rm -f "$T15/old_ran.txt"
  if TEST_OLD_MARKER="$T15/old_ran.txt" "$BIN" apply-mac --target "$T15/Target3.app" --staged "$T15/NewCrash.app" \
    --state-dir "$T15/state3" --build 1203 --prev-build 1200 --reopen 1 --health-timeout-ms 20000 --require-signed 0; then
    echo "FAIL: apply-mac should roll back a macOS build that crashes as it starts" >&2
    exit 1
  fi
  grep -q '"badBuilds":\[1203\]' "$T15/state3/state.json" || { cat "$T15/state3/updater.log" >&2; exit 1; }
  wait_file_grep "$T15/old_ran.txt" 'old-1200' 20 0.1
  rm -f "$T15/old_ran.txt"
  if TEST_OLD_MARKER="$T15/old_ran.txt" "$BIN" apply-mac --target "$T15/Target4.app" --staged "$T15/NewKilled.app" \
    --state-dir "$T15/state4" --build 1204 --prev-build 1200 --reopen 1 --health-timeout-ms 20000 --require-signed 0; then
    echo "FAIL: apply-mac should give back a macOS build the system does not let run" >&2
    exit 1
  fi
  grep -q '"currentBuild":1200' "$T15/state4/state.json"
  grep -q '"badBuilds":\[\]' "$T15/state4/state.json" || { cat "$T15/state4/updater.log" >&2; exit 1; }
  grep -q '"count":1' "$T15/state4/open-failures.json"
  grep -q '1200' "$T15/Target4.app/Contents/Info.plist"
  wait_file_grep "$T15/old_ran.txt" 'old-1200' 20 0.1
  echo "E2E 4m' PASS: macOS quarantines a build that crashes as it starts and only gives back one ended by SIGKILL"

  echo "=== [4p] macOS E2E: post-accept running-bundle grace window (transient child vs persistent Dock reopen) ==="
  T17="$work/e2e-mac-grace"
  mkdir -p "$T17"
  cp -a "$T15/Old.app" "$T17/TargetGraceOk.app"
  cp -a "$T15/Target1.app" "$T17/NewGraceOk.app"
  # Spawn a transient process inside TargetGraceOk.app that exits after ~0.4s (simulating INVAR_WINDOW_OF child)
  cat > "$T17/transient.c" <<EOF
#include <unistd.h>
int main(void) { usleep(800000); return 0; }
EOF
  cc -O2 "$T17/transient.c" -o "$T17/TargetGraceOk.app/Contents/MacOS/child_win"
  "$T17/TargetGraceOk.app/Contents/MacOS/child_win" &
  CHILD_PID=$!
  "$BIN" apply-mac --target "$T17/TargetGraceOk.app" --staged "$T17/NewGraceOk.app" --state-dir "$T17/state_ok" \
    --build 1201 --prev-build 1200 --reopen 1 --health-timeout-ms 4000 --require-signed 0
  wait "$CHILD_PID" 2>/dev/null || true
  grep -q '"phase":"committed"' "$T17/state_ok/state.json"
  grep -q '"currentBuild":1201' "$T17/state_ok/state.json"

  # Persistent process inside TargetGraceBusy.app outlives 3s grace -> apply-mac aborts safely, target untouched
  cp -a "$T15/Old.app" "$T17/TargetGraceBusy.app"
  cp -a "$T15/Target1.app" "$T17/NewGraceBusy.app"
  cat > "$T17/busy.c" <<EOF
#include <unistd.h>
int main(void) { sleep(20); return 0; }
EOF
  cc -O2 "$T17/busy.c" -o "$T17/TargetGraceBusy.app/Contents/MacOS/reopened"
  "$T17/TargetGraceBusy.app/Contents/MacOS/reopened" &
  BUSY_PID=$!
  ACCEPT_BUSY="$T17/accept-busy"
  if "$BIN" apply-mac --target "$T17/TargetGraceBusy.app" --staged "$T17/NewGraceBusy.app" --state-dir "$T17/state_busy" \
    --build 1201 --prev-build 1200 --reopen 1 --health-timeout-ms 3000 --require-signed 0 --accept-file "$ACCEPT_BUSY"; then
    kill "$BUSY_PID" 2>/dev/null || true
    echo "FAIL: apply-mac should abort when another process remains running inside target after 3s grace" >&2
    exit 1
  fi
  kill "$BUSY_PID" 2>/dev/null || true
  wait "$BUSY_PID" 2>/dev/null || true
  [ -f "$ACCEPT_BUSY" ]
  grep -q '1200' "$T17/TargetGraceBusy.app/Contents/Info.plist"
  echo "E2E 4p PASS: post-accept 3s grace window waits for transient child windows and aborts safely on persistent bundle processes"
fi
}

lane_linux_install() {
  set -euo pipefail
if [ "$(uname -s)" = "Linux" ] && [ -f "$ROOT/pion/app/linux/install.sh" ]; then
  echo "=== [4r] Linux E2E: pion/app/linux/install.sh rollbackable legacy migration -> immutable slots -> rollback + quarantine + reinstall ==="
  T19="$work/e2e-linux-install"
  XDG_TEST="$T19/xdg"
  mkdir -p "$XDG_TEST/fail.still.mbui/app" "$T19/pkg200" "$T19/pkg201" "$T19/pkg202"
  # Simulate working legacy flat install 199
  printf '#!/bin/sh\necho ran-199 >> "%s/ran.log"\n' "$T19" > "$XDG_TEST/fail.still.mbui/app/stillfail"
  chmod +x "$XDG_TEST/fail.still.mbui/app/stillfail"
  printf '0.1.199\n' > "$XDG_TEST/fail.still.mbui/app/VERSION"

  make_linux_pkg() {
    dir="$1"; ver="$2"; body="$3"
    cp "$ROOT/pion/app/linux/install.sh" "$dir/install.sh"
    cp "$BIN" "$dir/stillfail-updater"
    chmod +x "$dir/install.sh" "$dir/stillfail-updater"
    printf '%s\n' "$body" > "$dir/stillfail"
    chmod +x "$dir/stillfail"
    printf 'stub-so\n' > "$dir/libstub.so"
    printf 'stub-hbc\n' > "$dir/core.hbc"
    printf 'stub-png\n' > "$dir/icon.png"
    printf '0.1.%s\n' "$ver" > "$dir/VERSION"
  }
  # 200 crashes on first migration -> must roll back to preserved legacy slot 199 and quarantine 200!
  make_linux_pkg "$T19/pkg200" 200 "$(printf '#!/bin/sh\necho crash-200 >> "%s/ran.log"\nexit 1' "$T19")"
  make_linux_pkg "$T19/pkg201" 201 "$(printf '#!/bin/sh\necho ran-201 >> "%s/ran.log"\n"%s/fail.still.mbui/stillfail-updater" commit-health --state-dir "%s/fail.still.mbui/updater" --build 201\nsleep 1' "$T19" "$XDG_TEST" "$XDG_TEST")"
  make_linux_pkg "$T19/pkg202" 202 "$(printf '#!/bin/sh\necho crash-202 >> "%s/ran.log"\nexit 1' "$T19")"

  # 1. Crashing first-time migration from legacy flat 199 -> 200 MUST preserve 199, roll back to 199, and quarantine 200
  XDG_DATA_HOME="$XDG_TEST" sh "$T19/pkg200/install.sh" >/dev/null
  [ -x "$XDG_TEST/fail.still.mbui/releases/199/stillfail" ]
  [ -f "$XDG_TEST/fail.still.mbui/releases/199/.updater-slot-verified" ]
  [ -f "$XDG_TEST/fail.still.mbui/releases/200/.updater-slot-verified" ]
  [ -f "$XDG_TEST/fail.still.mbui/app/.updater-wrapper" ]
  grep -q 'launch-slot' "$XDG_TEST/applications/fail.still.mbui.desktop"
  grep -q '"phase":"staged"' "$XDG_TEST/fail.still.mbui/updater/state.json"
  grep -q '"currentBuild":199' "$XDG_TEST/fail.still.mbui/updater/state.json"
  grep -q '"build":199' "$XDG_TEST/fail.still.mbui/updater/lkg.json"
  "$XDG_TEST/fail.still.mbui/stillfail-updater" launch-slot --root "$XDG_TEST/fail.still.mbui" \
    --state-dir "$XDG_TEST/fail.still.mbui/updater" --exe stillfail --health-timeout-ms 2000
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do grep -q 'ran-199' "$T19/ran.log" 2>/dev/null && break; sleep 0.05; done
  grep -q 'ran-199' "$T19/ran.log"
  grep -q '"currentBuild":199' "$XDG_TEST/fail.still.mbui/updater/state.json"
  grep -q '"badBuilds":\[200\]' "$XDG_TEST/fail.still.mbui/updater/state.json"
  if XDG_DATA_HOME="$XDG_TEST" sh "$T19/pkg200/install.sh" >/dev/null 2>&1; then
    echo "FAIL: install.sh must refuse quarantined first-migration build 200" >&2
    exit 1
  fi

  # 2. Upgrade 199 -> 201 (healthy commit via clean-env wrapper simulating autostart, GC older 198 + dead staging while keeping 199)
  mkdir -p "$XDG_TEST/fail.still.mbui/releases/198" "$XDG_TEST/fail.still.mbui/releases/198.staging.999999"
  XDG_DATA_HOME="$XDG_TEST" sh "$T19/pkg201/install.sh" >/dev/null
  grep -q '"phase":"staged"' "$XDG_TEST/fail.still.mbui/updater/state.json"
  [ -d "$XDG_TEST/fail.still.mbui/releases/199" ]
  grep -q 'export INVAR_APP_ID=' "$XDG_TEST/fail.still.mbui/app/stillfail"
  env -i PATH="$PATH" HOME="$HOME" "$XDG_TEST/fail.still.mbui/app/stillfail"
  grep -q '"phase":"committed"' "$XDG_TEST/fail.still.mbui/updater/state.json"
  grep -q '"currentBuild":201' "$XDG_TEST/fail.still.mbui/updater/state.json"
  [ -d "$XDG_TEST/fail.still.mbui/releases/199" ]
  [ ! -d "$XDG_TEST/fail.still.mbui/releases/198" ]
  [ ! -d "$XDG_TEST/fail.still.mbui/releases/198.staging.999999" ]

  # 2b. Same-build repair: deleting `core.hbc` inside active slot 201 and reinstalling 201 restores `core.hbc`
  rm -f "$XDG_TEST/fail.still.mbui/releases/201/core.hbc"
  XDG_DATA_HOME="$XDG_TEST" sh "$T19/pkg201/install.sh" >/dev/null
  [ -f "$XDG_TEST/fail.still.mbui/releases/201/core.hbc" ]

  # 3. Upgrade 201 -> 202 (crashing build -> rollback to 201 + quarantine 202 -> install.sh refuses 202)
  XDG_DATA_HOME="$XDG_TEST" sh "$T19/pkg202/install.sh" >/dev/null
  "$XDG_TEST/fail.still.mbui/stillfail-updater" launch-slot --root "$XDG_TEST/fail.still.mbui" \
    --state-dir "$XDG_TEST/fail.still.mbui/updater" --exe stillfail --health-timeout-ms 2000
  grep -q '"currentBuild":201' "$XDG_TEST/fail.still.mbui/updater/state.json"
  grep -q '"badBuilds":\[200,202\]' "$XDG_TEST/fail.still.mbui/updater/state.json"
  if XDG_DATA_HOME="$XDG_TEST" sh "$T19/pkg202/install.sh" >/dev/null 2>&1; then
    echo "FAIL: install.sh must refuse quarantined build 202" >&2
    exit 1
  fi

  # 4. Reinstall after wiping releases/ (simulating uninstall+reinstall): resets cleanly without broken rollback target while keeping badBuilds
  rm -rf "$XDG_TEST/fail.still.mbui/releases"
  XDG_DATA_HOME="$XDG_TEST" sh "$T19/pkg201/install.sh" >/dev/null
  grep -q '"phase":"idle"' "$XDG_TEST/fail.still.mbui/updater/state.json"
  grep -q '"currentBuild":201' "$XDG_TEST/fail.still.mbui/updater/state.json"
  if XDG_DATA_HOME="$XDG_TEST" sh "$T19/pkg202/install.sh" >/dev/null 2>&1; then
    echo "FAIL: reinstall must preserve badBuilds quarantine for 202" >&2
    exit 1
  fi

  # 5. Stale state.json (pointing to deleted slot 205) + legacy flat 199 -> install.sh still respects --prev-build 199 for rollback
  T19B="$work/e2e-linux-stale-state"
  mkdir -p "$T19B/xdg/fail.still.mbui/app" "$T19B/xdg/fail.still.mbui/updater"
  printf '#!/bin/sh\necho ran-199-stale >> "%s/ran.log"\n' "$T19B" > "$T19B/xdg/fail.still.mbui/app/stillfail"
  chmod +x "$T19B/xdg/fail.still.mbui/app/stillfail"
  printf '0.1.199\n' > "$T19B/xdg/fail.still.mbui/app/VERSION"
  printf '{"schemaVersion":1,"phase":"committed","currentBuild":205,"previousBuild":0,"pendingBuild":0,"trialBuild":0,"trialNonce":"","trialPid":0,"trialAttempts":0,"maxTrialAttempts":2,"stagedPath":"","stagedSha256":"","backupPath":"","targetPath":"","badBuilds":[],"lastError":"","updatedAt":1}\n' > "$T19B/xdg/fail.still.mbui/updater/state.json"
  XDG_DATA_HOME="$T19B/xdg" sh "$T19/pkg202/install.sh" >/dev/null
  grep -q '"phase":"staged"' "$T19B/xdg/fail.still.mbui/updater/state.json"
  grep -q '"currentBuild":199' "$T19B/xdg/fail.still.mbui/updater/state.json"
  grep -q '"build":199' "$T19B/xdg/fail.still.mbui/updater/lkg.json"
  "$T19B/xdg/fail.still.mbui/stillfail-updater" launch-slot --root "$T19B/xdg/fail.still.mbui" \
    --state-dir "$T19B/xdg/fail.still.mbui/updater" --exe stillfail --health-timeout-ms 2000
  grep -q '"currentBuild":199' "$T19B/xdg/fail.still.mbui/updater/state.json"
  grep -q '"badBuilds":\[202\]' "$T19B/xdg/fail.still.mbui/updater/state.json"

  # 6. Pre-existing unverified partial `releases/199` dir (EVEN if it already contains an executable `stillfail`
  # without sibling `core.hbc`) during legacy flat 199 migration must be refreshed completely from the runnable flat
  # install before removing `$app`; and interrupted `.replaced-<dead_pid>` recovery must work BOTH on `launch-slot`
  # AND on `stage-slot` invoked before `launch-slot`.
  T19C="$work/e2e-linux-partial-prev"
  mkdir -p "$T19C/xdg/fail.still.mbui/app" "$T19C/xdg/fail.still.mbui/releases/199"
  printf '#!/bin/sh\n[ -f "$(dirname "$0")/core.hbc" ] || exit 42\necho ran-199-partial >> "%s/ran.log"\n' "$T19C" > "$T19C/xdg/fail.still.mbui/app/stillfail"
  chmod +x "$T19C/xdg/fail.still.mbui/app/stillfail"
  printf 'legacy-hbc-199\n' > "$T19C/xdg/fail.still.mbui/app/core.hbc"
  printf '0.1.199\n' > "$T19C/xdg/fail.still.mbui/app/VERSION"
  # Seed a partial leftover `releases/199` containing an executable stub AND a real `.updater-slot-verified` marker
  # WITHOUT `core.hbc` — migration MUST still refresh `releases/199` from the complete runnable flat `$app`.
  cp "$T19C/xdg/fail.still.mbui/app/stillfail" "$T19C/xdg/fail.still.mbui/releases/199/stillfail"
  chmod +x "$T19C/xdg/fail.still.mbui/releases/199/stillfail"
  printf 'build=199\nsha256=deadbeef\n' > "$T19C/xdg/fail.still.mbui/releases/199/.updater-slot-verified"
  XDG_DATA_HOME="$T19C/xdg" sh "$T19/pkg202/install.sh" >/dev/null
  grep -q '"phase":"staged"' "$T19C/xdg/fail.still.mbui/updater/state.json"
  grep -q '"currentBuild":199' "$T19C/xdg/fail.still.mbui/updater/state.json"
  [ -f "$T19C/xdg/fail.still.mbui/releases/199/core.hbc" ]
  [ -f "$T19C/xdg/fail.still.mbui/releases/199/.updater-slot-verified" ]
  "$T19C/xdg/fail.still.mbui/stillfail-updater" launch-slot --root "$T19C/xdg/fail.still.mbui" \
    --state-dir "$T19C/xdg/fail.still.mbui/updater" --exe stillfail --health-timeout-ms 2000
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do grep -q 'ran-199-partial' "$T19C/ran.log" 2>/dev/null && break; sleep 0.05; done
  grep -q '"currentBuild":199' "$T19C/xdg/fail.still.mbui/updater/state.json"
  grep -q '"badBuilds":\[202\]' "$T19C/xdg/fail.still.mbui/updater/state.json"
  grep -q 'ran-199-partial' "$T19C/ran.log"
  # 6b. Simulate interrupted same-build repair (`releases/199` renamed to `releases/199.replaced-999999`), then
  # run `launch-slot` directly -> restores `releases/199` before boot.
  mv "$T19C/xdg/fail.still.mbui/releases/199" "$T19C/xdg/fail.still.mbui/releases/199.replaced-999999"
  : > "$T19C/ran.log"
  "$T19C/xdg/fail.still.mbui/stillfail-updater" launch-slot --root "$T19C/xdg/fail.still.mbui" \
    --state-dir "$T19C/xdg/fail.still.mbui/updater" --exe stillfail --health-timeout-ms 2000
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do grep -q 'ran-199-partial' "$T19C/ran.log" 2>/dev/null && break; sleep 0.05; done
  [ -x "$T19C/xdg/fail.still.mbui/releases/199/stillfail" ]
  grep -q 'ran-199-partial' "$T19C/ran.log"
  # 6c. Simulate interrupted same-build repair (`releases/199` renamed to `releases/199.replaced-999998`), then
  # install a NEW crashing build 203 (`stage-slot` BEFORE `launch-slot`) -> `stage-slot` must recover `releases/199`
  # under lock first so 203 is staged over 199 (not promoted as fresh currentBuild=203), and launching 203 rolls back to 199.
  mkdir -p "$T19/pkg203"
  make_linux_pkg "$T19/pkg203" 203 "$(printf '#!/bin/sh\necho crash-203 >> "%s/ran.log"\nexit 1' "$T19C")"
  mv "$T19C/xdg/fail.still.mbui/releases/199" "$T19C/xdg/fail.still.mbui/releases/199.replaced-999998"
  : > "$T19C/ran.log"
  XDG_DATA_HOME="$T19C/xdg" sh "$T19/pkg203/install.sh" >/dev/null
  [ -x "$T19C/xdg/fail.still.mbui/releases/199/stillfail" ]
  grep -q '"phase":"staged"' "$T19C/xdg/fail.still.mbui/updater/state.json"
  grep -q '"currentBuild":199' "$T19C/xdg/fail.still.mbui/updater/state.json"
  grep -q '"pendingBuild":203' "$T19C/xdg/fail.still.mbui/updater/state.json"
  "$T19C/xdg/fail.still.mbui/stillfail-updater" launch-slot --root "$T19C/xdg/fail.still.mbui" \
    --state-dir "$T19C/xdg/fail.still.mbui/updater" --exe stillfail --health-timeout-ms 2000
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do grep -q 'ran-199-partial' "$T19C/ran.log" 2>/dev/null && break; sleep 0.05; done
  grep -q '"currentBuild":199' "$T19C/xdg/fail.still.mbui/updater/state.json"
  grep -q '"badBuilds":\[202,203\]' "$T19C/xdg/fail.still.mbui/updater/state.json"
  grep -q 'ran-199-partial' "$T19C/ran.log"

  # 7. A migration from a flat install killed after each change install.sh makes (bash's DEBUG trap, SIGKILL):
  # what the old icon opens (`app/stillfail`) must still open the old or the new version, and installing again must
  # finish, with the real old version in the rollback slot and none of the killed installer's files left.
  T19D="$work/e2e-linux-killed"
  D_ROOT="$T19D/home/.local/share/fail.still.mbui"
  D_APPS="$T19D/home/.local/share/applications"
  mkdir -p "$T19D/flat" "$T19D/pkg"
  printf '#!/bin/sh\n[ -f "$(dirname "$0")/core.hbc" ] || exit 42\necho ran-199 >> "%s/ran.log"\n' "$T19D" > "$T19D/flat/stillfail"
  chmod +x "$T19D/flat/stillfail"
  printf 'legacy-hbc-199\n' > "$T19D/flat/core.hbc"
  printf '0.1.199\n' > "$T19D/flat/VERSION"
  make_linux_pkg "$T19D/pkg" 200 "$(printf '#!/bin/sh\necho ran-200 >> "%s/ran.log"\n"%s/stillfail-updater" commit-health --state-dir "%s/updater" --build 200' "$T19D" "$D_ROOT" "$D_ROOT")"
  # The files there and what they hold (the updater's own state, which holds the time, by name alone), pids taken out
  cat > "$T19D/state.sh" <<'EOF'
cd "$HOME" && { find . && find . -type f ! -path '*/updater/*' -exec cksum {} +; } |
  sed -E 's/\.[0-9]+(\/|$)/.pid\1/g' | sort | cksum
EOF
  # Before each command: a line of what is there (KILL_AT=never), or the kill at the one it says
  cat > "$T19D/kill-at.sh" <<'EOF'
set -T
kill_step=0
trap 'if [ "$BASH_SUBSHELL" = 0 ]; then
  kill_step=$((kill_step + 1))
  if [ "$KILL_AT" = never ]; then env -u BASH_ENV sh "${KILL_LOG%/*}/state.sh" >> "$KILL_LOG"
  elif [ "$kill_step" = "$KILL_AT" ]; then echo "$BASH_COMMAND" > "$KILL_LOG"; kill -9 $$; fi
fi' DEBUG
EOF
  killed_env() { env -u XDG_DATA_HOME -u XDG_CONFIG_HOME HOME="$T19D/home" "$@"; }
  # What the old icon opens: the old version, the new one, or nothing
  opened() {
    : > "$T19D/ran.log"
    killed_env "$D_ROOT/app/stillfail" >/dev/null 2>&1 || true
    tr '\n' ' ' < "$T19D/ran.log"
  }
  killed_failures=0
  killed_fail() { echo "FAIL: killed before step $step ($(head -n 1 "$T19D/killed")): $1" >&2; killed_failures=$((killed_failures + 1)); }
  flat_home() {
    rm -rf "${T19D:?}/home"
    mkdir -p "$D_ROOT/releases" "$D_APPS"
    cp -a "$T19D/flat" "$D_ROOT/app"
    printf '[Desktop Entry]\nExec="%s/app/stillfail"\n' "$D_ROOT" > "$D_APPS/fail.still.mbui.desktop"
  }
  # Most commands change no file: the kills are before those whose files differ from the command's before.
  flat_home
  killed_env BASH_ENV="$T19D/kill-at.sh" KILL_AT=never KILL_LOG="$T19D/states" bash "$T19D/pkg/install.sh" >/dev/null
  killed_steps="$(awk '$0 != last { print NR } { last = $0 }' "$T19D/states")"
  killed_checked=0
  for step in $killed_steps; do
    flat_home
    if [ "$step" = 1 ]; then
      # (what killed installers left, older ones too, and one name that is not an installer's)
      mkdir -p "$D_ROOT/releases/198.staging.999999" "$D_ROOT/.legacy-app.999999" "$D_ROOT/releases/198.staging.keep"
      : > "$D_ROOT/app/stillfail.new.999999"
      : > "$D_ROOT/stillfail-updater.new.999999"
      : > "$D_APPS/fail.still.mbui.desktop.new.999999"
    fi
    rc=0
    # (in a subshell of its own, whose word of the kill goes with it)
    (killed_env BASH_ENV="$T19D/kill-at.sh" KILL_AT="$step" KILL_LOG="$T19D/killed" bash "$T19D/pkg/install.sh" >/dev/null; exit $?) 2>/dev/null || rc=$?
    [ "$rc" = 137 ] || { echo "FAIL: install.sh ended with $rc, not killed before step $step" >&2; exit 1; }
    killed_checked=$((killed_checked + 1))

    rm -rf "${T19D:?}/kept"
    cp -a "$T19D/home" "$T19D/kept"
    case "$(opened)" in "ran-199 " | "ran-200 ") ;; *) killed_fail "the old icon opens nothing" ;; esac
    # (install again from what the kill left, not from what opening the app made of it)
    rm -rf "${T19D:?}/home"
    mv "$T19D/kept" "$T19D/home"
    killed_env sh "$T19D/pkg/install.sh" >/dev/null || { killed_fail "installing again failed"; continue; }
    for f in stillfail core.hbc VERSION; do
      cmp -s "$T19D/flat/$f" "$D_ROOT/releases/199/$f" || killed_fail "the rollback slot has not the old version's $f"
    done
    grep -q '"currentBuild":199' "$D_ROOT/updater/state.json" || killed_fail "the state does not roll back to 199"
    [ ! -e "$D_ROOT/releases/1" ] || killed_fail "the launcher script was kept as an old version"
    grep -q 'launch-slot' "$D_APPS/fail.still.mbui.desktop" || killed_fail "the new icon is missing"
    [ "$(ls -A "$D_ROOT/app" | LC_ALL=C sort | tr '\n' ' ')" = ".updater-wrapper stillfail " ] || killed_fail "app/ holds $(ls -A "$D_ROOT/app" | tr '\n' ' ')"
    left="$(find "$T19D/home" | grep -E '\.(new|staging|legacy-app)\.[0-9]+$' || true)"
    [ -z "$left" ] || killed_fail "left behind: $(echo "$left" | sed 's|.*/||' | tr '\n' ' ')"
    [ "$step" != 1 ] || [ -d "$D_ROOT/releases/198.staging.keep" ] || killed_fail "a directory that is not the installer's was removed"
    [ "$(opened)" = "ran-200 " ] || killed_fail "the new version does not open after installing again"
  done
  [ "$killed_checked" -gt 5 ] || { echo "FAIL: only $killed_checked states of a killed install checked" >&2; exit 1; }
  [ "$killed_failures" = 0 ] || { echo "FAIL: $killed_failures failures over $killed_checked states of a killed install" >&2; exit 1; }
  echo "killed at $killed_checked different states of $(wc -l < "$T19D/states" | tr -d ' ') commands: each opens and installs again"

  echo "E2E 4r PASS: Linux install.sh rollbackable legacy migration, autostart wrapper env, same-build repair, stale-state & partial-prev fail-closed recovery, interrupted-replace recovery (launch & stage), rollback, quarantine, and a migration killed at every step verified"
fi
}

# Shared station-apply helpers (each sa_* lane registers its own private SA_PID + EXIT trap).
      sa_sha256() {
        if command -v sha256sum >/dev/null 2>&1; then
          sha256sum "$1" | awk '{print $1}'
        else
          shasum -a 256 "$1" | awk '{print $1}'
        fi
      }

      sa_assert_clean() {
        local d="$1"
        [ ! -e "$d/run/install.lock" ] || { echo "FAIL: install.lock leaked in $d" >&2; exit 1; }
        local left
        left="$(find "$d/run" -maxdepth 1 -name '.stage-*' 2>/dev/null || true)"
        [ -z "$left" ] || { echo "FAIL: stage dir leaked: $left" >&2; exit 1; }
      }

      make_fake_rescue() {
        local d="$1"
        mkdir -p "$d/rescue/bin/current"
        printf '#!/bin/sh\nexit 0\n' > "$d/rescue/bin/current/stillfail-rescue"
        chmod +x "$d/rescue/bin/current/stillfail-rescue"
      }

      make_host_update_meta() {
        local d="$1"
        local run_id="$2"
        local script="${3:-$d/run/host-fallback.sh}"
        mkdir -p "$d/run"
        if [ ! -e "$script" ]; then
          printf '#!/bin/sh\nexit 0\n' > "$script"
          chmod +x "$script"
        fi
        printf '{"run":"%s","at":%s}\n' "$run_id" "$run_id" > "$d/run/update.started"
        printf '{"script":"%s","given":[],"version":"0.1.101","at":%s,"run":"%s"}\n' "$script" "$run_id" "$run_id" > "$d/run/update.fallback.$run_id.json"
      }

      start_fake_launcher() {
        local src_c="$1" data_dir="$2" run_dir="$3" started="$4" mode="$5" sig_mark="${6:-}"
        local fake_bin="$data_dir/app/stillfail-station-fake"
        : "$src_c"
        mkdir -p "$data_dir/app"
        cp "$FAKE_LAUNCHER_BIN" "$fake_bin"
        chmod +x "$fake_bin"
        "$fake_bin" "$run_dir" "$started" "$mode" "$sig_mark" &
        SA_PID=$!
        wait_file_grep "$run_dir/station.json" "\"startedAt\":$started" 40 0.05
      }

      sa_work="$(cd "$work" && pwd -P)"

      make_station_tar() {
        local src="$1" out="$2" ver="$3" node_ver="${4:-}"
        rm -rf "$src"
        mkdir -p "$src/stillfail/station"
        printf '%s\n' "$ver" > "$src/stillfail/VERSION"
        printf '#!/bin/sh\nexit 0\n' > "$src/stillfail/station/stillfail-station-pion"
        chmod +x "$src/stillfail/station/stillfail-station-pion"
        if [ -n "$node_ver" ]; then
          printf '%s\n' "$node_ver" > "$src/stillfail/NODE_VERSION"
        fi
        tar -cf "$out" -C "$src" stillfail
      }


lane_sa_2e() {
  set -euo pipefail
      SA_PID=""
      SUP_PID=""
      kill_and_wait_pid() {
        local _p="$1"
        if [ -n "$_p" ] && [ "$_p" -gt 1 ] 2>/dev/null; then
          kill "$_p" 2>/dev/null || true
          wait "$_p" 2>/dev/null || true
        fi
      }
      sa_cleanup() {
        kill_and_wait_pid "${SA_PID:-}"
        kill_and_wait_pid "${SUP_PID:-}"
        SA_PID=""
        SUP_PID=""
      }
      trap sa_cleanup EXIT

      # 4n-2e: Real abi=2;rev=1 (0.1.19411) pass-1 -> abi=4 pass-2 relay:
      # (1) detached fallback outlives short pass-1 outer timeout and uniquely writes update.exit=0;
      # (2) update.started without fallback record is refused before swap with exit 75.
      T23E="$sa_work/e2e-sa-abi2-to-abi4"
      OLD2_ROOT="$T23E/old-root"
      mkdir -p "$OLD2_ROOT/pion/updater"
      ln -s "$ROOT/pion/base" "$OLD2_ROOT/pion/base"
      ln -s "$ROOT/pion/station" "$OLD2_ROOT/pion/station"
      cp -R "$UPDATER_DIR/pion.toml" "$UPDATER_DIR/packages" "$UPDATER_DIR/scripts" "$OLD2_ROOT/pion/updater/"
      if [ -f "$UPDATER_DIR/pion.lock" ]; then cp "$UPDATER_DIR/pion.lock" "$OLD2_ROOT/pion/updater/"; fi
      python3 - "$OLD2_ROOT/pion/updater/packages/updater_cli/src/station_apply.pion" <<'PY'
import pathlib, sys
p = pathlib.Path(sys.argv[1])
src = p.read_text()
old_abi = (
    'pub let STATION_APPLY_ABI : Int = 4\n'
    'pub let STATION_APPLY_REV : Int = 3\n'
    'let STATION_APPLY_ABI_MARKER : String = "stillfail-station-apply-abi=4;rev=3;"'
)
new_abi = (
    'pub let STATION_APPLY_ABI : Int = 2\n'
    'pub let STATION_APPLY_REV : Int = 1\n'
    'let STATION_APPLY_ABI_MARKER : String = "stillfail-station-apply-abi=2;rev=1;"'
)
assert src.count(old_abi) == 1, "expected single ABI=4 declaration"
src = src.replace(old_abi, new_abi, 1)
old_to = "timeout_ms=opts.handoff_wait_ms + 180000L,"
new_to = "timeout_ms=opts.handoff_wait_ms + 500L,"
assert src.count(old_to) == 1, "expected single pass-1 outer timeout"
src = src.replace(old_to, new_to, 1)
p.write_text(src)
PY
      OLD2_BIN="$T23E/stillfail-updater-abi2"
      UPDATER_HOST_CC=1 bash "$OLD2_ROOT/pion/updater/scripts/build.sh" "" "$OLD2_BIN" >/dev/null
      OLD2_HITS="$(grep -aoE 'stillfail-station-apply-abi=[0-9]+;rev=[0-9]+;' "$OLD2_BIN" | sort -u)"
      [ "$OLD2_HITS" = "stillfail-station-apply-abi=2;rev=1;" ] || { echo "FAIL 4n-2e: unexpected old2 ABI marker: $OLD2_HITS" >&2; exit 1; }

      # 4n-2e (1): legacy shared update.fallback.json + sleep 2 fallback outlives pass-1 outer timeout (handoff+500ms),
      # and STILLFAIL_UPDATE_BASE matches post-swap app_now() (also triggers stand_down when B finishes and clears update.started).
      mkdir -p "$T23E/case1/data/app/station" "$T23E/case1/data/run"
      make_fake_rescue "$T23E/case1/data"
      printf '0.1.100\n' > "$T23E/case1/data/app/VERSION"
      cp "$OLD2_BIN" "$T23E/case1/data/app/station/stillfail-updater"
      cp "$OLD2_BIN" "$T23E/case1/data/run/stillfail-apply"
      mkdir -p "$T23E/case1/src/stillfail/station"
      printf '0.1.101\n' > "$T23E/case1/src/stillfail/VERSION"
      printf '#!/bin/sh\nexit 0\n' > "$T23E/case1/src/stillfail/station/stillfail-station-pion"
      cp "$BIN" "$T23E/case1/src/stillfail/station/stillfail-updater"
      chmod +x "$T23E/case1/src/stillfail/station/stillfail-station-pion" "$T23E/case1/src/stillfail/station/stillfail-updater"
      tar -cf "$T23E/case1/release.tar" -C "$T23E/case1/src" stillfail
      SHA2E1="$(sa_sha256 "$T23E/case1/release.tar")"
      printf '{"run":"1025","at":1025}\n' > "$T23E/case1/data/run/update.started"
      cat > "$T23E/case1/fallback.sh" <<'EOF'
#!/bin/sh
set -eu
app="$STILLFAIL_DATA/app"
cur="$STILLFAIL_DATA"
run_id="${STILLFAIL_UPDATE_RUN:-}"
run_base="${STILLFAIL_UPDATE_BASE:-}"
app_now() {
  printf '%s:%s' "$(ls -di "$app" 2>/dev/null | awk '{print $1}')" "$(cat "$app/VERSION" "$app/BUILD" "$app/OVERRIDE" 2>/dev/null | cksum)"
}
another_update() {
  [ -n "$run_id" ] || return 1
  case "$(cat "$cur/run/update.started" 2>/dev/null || true)" in ''|*"\"run\":\"$run_id\""*) return 1 ;; esac
}
sleep 2
now_base="$(app_now)"
if [ -n "$run_id" ] && { another_update || [ "$now_base" != "$run_base" ]; }; then
  echo "stand-down-ok"
  printf 'superseded\n' > "$cur/run/update.step"
  exit 0
fi
echo "abi2-detached-ok"
printf 'force=%s\nrun=%s\nbase=%s\nnow=%s\n' \
  "${STILLFAIL_FORCE_RESTART:-}" \
  "${STILLFAIL_UPDATE_RUN:-}" \
  "${STILLFAIL_UPDATE_BASE:-}" \
  "$now_base" > "$STILLFAIL_DATA/e2e-2e.txt"
EOF
      chmod +x "$T23E/case1/fallback.sh"
      cat > "$T23E/case1/data/run/update.fallback.json" <<EOF
{"script":"$T23E/case1/fallback.sh","given":[["STILLFAIL_UPDATE_BASE","stale"]],"version":"0.1.101","at":1025,"run":"1025"}
EOF
      start_fake_launcher "$T23E/case1/launcher.c" "$T23E/case1/data" "$T23E/case1/data/run" 2400 "die"
      t23e_t0="$(date +%s)"
      set +e
      "$T23E/case1/data/run/stillfail-apply" station-apply \
        --data "$T23E/case1/data" --app "$T23E/case1/data/app" \
        --archive "$T23E/case1/release.tar" --sha256 "$SHA2E1" \
        --channel stable --run 1025 --handoff-wait-ms 250 --poll-ms 25 \
        --log "$T23E/case1/data/run/update.log" --write-exit
      rc2e1=$?
      set -e
      t23e_dt=$(( $(date +%s) - t23e_t0 ))
      sa_cleanup
      [ "$rc2e1" = "0" ] || { echo "FAIL 4n-2e(1): expected rc=0, got $rc2e1" >&2; cat "$T23E/case1/data/run/update.log" >&2 || true; exit 1; }
      [ "$t23e_dt" -lt 2 ] || { echo "FAIL 4n-2e(1): abi=2->4 waited for fallback (${t23e_dt}s)" >&2; exit 1; }
      [ ! -e "$T23E/case1/data/run/update.exit" ] || { echo "FAIL 4n-2e(1): update.exit written prematurely" >&2; exit 1; }
      grep -q 'relaying to staged updater' "$T23E/case1/data/run/update.log"
      wait_file_eq "$T23E/case1/data/run/update.exit" "0" 120 0.05
      wait_file_eq "$T23E/case1/data/run/update.exit.1025" "0" 40 0.05
      grep -q '^abi2-detached-ok$' "$T23E/case1/data/run/update.log"
      grep -q '^force=1$' "$T23E/case1/data/e2e-2e.txt"
      grep -q '^run=1025$' "$T23E/case1/data/e2e-2e.txt"
      base2e="$(sed -n 's/^base=//p' "$T23E/case1/data/e2e-2e.txt")"
      now2e="$(sed -n 's/^now=//p' "$T23E/case1/data/e2e-2e.txt")"
      [ -n "$base2e" ] && [ "$base2e" = "$now2e" ] || { echo "FAIL 4n-2e(1): base=$base2e now=$now2e" >&2; exit 1; }
      [ ! -e "$T23E/case1/data/run/update.fallback.json" ]
      sa_assert_clean "$T23E/case1/data"

      # 4n-2e (1b): when B completes (deletes update.started and updates app/VERSION) before A's detached
      # fallback runs, A's post-swap STILLFAIL_UPDATE_BASE triggers stand_down instead of overwriting B.
      mkdir -p "$T23E/case1b/data/app/station" "$T23E/case1b/data/run"
      make_fake_rescue "$T23E/case1b/data"
      printf '0.1.100\n' > "$T23E/case1b/data/app/VERSION"
      cp "$OLD2_BIN" "$T23E/case1b/data/app/station/stillfail-updater"
      cp "$OLD2_BIN" "$T23E/case1b/data/run/stillfail-apply"
      printf '{"run":"10255","at":10255}\n' > "$T23E/case1b/data/run/update.started"
      cat > "$T23E/case1b/data/run/update.fallback.json" <<EOF
{"script":"$T23E/case1/fallback.sh","given":[["STILLFAIL_UPDATE_BASE","stale"]],"version":"0.1.101","at":10255,"run":"10255"}
EOF
      start_fake_launcher "$T23E/case1b/launcher.c" "$T23E/case1b/data" "$T23E/case1b/data/run" 2405 "die"
      set +e
      "$T23E/case1b/data/run/stillfail-apply" station-apply \
        --data "$T23E/case1b/data" --app "$T23E/case1b/data/app" \
        --archive "$T23E/case1/release.tar" --sha256 "$SHA2E1" \
        --channel stable --run 10255 --handoff-wait-ms 250 --poll-ms 25 \
        --log "$T23E/case1b/data/run/update.log" --write-exit
      rc2e1b=$?
      set -e
      # Simulate B finishing immediately after A unlocked and clearing update.started + changing app/VERSION.
      rm -f "$T23E/case1b/data/run/update.started"
      printf '0.9.999\n' > "$T23E/case1b/data/app/VERSION"
      sa_cleanup
      [ "$rc2e1b" = "0" ] || { echo "FAIL 4n-2e(1b): expected rc=0, got $rc2e1b" >&2; exit 1; }
      wait_file_eq "$T23E/case1b/data/run/update.exit.10255" "0" 120 0.05
      grep -q '^stand-down-ok$' "$T23E/case1b/data/run/update.log" || { echo "FAIL 4n-2e(1b): expected stand-down-ok" >&2; cat "$T23E/case1b/data/run/update.log" >&2; exit 1; }
      [ "$(cat "$T23E/case1b/data/run/update.step")" = "superseded" ]
      [ "$(cat "$T23E/case1b/data/app/VERSION")" = "0.9.999" ]
      sa_assert_clean "$T23E/case1b/data"

      # 4n-2e (2): update.started and fallback record both missing with --write-exit --run -> abi=2->4 refuses BEFORE swap with exit 75.
      # Use handoff-wait-ms=3000 so synthetic pass-1 timeout (3500ms; real abi=2 is +180000ms) exceeds the 2000ms Step 8.5 wait.
      mkdir -p "$T23E/case2/data/app/station" "$T23E/case2/data/run"
      make_fake_rescue "$T23E/case2/data"
      printf '0.1.100\n' > "$T23E/case2/data/app/VERSION"
      cp "$OLD2_BIN" "$T23E/case2/data/app/station/stillfail-updater"
      cp "$OLD2_BIN" "$T23E/case2/data/run/stillfail-apply"
      start_fake_launcher "$T23E/case2/launcher.c" "$T23E/case2/data" "$T23E/case2/data/run" 2410 "ok" "$T23E/case2/sig"
      set +e
      "$T23E/case2/data/run/stillfail-apply" station-apply \
        --data "$T23E/case2/data" --app "$T23E/case2/data/app" \
        --archive "$T23E/case1/release.tar" --sha256 "$SHA2E1" \
        --channel stable --run 1026 --handoff-wait-ms 3000 --poll-ms 25 \
        --log "$T23E/case2/data/run/update.log" --write-exit
      rc2e2=$?
      set -e
      sa_cleanup
      [ "$rc2e2" = "75" ] || { echo "FAIL 4n-2e(2): expected rc=75, got $rc2e2" >&2; cat "$T23E/case2/data/run/update.log" >&2 || true; exit 1; }
      [ "$(cat "$T23E/case2/data/run/update.exit")" = "75" ]
      [ "$(cat "$T23E/case2/data/run/update.exit.1026")" = "75" ]
      [ "$(cat "$T23E/case2/data/app/VERSION")" = "0.1.100" ] || { echo "FAIL 4n-2e(2): app was swapped without fallback record" >&2; exit 1; }
      [ ! -e "$T23E/case2/sig" ] || { echo "FAIL 4n-2e(2): SIGUSR2 sent without fallback record" >&2; exit 1; }
      grep -q 'relaying to staged updater' "$T23E/case2/data/run/update.log"
      grep -q 'pending fallback record or update.started missing before swap' "$T23E/case2/data/run/update.log"
      sa_assert_clean "$T23E/case2/data"

      # 4n-2e (3): update.started overwritten by B while Step 8.5 polls -> yield before swap (rc=0, app untouched,
      # no SIGUSR2, main update.exit preserved, update.exit.1027=0).
      mkdir -p "$T23E/case3/data/app/station" "$T23E/case3/data/run" "$T23E/case3/bin"
      REAL_CKSUM3="$(command -v cksum)"
      cat > "$T23E/case3/bin/cksum" <<EOF
#!/bin/sh
printf 'ran\n' > "$T23E/case3/cksum-ran"
exec "$REAL_CKSUM3" "\$@"
EOF
      chmod +x "$T23E/case3/bin/cksum"
      make_fake_rescue "$T23E/case3/data"
      printf '0.1.100\n' > "$T23E/case3/data/app/VERSION"
      cp "$OLD2_BIN" "$T23E/case3/data/app/station/stillfail-updater"
      cp "$OLD2_BIN" "$T23E/case3/data/run/stillfail-apply"
      printf '{"run":"1027","at":1027}\n' > "$T23E/case3/data/run/update.started"
      printf '77\n' > "$T23E/case3/data/run/update.exit"
      start_fake_launcher "$T23E/case3/launcher.c" "$T23E/case3/data" "$T23E/case3/data/run" 2420 "ok" "$T23E/case3/sig"
      (
        i=0
        while [ ! -f "$T23E/case3/cksum-ran" ] && [ "$i" -lt 1000 ]; do
          sleep 0.02
          i=$((i + 1))
        done
        if [ -f "$T23E/case3/cksum-ran" ]; then
          sleep 0.05
          printf '{"run":"9999","at":9999}\n' > "$T23E/case3/data/run/update.started"
        fi
      ) &
      SUP_PID=$!
      set +e
      PATH="$T23E/case3/bin:$PATH" "$T23E/case3/data/run/stillfail-apply" station-apply \
        --data "$T23E/case3/data" --app "$T23E/case3/data/app" \
        --archive "$T23E/case1/release.tar" --sha256 "$SHA2E1" \
        --channel stable --run 1027 --handoff-wait-ms 3000 --poll-ms 25 \
        --log "$T23E/case3/data/run/update.log" --write-exit
      rc2e3=$?
      set -e
      kill_and_wait_pid "$SUP_PID"
      SUP_PID=""
      sa_cleanup
      [ "$rc2e3" = "0" ] || { echo "FAIL 4n-2e(3): expected rc=0, got $rc2e3" >&2; cat "$T23E/case3/data/run/update.log" >&2 || true; exit 1; }
      [ -f "$T23E/case3/cksum-ran" ] || { echo "FAIL 4n-2e(3): wrapped cksum did not run" >&2; exit 1; }
      [ "$(cat "$T23E/case3/data/app/VERSION")" = "0.1.100" ] || { echo "FAIL 4n-2e(3): app was swapped after supersede" >&2; exit 1; }
      [ ! -e "$T23E/case3/sig" ] || { echo "FAIL 4n-2e(3): SIGUSR2 sent after supersede" >&2; exit 1; }
      [ "$(cat "$T23E/case3/data/run/update.exit")" = "77" ] || { echo "FAIL 4n-2e(3): main update.exit was overwritten" >&2; exit 1; }
      [ "$(cat "$T23E/case3/data/run/update.exit.1027")" = "0" ] || { echo "FAIL 4n-2e(3): update.exit.1027 != 0" >&2; exit 1; }
      grep -q 'relaying to staged updater' "$T23E/case3/data/run/update.log"
      grep -q 'superseded while waiting for pending fallback' "$T23E/case3/data/run/update.log" || grep -q 'superseded before swap' "$T23E/case3/data/run/update.log"
      sa_assert_clean "$T23E/case3/data"

      # 4n-2e (4): staged STILLFAIL_UPDATE_BASE failure under restricted PATH (mkdir only) aborts BEFORE swap with exit 75.
      mkdir -p "$T23E/case4/data/app/station" "$T23E/case4/data/run/.stage-r5/stillfail/station" "$T23E/case4/bin"
      ln -s "$(command -v mkdir)" "$T23E/case4/bin/mkdir"
      make_fake_rescue "$T23E/case4/data"
      printf '0.1.100\n' > "$T23E/case4/data/app/VERSION"
      printf '0.1.101\n' > "$T23E/case4/data/run/.stage-r5/stillfail/VERSION"
      printf '#!/bin/sh\nexit 0\n' > "$T23E/case4/data/run/.stage-r5/stillfail/station/stillfail-station-pion"
      chmod +x "$T23E/case4/data/run/.stage-r5/stillfail/station/stillfail-station-pion"
      printf '#!/bin/sh\nexit 0\n' > "$T23E/case4/fallback.sh"
      chmod +x "$T23E/case4/fallback.sh"
      printf '{"run":"1028","at":1028}\n' > "$T23E/case4/data/run/update.started"
      cat > "$T23E/case4/data/run/update.fallback.1028.json" <<EOF
{"script":"$T23E/case4/fallback.sh","given":[],"version":"0.1.101","at":1028,"run":"1028"}
EOF
      start_fake_launcher "$T23E/case4/launcher.c" "$T23E/case4/data" "$T23E/case4/data/run" 2430 "ok" "$T23E/case4/sig"
      set +e
      env PATH="$T23E/case4/bin" "$BIN" station-apply \
        --data "$T23E/case4/data" --app "$T23E/case4/data/app" \
        --archive "$T23E/case1/release.tar" --sha256 "$SHA2E1" --staged "$T23E/case4/data/run/.stage-r5/stillfail" \
        --channel stable --run 1028 --handoff-wait-ms 500 --poll-ms 25 \
        --log "$T23E/case4/data/run/update.log" --write-exit
      rc2e4=$?
      set -e
      sa_cleanup
      [ "$rc2e4" = "75" ] || { echo "FAIL 4n-2e(4): expected rc=75, got $rc2e4" >&2; cat "$T23E/case4/data/run/update.log" >&2 || true; exit 1; }
      [ "$(cat "$T23E/case4/data/run/update.exit")" = "75" ]
      [ "$(cat "$T23E/case4/data/run/update.exit.1028")" = "75" ]
      [ "$(cat "$T23E/case4/data/app/VERSION")" = "0.1.100" ] || { echo "FAIL 4n-2e(4): app was swapped after staged base failure" >&2; exit 1; }
      [ ! -e "$T23E/case4/sig" ] || { echo "FAIL 4n-2e(4): SIGUSR2 sent after staged base failure" >&2; exit 1; }
      grep -q 'failed computing staged STILLFAIL_UPDATE_BASE before swap' "$T23E/case4/data/run/update.log"
      sa_assert_clean "$T23E/case4/data"

      # 4n-2e (5): supersede written while compute_post_swap_base(staged) is running is caught by the
      # subsequent ready/supersede check before swap (rc=0, app untouched, no SIGUSR2, main update.exit preserved).
      mkdir -p "$T23E/case5/data/app/station" "$T23E/case5/data/run/.stage-r6/stillfail/station" "$T23E/case5/bin"
      REAL_CKSUM="$(command -v cksum)"
      cat > "$T23E/case5/bin/cksum" <<EOF
#!/bin/sh
printf 'ran\n' > "$T23E/case5/cksum-ran"
printf '{"run":"9999","at":9999}\n' > "$T23E/case5/data/run/update.started"
sleep 0.3
exec "$REAL_CKSUM" "\$@"
EOF
      chmod +x "$T23E/case5/bin/cksum"
      make_fake_rescue "$T23E/case5/data"
      printf '0.1.100\n' > "$T23E/case5/data/app/VERSION"
      printf '0.1.101\n' > "$T23E/case5/data/run/.stage-r6/stillfail/VERSION"
      printf '#!/bin/sh\nexit 0\n' > "$T23E/case5/data/run/.stage-r6/stillfail/station/stillfail-station-pion"
      chmod +x "$T23E/case5/data/run/.stage-r6/stillfail/station/stillfail-station-pion"
      printf '#!/bin/sh\nexit 0\n' > "$T23E/case5/fallback.sh"
      chmod +x "$T23E/case5/fallback.sh"
      printf '{"run":"1029","at":1029}\n' > "$T23E/case5/data/run/update.started"
      printf '77\n' > "$T23E/case5/data/run/update.exit"
      cat > "$T23E/case5/data/run/update.fallback.1029.json" <<EOF
{"script":"$T23E/case5/fallback.sh","given":[],"version":"0.1.101","at":1029,"run":"1029"}
EOF
      start_fake_launcher "$T23E/case5/launcher.c" "$T23E/case5/data" "$T23E/case5/data/run" 2440 "ok" "$T23E/case5/sig"
      set +e
      PATH="$T23E/case5/bin:$PATH" "$BIN" station-apply \
        --data "$T23E/case5/data" --app "$T23E/case5/data/app" \
        --archive "$T23E/case1/release.tar" --sha256 "$SHA2E1" --staged "$T23E/case5/data/run/.stage-r6/stillfail" \
        --channel stable --run 1029 --handoff-wait-ms 500 --poll-ms 25 \
        --log "$T23E/case5/data/run/update.log" --write-exit
      rc2e5=$?
      set -e
      sa_cleanup
      [ "$rc2e5" = "0" ] || { echo "FAIL 4n-2e(5): expected rc=0, got $rc2e5" >&2; cat "$T23E/case5/data/run/update.log" >&2 || true; exit 1; }
      [ -f "$T23E/case5/cksum-ran" ] || { echo "FAIL 4n-2e(5): wrapped cksum did not run" >&2; exit 1; }
      [ "$(cat "$T23E/case5/data/app/VERSION")" = "0.1.100" ] || { echo "FAIL 4n-2e(5): app was swapped after supersede during staged base" >&2; exit 1; }
      [ ! -e "$T23E/case5/sig" ] || { echo "FAIL 4n-2e(5): SIGUSR2 sent after supersede during staged base" >&2; exit 1; }
      [ "$(cat "$T23E/case5/data/run/update.exit")" = "77" ] || { echo "FAIL 4n-2e(5): main update.exit was overwritten" >&2; exit 1; }
      [ "$(cat "$T23E/case5/data/run/update.exit.1029")" = "0" ] || { echo "FAIL 4n-2e(5): update.exit.1029 != 0" >&2; exit 1; }
      grep -q 'superseded while waiting for pending fallback' "$T23E/case5/data/run/update.log" || grep -q 'superseded before swap' "$T23E/case5/data/run/update.log"
      sa_assert_clean "$T23E/case5/data"
      echo "E2E 4n-2e PASS: abi=2->abi=4 detached self-heal, post-swap stand_down, missing fallback exit 75, Step 8.5 supersede yield, staged base failure exit 75, and supersede during staged base verified"
}

lane_sa_main() {
  set -euo pipefail
  echo "=== [4u] E2E: station-apply (4n-1..4n-5) ==="
      SA_PID=""
      H1_WATCHER_PID=""
      H1_REAPER_PID=""
      H2_REAPER_PID=""
      kill_and_wait_pid() {
        local _p="$1"
        if [ -n "$_p" ] && [ "$_p" -gt 1 ] 2>/dev/null; then
          kill "$_p" 2>/dev/null || true
          wait "$_p" 2>/dev/null || true
        fi
      }
      sa_cleanup() {
        kill_and_wait_pid "${SA_PID:-}"
        kill_and_wait_pid "${H1_WATCHER_PID:-}"
        kill_and_wait_pid "${H1_REAPER_PID:-}"
        kill_and_wait_pid "${H2_REAPER_PID:-}"
        SA_PID=""
        H1_WATCHER_PID=""
        H1_REAPER_PID=""
        H2_REAPER_PID=""
      }
      trap sa_cleanup EXIT

      # 4n-1: Happy hot handoff + NODE_VERSION symlink + handed archive cleanup + prune_node + sweep .stage-* + update.exit=0
      T22="$sa_work/e2e-sa-ok"
      mkdir -p "$T22/data/app" "$T22/data/run/.stage-stale123" "$T22/data/node/v22.14.0/bin" \
        "$T22/data/node/v20.11.0" "$T22/data/node/node-v24.22.1" "$T22/data/node/global" \
        "$T22/stillfail-handed.e2e"
      make_fake_rescue "$T22/data"
      printf '0.1.100\n' > "$T22/data/app/VERSION"
      printf 'canary\n' > "$T22/data/app/CHANNEL"
      printf '#!/bin/sh\nexit 0\n' > "$T22/data/node/v22.14.0/bin/node"
      chmod +x "$T22/data/node/v22.14.0/bin/node"
      make_station_tar "$T22/src" "$T22/stillfail-handed.e2e/stillfail.tar" "0.1.101" "22.14.0"
      SHA1="$(sa_sha256 "$T22/stillfail-handed.e2e/stillfail.tar")"
      make_host_update_meta "$T22/data" 1001
      start_fake_launcher "$T22/launcher.c" "$T22/data" "$T22/data/run" 1000 "ok" "$T22/sig1"
      "$BIN" station-apply \
        --data "$T22/data" --app "$T22/data/app" \
        --archive "$T22/stillfail-handed.e2e/stillfail.tar" --sha256 "$SHA1" \
        --channel stable --run 1001 --handoff-wait-ms 5000 --poll-ms 25 \
        --log "$T22/data/run/update.log" --write-exit
      sa_cleanup
      [ "$(cat "$T22/data/run/update.exit")" = "0" ]
      [ "$(cat "$T22/data/run/update.exit.1001")" = "0" ]
      [ "$(cat "$T22/data/app/VERSION")" = "0.1.101" ]
      [ "$(cat "$T22/data/app/CHANNEL")" = "stable" ]
      [ -L "$T22/data/app/node" ]
      [ "$(readlink "$T22/data/app/node")" = "$T22/data/node/v22.14.0" ]
      [ ! -e "$T22/data/app.old" ]
      [ ! -e "$T22/stillfail-handed.e2e" ]
      [ ! -e "$T22/data/run/.stage-stale123" ]
      [ ! -e "$T22/data/node/v20.11.0" ]
      [ -d "$T22/data/node/v22.14.0" ]
      [ -d "$T22/data/node/node-v24.22.1" ]
      [ -d "$T22/data/node/global" ]
      grep -q 'station-apply: timing verify_ms=[0-9][0-9]* extract_ms=[0-9][0-9]* swap_ms=[0-9][0-9]* handoff_ms=[0-9][0-9]*' "$T22/data/run/update.log"
      sa_assert_clean "$T22/data"
      echo "E2E 4n-1 PASS: station-apply happy hot handoff verified"

      # 4n-2: Handoff failure on same live launcher -> automatic atomic rollback + log detail + clean app.failed
      T23="$sa_work/e2e-sa-rb"
      mkdir -p "$T23/data/app" "$T23/data/run"
      make_fake_rescue "$T23/data"
      printf '0.1.100\n' > "$T23/data/app/VERSION"
      make_station_tar "$T23/src" "$T23/release.tar" "0.1.101"
      SHA2="$(sa_sha256 "$T23/release.tar")"
      make_host_update_meta "$T23/data" 1002
      start_fake_launcher "$T23/launcher.c" "$T23/data" "$T23/data/run" 2000 "fail"
      set +e
      "$BIN" station-apply \
        --data "$T23/data" --app "$T23/data/app" \
        --archive "$T23/release.tar" --sha256 "$SHA2" \
        --channel stable --run 1002 --handoff-wait-ms 5000 --poll-ms 25 \
        --log "$T23/data/run/update.log" --write-exit
      rc2=$?
      set -e
      sa_cleanup
      [ "$rc2" = "1" ] || { echo "FAIL 4n-2: expected rc=1, got $rc2" >&2; exit 1; }
      [ "$(cat "$T23/data/run/update.exit")" = "1" ]
      [ "$(cat "$T23/data/app/VERSION")" = "0.1.100" ]
      [ ! -e "$T23/data/app.failed" ]
      [ ! -e "$T23/data/app.old" ]
      grep -q 'port busy' "$T23/data/run/update.log"
      grep -q 'rolled back' "$T23/data/run/update.log"
      sa_assert_clean "$T23/data"
      echo "E2E 4n-2 PASS: station-apply handoff failure auto-rollback verified"

      # 4n-2b: Handoff timeout (noAnswer) -> do NOT rollback new app, exit 76
      T23B="$sa_work/e2e-sa-noans"
      mkdir -p "$T23B/data/app" "$T23B/data/run"
      make_fake_rescue "$T23B/data"
      printf '0.1.100\n' > "$T23B/data/app/VERSION"
      make_station_tar "$T23B/src" "$T23B/release.tar" "0.1.101"
      SHA2B="$(sa_sha256 "$T23B/release.tar")"
      make_host_update_meta "$T23B/data" 1022
      start_fake_launcher "$T23B/launcher.c" "$T23B/data" "$T23B/data/run" 2100 "ignore"
      set +e
      "$BIN" station-apply \
        --data "$T23B/data" --app "$T23B/data/app" \
        --archive "$T23B/release.tar" --sha256 "$SHA2B" \
        --channel stable --run 1022 --handoff-wait-ms 250 --poll-ms 25 \
        --log "$T23B/data/run/update.log" --write-exit
      rc2b=$?
      set -e
      sa_cleanup
      [ "$rc2b" = "76" ] || { echo "FAIL 4n-2b: expected rc=76, got $rc2b" >&2; exit 1; }
      [ "$(cat "$T23B/data/run/update.exit")" = "76" ]
      [ "$(cat "$T23B/data/app/VERSION")" = "0.1.101" ]
      grep -q 'skipping rollback (exit 76)' "$T23B/data/run/update.log"
      sa_assert_clean "$T23B/data"
      echo "E2E 4n-2b PASS: station-apply noAnswer skips rollback (exit 76) and preserves new app"

      # 4n-2c: Dead station after handover with per-run update.fallback.1023.json -> detached self-heal & sole update.exit writer
      T23C="$sa_work/e2e-sa-dead-heal"
      mkdir -p "$T23C/data/app" "$T23C/data/run" "$T23C/stillfail-handed.heal"
      make_fake_rescue "$T23C/data"
      printf '0.1.100\n' > "$T23C/data/app/VERSION"
      make_station_tar "$T23C/src" "$T23C/stillfail-handed.heal/release.tar" "0.1.101"
      SHA2C="$(sa_sha256 "$T23C/stillfail-handed.heal/release.tar")"
      printf '{"run":"1023","at":1023}\n' > "$T23C/data/run/update.started"
      cat > "$T23C/fallback.sh" <<'EOF'
#!/bin/sh
set -eu
if [ -e "$STILLFAIL_DATA/run/update.fallback.1023.json" ]; then
  echo "per-run fallback json still present" >&2
  exit 2
fi
if [ -e "$STILLFAIL_DATA/run/install.lock" ]; then
  echo "install.lock still held" >&2
  exit 3
fi
mkdir "$STILLFAIL_DATA/run/install.lock"
rmdir "$STILLFAIL_DATA/run/install.lock"
if [ ! -d "$STILLFAIL_DATA/app.old" ]; then
  echo "app.old missing" >&2
  exit 4
fi
if [ ! -f "$STILLFAIL_ARCHIVE" ]; then
  echo "archive missing" >&2
  exit 5
fi
sleep 1.2
printf '{"pid":%s,"startedAt":2299,"handoff":1,"renew":1}\n' "$$" > "$STILLFAIL_DATA/run/station.json"
echo "fallback-ran-ok"
printf 'force=%s\nrun=%s\nbase=%s\narchive=%s\ncustom=%s\nhanded=%s\nuhanded=%s\n' \
  "${STILLFAIL_FORCE_RESTART:-}" \
  "${STILLFAIL_UPDATE_RUN:-}" \
  "${STILLFAIL_UPDATE_BASE:-}" \
  "${STILLFAIL_ARCHIVE:-}" \
  "${STILLFAIL_TEST_GIVEN:-}" \
  "${STILLFAIL_INSTALLER_HANDED:-}" \
  "${STILLFAIL_UPDATER_HANDED:-}" > "$STILLFAIL_DATA/heal-evidence.txt"
EOF
      chmod +x "$T23C/fallback.sh"
      cat > "$T23C/data/run/update.fallback.1023.json" <<EOF
{"script":"$T23C/fallback.sh","given":[["STILLFAIL_ARCHIVE","$T23C/stillfail-handed.heal/release.tar"],["STILLFAIL_TEST_GIVEN","from-fallback"],["STILLFAIL_INSTALLER_HANDED","1"],["STILLFAIL_UPDATER_HANDED","1"],["STILLFAIL_UPDATE_BASE","stale-base"],["STILLFAIL_FORCE_RESTART","0"]],"version":"0.1.101","at":1023,"run":"1023"}
EOF
      start_fake_launcher "$T23C/launcher.c" "$T23C/data" "$T23C/data/run" 2200 "die"
      t23c_t0="$(date +%s)"
      set +e
      STILLFAIL_UPDATE_BASE="outer-stale" "$BIN" station-apply \
        --data "$T23C/data" --app "$T23C/data/app" \
        --archive "$T23C/stillfail-handed.heal/release.tar" --sha256 "$SHA2C" \
        --channel stable --run 1023 --handoff-wait-ms 250 --poll-ms 25 \
        --log "$T23C/data/run/update.log" --write-exit
      rc2c=$?
      set -e
      t23c_dt=$(( $(date +%s) - t23c_t0 ))
      sa_cleanup
      [ "$rc2c" = "0" ] || { echo "FAIL 4n-2c: expected rc=0, got $rc2c" >&2; cat "$T23C/data/run/update.log" >&2 || true; exit 1; }
      [ "$t23c_dt" -lt 2 ] || { echo "FAIL 4n-2c: station-apply waited for fallback (${t23c_dt}s)" >&2; exit 1; }
      [ ! -e "$T23C/data/run/update.exit" ] || { echo "FAIL 4n-2c: station-apply must not write update.exit when detached" >&2; exit 1; }
      [ ! -e "$T23C/data/run/update.fallback.1023.json" ] || { echo "FAIL 4n-2c: update.fallback.1023.json not consumed" >&2; exit 1; }
      wait_file_eq "$T23C/data/run/update.exit" "0" 100 0.05
      wait_file_eq "$T23C/data/run/update.exit.1023" "0" 40 0.05
      claim_left="$(find "$T23C/data/run" -maxdepth 1 -name 'update.fallback*.claim-*' 2>/dev/null || true)"
      [ -z "$claim_left" ] || { echo "FAIL 4n-2c: claim file leaked: $claim_left" >&2; exit 1; }
      [ -d "$T23C/data/app.old" ] || { echo "FAIL 4n-2c: app.old removed prematurely" >&2; exit 1; }
      [ -f "$T23C/stillfail-handed.heal/release.tar" ] || { echo "FAIL 4n-2c: archive removed prematurely" >&2; exit 1; }
      [ "$(cat "$T23C/data/app/VERSION")" = "0.1.101" ]
      expected_base2c="$(printf '%s:%s' "$(ls -di "$T23C/data/app" 2>/dev/null | awk '{print $1}')" "$(cat "$T23C/data/app/VERSION" "$T23C/data/app/BUILD" "$T23C/data/app/OVERRIDE" 2>/dev/null | cksum)")"
      [ -n "$expected_base2c" ]
      grep -q '^force=1$' "$T23C/data/heal-evidence.txt"
      grep -q '^run=1023$' "$T23C/data/heal-evidence.txt"
      grep -qF "base=$expected_base2c" "$T23C/data/heal-evidence.txt" || { echo "FAIL 4n-2c: expected base=$expected_base2c" >&2; cat "$T23C/data/heal-evidence.txt" >&2; exit 1; }
      grep -q "^archive=$T23C/stillfail-handed.heal/release.tar$" "$T23C/data/heal-evidence.txt"
      grep -q '^custom=from-fallback$' "$T23C/data/heal-evidence.txt"
      grep -q '^handed=$' "$T23C/data/heal-evidence.txt"
      grep -q '^uhanded=$' "$T23C/data/heal-evidence.txt"
      grep -q '"startedAt":2299' "$T23C/data/run/station.json"
      grep -q 'spawned detached fallback installer pid=' "$T23C/data/run/update.log"
      grep -q '^fallback-ran-ok$' "$T23C/data/run/update.log"
      sa_assert_clean "$T23C/data"

      # 4n-2c (opts): honors omitted --write-exit and custom --log path.
      T23C2="$sa_work/e2e-sa-dead-opts"
      mkdir -p "$T23C2/data/app" "$T23C2/data/run"
      make_fake_rescue "$T23C2/data"
      printf '0.1.100\n' > "$T23C2/data/app/VERSION"
      make_station_tar "$T23C2/src" "$T23C2/release.tar" "0.1.101"
      SHA2C2="$(sa_sha256 "$T23C2/release.tar")"
      printf '{"run":"10231","at":10231}\n' > "$T23C2/data/run/update.started"
      printf '#!/bin/sh\necho custom-log-ok\necho done > "%s/done"\n' "$T23C2" > "$T23C2/fallback.sh"
      chmod +x "$T23C2/fallback.sh"
      cat > "$T23C2/data/run/update.fallback.10231.json" <<EOF
{"script":"$T23C2/fallback.sh","given":[],"version":"0.1.101","at":10231,"run":"10231"}
EOF
      start_fake_launcher "$T23C2/launcher.c" "$T23C2/data" "$T23C2/data/run" 2210 "die"
      set +e
      "$BIN" station-apply \
        --data "$T23C2/data" --app "$T23C2/data/app" \
        --archive "$T23C2/release.tar" --sha256 "$SHA2C2" \
        --channel stable --run 10231 --handoff-wait-ms 250 --poll-ms 25 \
        --log "$T23C2/custom.log"
      rc2c2=$?
      set -e
      sa_cleanup
      [ "$rc2c2" = "0" ] || { echo "FAIL 4n-2c(opts): expected rc=0, got $rc2c2" >&2; exit 1; }
      wait_file_eq "$T23C2/done" "done" 60 0.05
      grep -q '^custom-log-ok$' "$T23C2/custom.log"
      [ ! -e "$T23C2/data/run/update.exit" ] || { echo "FAIL 4n-2c(opts): must not write update.exit without --write-exit" >&2; exit 1; }
      [ ! -e "$T23C2/data/run/update.exit.10231" ] || { echo "FAIL 4n-2c(opts): must not write update.exit.10231 without --write-exit" >&2; exit 1; }
      sa_assert_clean "$T23C2/data"

      # 4n-2c (badlog): unwritable --log must not prevent fallback execution or update.exit=0.
      T23C3="$sa_work/e2e-sa-dead-badlog"
      mkdir -p "$T23C3/data/app" "$T23C3/data/run"
      make_fake_rescue "$T23C3/data"
      printf '0.1.100\n' > "$T23C3/data/app/VERSION"
      make_station_tar "$T23C3/src" "$T23C3/release.tar" "0.1.101"
      SHA2C3="$(sa_sha256 "$T23C3/release.tar")"
      printf '{"run":"10232","at":10232}\n' > "$T23C3/data/run/update.started"
      printf '#!/bin/sh\necho badlog-ok > "%s/done"\n' "$T23C3" > "$T23C3/fallback.sh"
      chmod +x "$T23C3/fallback.sh"
      cat > "$T23C3/data/run/update.fallback.10232.json" <<EOF
{"script":"$T23C3/fallback.sh","given":[],"version":"0.1.101","at":10232,"run":"10232"}
EOF
      start_fake_launcher "$T23C3/launcher.c" "$T23C3/data" "$T23C3/data/run" 2220 "die"
      set +e
      "$BIN" station-apply \
        --data "$T23C3/data" --app "$T23C3/data/app" \
        --archive "$T23C3/release.tar" --sha256 "$SHA2C3" \
        --channel stable --run 10232 --handoff-wait-ms 250 --poll-ms 25 \
        --log "$T23C3/no-such-dir/unwritable.log" --write-exit
      rc2c3=$?
      set -e
      sa_cleanup
      [ "$rc2c3" = "0" ] || { echo "FAIL 4n-2c(badlog): expected rc=0, got $rc2c3" >&2; exit 1; }
      wait_file_eq "$T23C3/data/run/update.exit" "0" 60 0.05
      wait_file_eq "$T23C3/done" "badlog-ok" 40 0.05
      sa_assert_clean "$T23C3/data"
      echo "E2E 4n-2c PASS: dead-station exit 76 sets post-swap base, honors --write-exit/--log, survives unwritable log, preserves app.old/archive"

      # 4n-2d: Shared mismatch blocked before swap (B preserved), startedAt=0 fake-alive heals,
      # late healthy station skips fallback, and live non-station PID still heals.
      T23D="$sa_work/e2e-sa-dead-mismatch"
      mkdir -p "$T23D/data/app" "$T23D/data/run"
      make_fake_rescue "$T23D/data"
      printf '0.1.100\n' > "$T23D/data/app/VERSION"
      make_station_tar "$T23D/src" "$T23D/release.tar" "0.1.101"
      SHA2D="$(sa_sha256 "$T23D/release.tar")"
      printf '{"run":"1024","at":1024}\n' > "$T23D/data/run/update.started"
      printf '#!/bin/sh\necho bad > "%s/ran"\n' "$T23D" > "$T23D/fallback.sh"
      chmod +x "$T23D/fallback.sh"
      cat > "$T23D/data/run/update.fallback.json" <<EOF
{"script":"$T23D/fallback.sh","given":[],"version":"0.1.101","at":9999,"run":"9999"}
EOF
      start_fake_launcher "$T23D/launcher.c" "$T23D/data" "$T23D/data/run" 2300 "die"
      set +e
      "$BIN" station-apply \
        --data "$T23D/data" --app "$T23D/data/app" \
        --archive "$T23D/release.tar" --sha256 "$SHA2D" \
        --channel stable --run 1024 --handoff-wait-ms 250 --poll-ms 25 \
        --log "$T23D/data/run/update.log" --write-exit
      rc2d=$?
      set -e
      sa_cleanup
      [ "$rc2d" = "75" ] || { echo "FAIL 4n-2d: expected rc=75, got $rc2d" >&2; cat "$T23D/data/run/update.log" >&2 || true; exit 1; }
      [ "$(cat "$T23D/data/run/update.exit")" = "75" ]
      [ "$(cat "$T23D/data/app/VERSION")" = "0.1.100" ] || { echo "FAIL 4n-2d: app was swapped with mismatched shared fallback" >&2; exit 1; }
      [ -e "$T23D/data/run/update.fallback.json" ] || { echo "FAIL 4n-2d: mismatched shared fallback B must stay" >&2; exit 1; }
      grep -q '"run":"9999"' "$T23D/data/run/update.fallback.json"
      [ ! -e "$T23D/ran" ] || { echo "FAIL 4n-2d: mismatched fallback ran" >&2; exit 1; }
      sa_assert_clean "$T23D/data"

      # 4n-2d (2): startedAt=0 fake-alive launcher receipt still triggers dead-station self-heal.
      T23D2="$sa_work/e2e-sa-dead-zero"
      mkdir -p "$T23D2/data/app" "$T23D2/data/run"
      make_fake_rescue "$T23D2/data"
      printf '0.1.100\n' > "$T23D2/data/app/VERSION"
      make_station_tar "$T23D2/src" "$T23D2/release.tar" "0.1.101"
      SHA2D2="$(sa_sha256 "$T23D2/release.tar")"
      printf '{"run":"10242","at":10242}\n' > "$T23D2/data/run/update.started"
      printf '#!/bin/sh\necho healed-zero > "%s/healed"\n' "$T23D2" > "$T23D2/fallback.sh"
      chmod +x "$T23D2/fallback.sh"
      cat > "$T23D2/data/run/update.fallback.10242.json" <<EOF
{"script":"$T23D2/fallback.sh","given":[],"version":"0.1.101","at":10242,"run":"10242"}
EOF
      start_fake_launcher "$T23D2/launcher.c" "$T23D2/data" "$T23D2/data/run" 2310 "die_zero" "$T23D2/zero-pid"
      set +e
      "$BIN" station-apply \
        --data "$T23D2/data" --app "$T23D2/data/app" \
        --archive "$T23D2/release.tar" --sha256 "$SHA2D2" \
        --channel stable --run 10242 --handoff-wait-ms 300 --poll-ms 25 \
        --log "$T23D2/data/run/update.log" --write-exit
      rc2d2=$?
      set -e
      sa_cleanup
      [ "$rc2d2" = "0" ] || { echo "FAIL 4n-2d(zero): expected rc=0, got $rc2d2" >&2; cat "$T23D2/data/run/update.log" >&2 || true; exit 1; }
      wait_file_eq "$T23D2/data/run/update.exit" "0" 60 0.05
      wait_file_eq "$T23D2/healed" "healed-zero" 40 0.05
      sa_assert_clean "$T23D2/data"

      # 4n-2d (3): Late-arriving healthy station receipt succeeds without triggering fallback.
      T23D3="$sa_work/e2e-sa-late-ok"
      mkdir -p "$T23D3/data/app" "$T23D3/data/run"
      make_fake_rescue "$T23D3/data"
      printf '0.1.100\n' > "$T23D3/data/app/VERSION"
      make_station_tar "$T23D3/src" "$T23D3/release.tar" "0.1.101"
      SHA2D3="$(sa_sha256 "$T23D3/release.tar")"
      printf '{"run":"10243","at":10243}\n' > "$T23D3/data/run/update.started"
      printf '#!/bin/sh\necho bad > "%s/ran"\n' "$T23D3" > "$T23D3/fallback.sh"
      chmod +x "$T23D3/fallback.sh"
      cat > "$T23D3/data/run/update.fallback.10243.json" <<EOF
{"script":"$T23D3/fallback.sh","given":[],"version":"0.1.101","at":10243,"run":"10243"}
EOF
      start_fake_launcher "$T23D3/launcher.c" "$T23D3/data" "$T23D3/data/run" 2320 "die"
      # Copy outside app/ (still under data/ so is_station_exe_path matches) so swap doesn't move it away.
      cp -p "$T23D3/data/app/stillfail-station-fake" "$T23D3/data/stillfail-station-late"
      # Launch a healthy replacement station shortly after swap while handoff wait is still open.
      ( sleep 0.2; exec "$T23D3/data/stillfail-station-late" "$T23D3/data/run" 2321 "ignore" ) &
      LATE_PID=$!
      set +e
      "$BIN" station-apply \
        --data "$T23D3/data" --app "$T23D3/data/app" \
        --archive "$T23D3/release.tar" --sha256 "$SHA2D3" \
        --channel stable --run 10243 --handoff-wait-ms 1500 --poll-ms 25 \
        --log "$T23D3/data/run/update.log" --write-exit
      rc2d3=$?
      set -e
      kill "$LATE_PID" 2>/dev/null || true
      wait "$LATE_PID" 2>/dev/null || true
      sa_cleanup
      [ "$rc2d3" = "0" ] || { echo "FAIL 4n-2d(late): expected rc=0, got $rc2d3" >&2; cat "$T23D3/data/run/update.log" >&2 || true; exit 1; }
      [ "$(cat "$T23D3/data/run/update.exit")" = "0" ]
      [ ! -e "$T23D3/ran" ] || { echo "FAIL 4n-2d(late): healthy late station must not trigger fallback" >&2; exit 1; }
      sa_assert_clean "$T23D3/data"

      # 4n-2d (4): Reused live non-station PID with changed positive startedAt must not skip fallback.
      T23D4="$sa_work/e2e-sa-fake-pid"
      mkdir -p "$T23D4/data/app" "$T23D4/data/run"
      make_fake_rescue "$T23D4/data"
      printf '0.1.100\n' > "$T23D4/data/app/VERSION"
      make_station_tar "$T23D4/src" "$T23D4/release.tar" "0.1.101"
      SHA2D4="$(sa_sha256 "$T23D4/release.tar")"
      printf '{"run":"10244","at":10244}\n' > "$T23D4/data/run/update.started"
      printf '#!/bin/sh\necho healed-fake-pid > "%s/healed"\n' "$T23D4" > "$T23D4/fallback.sh"
      chmod +x "$T23D4/fallback.sh"
      cat > "$T23D4/data/run/update.fallback.10244.json" <<EOF
{"script":"$T23D4/fallback.sh","given":[],"version":"0.1.101","at":10244,"run":"10244"}
EOF
      printf '%s\n' "$$" > "$T23D4/fake-pid"
      start_fake_launcher "$T23D4/launcher.c" "$T23D4/data" "$T23D4/data/run" 2300 "die_fake_pid" "$T23D4/fake-pid"
      set +e
      "$BIN" station-apply \
        --data "$T23D4/data" --app "$T23D4/data/app" \
        --archive "$T23D4/release.tar" --sha256 "$SHA2D4" \
        --channel stable --run 10244 --handoff-wait-ms 300 --poll-ms 25 \
        --log "$T23D4/data/run/update.log" --write-exit
      rc2d4=$?
      set -e
      sa_cleanup
      [ "$rc2d4" = "0" ] || { echo "FAIL 4n-2d(fake-pid): expected rc=0, got $rc2d4" >&2; cat "$T23D4/data/run/update.log" >&2 || true; exit 1; }
      wait_file_eq "$T23D4/data/run/update.exit" "0" 60 0.05
      wait_file_eq "$T23D4/healed" "healed-fake-pid" 40 0.05
      grep -q '"startedAt":2399' "$T23D4/data/run/station.json"
      sa_assert_clean "$T23D4/data"
      echo "E2E 4n-2d PASS: shared mismatch blocked with B preserved, startedAt=0 heals, late healthy station skips fallback, and live non-station PID heals"


      # 4n-3: SHA-256 mismatch fail-closed (no extraction, app untouched, handed archive cleaned)
      T24="$sa_work/e2e-sa-sha"
      mkdir -p "$T24/data/app" "$T24/data/run" "$T24/stillfail-handed.sha"
      make_fake_rescue "$T24/data"
      printf '0.1.100\n' > "$T24/data/app/VERSION"
      make_station_tar "$T24/src" "$T24/stillfail-handed.sha/release.tar" "0.1.101"
      start_fake_launcher "$T24/launcher.c" "$T24/data" "$T24/data/run" 3000 "ok"
      set +e
      "$BIN" station-apply \
        --data "$T24/data" --app "$T24/data/app" \
        --archive "$T24/stillfail-handed.sha/release.tar" \
        --sha256 "0000000000000000000000000000000000000000000000000000000000000000" \
        --channel stable --run 1003 --log "$T24/data/run/update.log" --write-exit
      rc3=$?
      set -e
      sa_cleanup
      [ "$rc3" = "1" ] || { echo "FAIL 4n-3: expected rc=1, got $rc3" >&2; exit 1; }
      [ "$(cat "$T24/data/run/update.exit")" = "1" ]
      [ "$(cat "$T24/data/app/VERSION")" = "0.1.100" ]
      [ ! -e "$T24/stillfail-handed.sha" ] || { echo "FAIL 4n-3: fail_hard must clean handed archive dir" >&2; exit 1; }
      sa_assert_clean "$T24/data"
      echo "E2E 4n-3 PASS: station-apply SHA-256 mismatch fail-closed verified"

      # 4n-3': (macOS) a release that keeps its quarantine mark: given up before the installed station is touched
      if [ "$(uname -s)" = Darwin ]; then
        T24Q="$sa_work/e2e-sa-marked"
        mkdir -p "$T24Q/data/app" "$T24Q/data/run"
        make_fake_rescue "$T24Q/data"
        printf '0.1.100\n' > "$T24Q/data/app/VERSION"
        make_station_tar "$T24Q/src" "$T24Q/release.tar" "0.1.101"
        chmod +a 'everyone deny writeextattr' "$T24Q/src/stillfail/station/stillfail-station-pion"
        tar -cf "$T24Q/release.tar" -C "$T24Q/src" stillfail
        xattr -w com.apple.quarantine '0081;00000000;Test;' "$T24Q/release.tar"
        start_fake_launcher "$T24Q/launcher.c" "$T24Q/data" "$T24Q/data/run" 3100 "ok" "$T24Q/sig"
        rc3q=0
        "$BIN" station-apply \
          --data "$T24Q/data" --app "$T24Q/data/app" \
          --archive "$T24Q/release.tar" --sha256 "$(sa_sha256 "$T24Q/release.tar")" \
          --channel stable --run 1031 --log "$T24Q/data/run/update.log" --write-exit || rc3q=$?
        sa_cleanup
        [ "$rc3q" = "1" ] || { echo "FAIL 4n-3': expected rc=1, got $rc3q" >&2; exit 1; }
        [ "$(cat "$T24Q/data/run/update.exit")" = "1" ]
        [ "$(cat "$T24Q/data/app/VERSION")" = "0.1.100" ]
        [ ! -e "$T24Q/sig" ] || { echo "FAIL 4n-3': the running station was told to go" >&2; exit 1; }
        grep -q 'quarantine mark left on the staged station' "$T24Q/data/run/update.log"
        sa_assert_clean "$T24Q/data"
        echo "E2E 4n-3' PASS: station-apply gives up a release that keeps its quarantine mark"
      fi

      # 4n-4: Clean exit 75 fallback (OVERRIDE without/with --write-exit, missing Node, handoff=0, missing rescue)
      T25="$sa_work/e2e-sa-fb"
      mkdir -p "$T25/data/app" "$T25/data/run"
      make_fake_rescue "$T25/data"
      printf '0.1.100\n' > "$T25/data/app/VERSION"
      make_station_tar "$T25/src" "$T25/release.tar" "0.1.101" "99.0.0"
      SHA4="$(sa_sha256 "$T25/release.tar")"
      start_fake_launcher "$T25/launcher.c" "$T25/data" "$T25/data/run" 4000 "ok"
      # 4n-4a: app/OVERRIDE without --write-exit -> rc=75, update.exit NOT written
      touch "$T25/data/app/OVERRIDE"
      set +e
      "$BIN" station-apply \
        --data "$T25/data" --app "$T25/data/app" --archive "$T25/release.tar" --sha256 "$SHA4"
      rc4a=$?
      set -e
      [ "$rc4a" = "75" ] || { echo "FAIL 4n-4a: expected rc=75, got $rc4a" >&2; exit 1; }
      [ ! -e "$T25/data/run/update.exit" ]
      # 4n-4a': app/OVERRIDE with --write-exit -> rc=75, update.exit == 75
      set +e
      "$BIN" station-apply \
        --data "$T25/data" --app "$T25/data/app" --archive "$T25/release.tar" --sha256 "$SHA4" --run 1004 --write-exit
      rc4a2=$?
      set -e
      [ "$rc4a2" = "75" ] || { echo "FAIL 4n-4a': expected rc=75, got $rc4a2" >&2; exit 1; }
      [ "$(cat "$T25/data/run/update.exit")" = "75" ]
      [ "$(cat "$T25/data/run/update.exit.1004")" = "75" ]
      rm -f "$T25/data/app/OVERRIDE" "$T25/data/run/update.exit" "$T25/data/run/update.exit.1004"
      # 4n-4b: missing cached Node -> rc=75, update.exit == 75
      set +e
      "$BIN" station-apply \
        --data "$T25/data" --app "$T25/data/app" --archive "$T25/release.tar" --sha256 "$SHA4" --write-exit
      rc4b=$?
      set -e
      [ "$rc4b" = "75" ] || { echo "FAIL 4n-4b: expected rc=75, got $rc4b" >&2; exit 1; }
      [ "$(cat "$T25/data/run/update.exit")" = "75" ]
      [ "$(cat "$T25/data/app/VERSION")" = "0.1.100" ]
      rm -f "$T25/data/run/update.exit"
      # 4n-4d: Unix missing stillfail-rescue -> rc=75, update.exit == 75
      make_station_tar "$T25/src-no-node" "$T25/release-no-node.tar" "0.1.101"
      SHA4D="$(sa_sha256 "$T25/release-no-node.tar")"
      rm -rf "$T25/data/rescue"
      set +e
      "$BIN" station-apply \
        --data "$T25/data" --app "$T25/data/app" --archive "$T25/release-no-node.tar" --sha256 "$SHA4D" --write-exit
      rc4d=$?
      set -e
      [ "$rc4d" = "75" ] || { echo "FAIL 4n-4d: expected rc=75, got $rc4d" >&2; exit 1; }
      [ "$(cat "$T25/data/run/update.exit")" = "75" ]
      [ "$(cat "$T25/data/app/VERSION")" = "0.1.100" ]
      rm -f "$T25/data/run/update.exit"
      make_fake_rescue "$T25/data"
      sa_assert_clean "$T25/data"
      sa_cleanup
      # 4n-4c: handoff=0 in station.json -> rc=75, update.exit == 75
      printf '{"pid":%s,"startedAt":4001,"handoff":0,"renew":1}\n' "$$" > "$T25/data/run/station.json"
      set +e
      "$BIN" station-apply \
        --data "$T25/data" --app "$T25/data/app" --archive "$T25/release.tar" --sha256 "$SHA4" --write-exit
      rc4c=$?
      set -e
      [ "$rc4c" = "75" ] || { echo "FAIL 4n-4c: expected rc=75, got $rc4c" >&2; exit 1; }
      [ "$(cat "$T25/data/run/update.exit")" = "75" ]
      [ "$(cat "$T25/data/app/VERSION")" = "0.1.100" ]
      sa_assert_clean "$T25/data"
      echo "E2E 4n-4 PASS: station-apply clean exit 75 fallbacks (incl. missing rescue & --write-exit) verified"

      # 4n-5: Same-version fast exit 0 updates CHANNEL without sending SIGUSR2
      T26="$sa_work/e2e-sa-same"
      mkdir -p "$T26/data/app" "$T26/data/run"
      make_fake_rescue "$T26/data"
      printf '0.1.101\n' > "$T26/data/app/VERSION"
      printf 'beta\n' > "$T26/data/app/CHANNEL"
      make_station_tar "$T26/src" "$T26/release.tar" "0.1.101"
      SHA5="$(sa_sha256 "$T26/release.tar")"
      start_fake_launcher "$T26/launcher.c" "$T26/data" "$T26/data/run" 5000 "ok" "$T26/sig5"
      "$BIN" station-apply \
        --data "$T26/data" --app "$T26/data/app" --archive "$T26/release.tar" --sha256 "$SHA5" \
        --channel stable --run 1005 --write-exit
      sa_cleanup
      [ "$(cat "$T26/data/run/update.exit")" = "0" ]
      [ "$(cat "$T26/data/app/CHANNEL")" = "stable" ]
      [ ! -e "$T26/sig5" ] || { echo "FAIL 4n-5: SIGUSR2 must not be sent on same version" >&2; exit 1; }
      sa_assert_clean "$T26/data"
      echo "E2E 4n-5 PASS: station-apply same-version fast exit verified"

      # 4n-6: Service template revision changed in newly unpacked archive -> exit 75, app untouched, handed dir kept
      T27="$sa_work/e2e-sa-rev"
      mkdir -p "$T27/data/app" "$T27/data/run" "$T27/stillfail-handed.rev"
      make_fake_rescue "$T27/data"
      printf '0.1.100\n' > "$T27/data/app/VERSION"
      rm -rf "$T27/src"
      mkdir -p "$T27/src/stillfail/station" "$T27/src/stillfail/bin"
      printf '0.1.101\n' > "$T27/src/stillfail/VERSION"
      printf '#!/bin/sh\nexit 0\n' > "$T27/src/stillfail/station/stillfail-station-pion"
      chmod +x "$T27/src/stillfail/station/stillfail-station-pion"
      printf '#!/bin/sh\n# STILLFAIL_SERVICE_TEMPLATE_REV=2\n' > "$T27/src/stillfail/bin/install.en.sh"
      tar -cf "$T27/stillfail-handed.rev/release.tar" -C "$T27/src" stillfail
      SHA6="$(sa_sha256 "$T27/stillfail-handed.rev/release.tar")"
      start_fake_launcher "$T27/launcher.c" "$T27/data" "$T27/data/run" 6000 "ok"
      set +e
      "$BIN" station-apply \
        --data "$T27/data" --app "$T27/data/app" \
        --archive "$T27/stillfail-handed.rev/release.tar" --sha256 "$SHA6" \
        --channel stable --run 1006 --log "$T27/data/run/update.log" --write-exit
      rc6=$?
      set -e
      sa_cleanup
      [ "$rc6" = "75" ] || { echo "FAIL 4n-6: expected rc=75, got $rc6" >&2; exit 1; }
      [ "$(cat "$T27/data/run/update.exit")" = "75" ]
      [ "$(cat "$T27/data/app/VERSION")" = "0.1.100" ]
      [ -d "$T27/stillfail-handed.rev" ] || { echo "FAIL 4n-6: exit 75 must preserve handed archive dir" >&2; exit 1; }
      grep -q 'service template revision changed' "$T27/data/run/update.log"
      sa_assert_clean "$T27/data"
      echo "E2E 4n-6 PASS: station-apply service template rev mismatch exits 75 and preserves app/archive"

      # 4n-7: Different-content staged updater with same abi=4 does NOT trigger pass-2 relay
      T28="$sa_work/e2e-sa-same-abi"
      mkdir -p "$T28/data/app" "$T28/data/run"
      make_fake_rescue "$T28/data"
      printf '0.1.100\n' > "$T28/data/app/VERSION"
      rm -rf "$T28/src"
      mkdir -p "$T28/src/stillfail/station"
      printf '0.1.101\n' > "$T28/src/stillfail/VERSION"
      printf '#!/bin/sh\nexit 0\n' > "$T28/src/stillfail/station/stillfail-station-pion"
      chmod +x "$T28/src/stillfail/station/stillfail-station-pion"
      printf '#!/bin/sh\n# stillfail-station-apply-abi=4;rev=3;\nexit 99\n' > "$T28/src/stillfail/station/stillfail-updater"
      chmod +x "$T28/src/stillfail/station/stillfail-updater"
      tar -cf "$T28/release.tar" -C "$T28/src" stillfail
      SHA7="$(sa_sha256 "$T28/release.tar")"
      make_host_update_meta "$T28/data" 1007
      start_fake_launcher "$T28/launcher.c" "$T28/data" "$T28/data/run" 7000 "ok" "$T28/sig7"
      "$BIN" station-apply \
        --data "$T28/data" --app "$T28/data/app" \
        --archive "$T28/release.tar" --sha256 "$SHA7" \
        --channel stable --run 1007 --handoff-wait-ms 5000 --poll-ms 25 \
        --log "$T28/data/run/update.log" --write-exit
      sa_cleanup
      [ "$(cat "$T28/data/run/update.exit")" = "0" ]
      [ "$(cat "$T28/data/app/VERSION")" = "0.1.101" ]
      ! grep -q 'relaying to staged updater' "$T28/data/run/update.log" || { echo "FAIL 4n-7: same abi=4 must not relay" >&2; exit 1; }
      sa_assert_clean "$T28/data"
      echo "E2E 4n-7 PASS: different-content staged updater with same abi=4 skips pass-2 relay"

      # 4n-8: Staged updater with higher abi=99 triggers pass-2 relay with --staged and STILLFAIL_UPDATER_HANDED=1
      T29="$sa_work/e2e-sa-relay-abi"
      mkdir -p "$T29/data/app" "$T29/data/run"
      make_fake_rescue "$T29/data"
      printf '0.1.100\n' > "$T29/data/app/VERSION"
      rm -rf "$T29/src"
      mkdir -p "$T29/src/stillfail/station"
      printf '0.1.101\n' > "$T29/src/stillfail/VERSION"
      printf '#!/bin/sh\nexit 0\n' > "$T29/src/stillfail/station/stillfail-station-pion"
      chmod +x "$T29/src/stillfail/station/stillfail-station-pion"
      cat > "$T29/src/stillfail/station/stillfail-updater" <<EOF
#!/bin/sh
# stillfail-station-apply-abi=99;rev=1;
printf 'handed=%s\nargs=%s\n' "\${STILLFAIL_UPDATER_HANDED:-}" "\$*" > "$T29/pass2.txt"
exit 0
EOF
      chmod +x "$T29/src/stillfail/station/stillfail-updater"
      tar -cf "$T29/release.tar" -C "$T29/src" stillfail
      SHA8="$(sa_sha256 "$T29/release.tar")"
      make_host_update_meta "$T29/data" 1008
      start_fake_launcher "$T29/launcher.c" "$T29/data" "$T29/data/run" 8000 "ok"
      set +e
      "$BIN" station-apply \
        --data "$T29/data" --app "$T29/data/app" \
        --archive "$T29/release.tar" --sha256 "$SHA8" \
        --channel stable --run 1008 --handoff-wait-ms 5000 --poll-ms 25 \
        --log "$T29/data/run/update.log" --write-exit
      rc8=$?
      set -e
      sa_cleanup
      [ "$rc8" = "0" ] || { echo "FAIL 4n-8: expected pass-1 rc=0, got $rc8" >&2; exit 1; }
      [ -s "$T29/pass2.txt" ] || { echo "FAIL 4n-8: pass-2 relay did not run" >&2; exit 1; }
      grep -q '^handed=1$' "$T29/pass2.txt"
      grep -q -- '--staged' "$T29/pass2.txt"
      grep -q 'relaying to staged updater' "$T29/data/run/update.log"
      [ ! -e "$T29/data/run/stillfail-apply-next" ] || { echo "FAIL 4n-8: stillfail-apply-next leaked" >&2; exit 1; }
      [ ! -e "$T29/data/run/install.lock" ] || { echo "FAIL 4n-8: install.lock leaked" >&2; exit 1; }
      echo "E2E 4n-8 PASS: staged updater with abi=99 relays to pass-2 and cleans up"

      # 4n-9: No NODE_VERSION fresh install (no app/node) -> exit 0, no app/node, stale v* pruned
      T30="$sa_work/e2e-sa-nonode-fresh"
      mkdir -p "$T30/data/app" "$T30/data/run" "$T30/data/node/v20.11.0/bin"
      make_fake_rescue "$T30/data"
      printf '0.1.100\n' > "$T30/data/app/VERSION"
      printf '#!/bin/sh\necho old\n' > "$T30/data/node/v20.11.0/bin/node"
      chmod +x "$T30/data/node/v20.11.0/bin/node"
      make_station_tar "$T30/src" "$T30/release.tar" "0.1.101"
      SHA9="$(sa_sha256 "$T30/release.tar")"
      make_host_update_meta "$T30/data" 1009
      start_fake_launcher "$T30/launcher.c" "$T30/data" "$T30/data/run" 9000 "ok"
      "$BIN" station-apply \
        --data "$T30/data" --app "$T30/data/app" --archive "$T30/release.tar" --sha256 "$SHA9" \
        --channel stable --run 1009 --handoff-wait-ms 5000 --poll-ms 25 --write-exit
      sa_cleanup
      [ "$(cat "$T30/data/run/update.exit")" = "0" ]
      [ "$(cat "$T30/data/app/VERSION")" = "0.1.101" ]
      [ ! -e "$T30/data/app/node" ] && [ ! -L "$T30/data/app/node" ] || { echo "FAIL 4n-9: fresh install created app/node" >&2; exit 1; }
      [ ! -d "$T30/data/node/v20.11.0" ] || { echo "FAIL 4n-9: stale v20.11.0 not pruned" >&2; exit 1; }
      sa_assert_clean "$T30/data"
      echo "E2E 4n-9 PASS: no NODE_VERSION fresh install stays zero-Node and prunes stale v*"

      # 4n-10: No NODE_VERSION upgrade #1 (app/NODE_VERSION + app/node symlink) -> preserves symlink & keeps v22.14.0, prunes v20.11.0
      T31="$sa_work/e2e-sa-nonode-upg1"
      mkdir -p "$T31/data/app" "$T31/data/run" "$T31/data/node/v22.14.0/bin" "$T31/data/node/v20.11.0/bin"
      make_fake_rescue "$T31/data"
      printf '0.1.100\n' > "$T31/data/app/VERSION"
      printf '22.14.0\n' > "$T31/data/app/NODE_VERSION"
      printf '#!/bin/sh\necho v22.14.0\n' > "$T31/data/node/v22.14.0/bin/node"
      printf '#!/bin/sh\necho v20.11.0\n' > "$T31/data/node/v20.11.0/bin/node"
      chmod +x "$T31/data/node/v22.14.0/bin/node" "$T31/data/node/v20.11.0/bin/node"
      ln -s "$T31/data/node/v22.14.0" "$T31/data/app/node"
      make_station_tar "$T31/src" "$T31/release.tar" "0.1.101"
      SHA10="$(sa_sha256 "$T31/release.tar")"
      make_host_update_meta "$T31/data" 1010
      start_fake_launcher "$T31/launcher.c" "$T31/data" "$T31/data/run" 9100 "ok"
      "$BIN" station-apply \
        --data "$T31/data" --app "$T31/data/app" --archive "$T31/release.tar" --sha256 "$SHA10" \
        --channel stable --run 1010 --handoff-wait-ms 5000 --poll-ms 25 --write-exit
      sa_cleanup
      [ "$(cat "$T31/data/run/update.exit")" = "0" ]
      [ "$(cat "$T31/data/app/VERSION")" = "0.1.101" ]
      [ ! -e "$T31/data/app/NODE_VERSION" ] || { echo "FAIL 4n-10: NODE_VERSION leaked" >&2; exit 1; }
      [ -L "$T31/data/app/node" ] && [ "$(readlink "$T31/data/app/node")" = "$T31/data/node/v22.14.0" ] || { echo "FAIL 4n-10: app/node symlink not preserved" >&2; exit 1; }
      [ -x "$T31/data/node/v22.14.0/bin/node" ] || { echo "FAIL 4n-10: v22.14.0 pruned" >&2; exit 1; }
      [ ! -d "$T31/data/node/v20.11.0" ] || { echo "FAIL 4n-10: stale v20.11.0 not pruned" >&2; exit 1; }
      sa_assert_clean "$T31/data"
      echo "E2E 4n-10 PASS: no NODE_VERSION upgrade #1 preserves app/node symlink and keep_node_leaf"

      # 4n-11: No NODE_VERSION upgrade #2 (no app/NODE_VERSION, app/node symlink -> v22.14.0) -> matches by size+sha256 & preserves
      printf '0.1.102\n' > "$T31/src/stillfail/VERSION"
      rm -rf "$T31/release2.tar"
      tar -cf "$T31/release2.tar" -C "$T31/src" stillfail
      mkdir -p "$T31/data/node/v20.11.0/bin"
      printf '#!/bin/sh\necho v20.11.0\n' > "$T31/data/node/v20.11.0/bin/node"
      chmod +x "$T31/data/node/v20.11.0/bin/node"
      SHA11="$(sa_sha256 "$T31/release2.tar")"
      make_host_update_meta "$T31/data" 1011
      start_fake_launcher "$T31/launcher.c" "$T31/data" "$T31/data/run" 9200 "ok"
      "$BIN" station-apply \
        --data "$T31/data" --app "$T31/data/app" --archive "$T31/release2.tar" --sha256 "$SHA11" \
        --channel stable --run 1011 --handoff-wait-ms 5000 --poll-ms 25 --write-exit
      sa_cleanup
      [ "$(cat "$T31/data/run/update.exit")" = "0" ]
      [ "$(cat "$T31/data/app/VERSION")" = "0.1.102" ]
      [ -L "$T31/data/app/node" ] && [ "$(readlink "$T31/data/app/node")" = "$T31/data/node/v22.14.0" ] || { echo "FAIL 4n-11: app/node symlink not preserved on upgrade #2" >&2; exit 1; }
      [ -x "$T31/data/node/v22.14.0/bin/node" ] || { echo "FAIL 4n-11: v22.14.0 pruned on upgrade #2" >&2; exit 1; }
      [ ! -d "$T31/data/node/v20.11.0" ] || { echo "FAIL 4n-11: stale v20.11.0 not pruned on upgrade #2" >&2; exit 1; }
      sa_assert_clean "$T31/data"
      echo "E2E 4n-11 PASS: no NODE_VERSION upgrade #2 matches v22.14.0 and preserves symlink"

      # 4n-2f: Regression tests for notify_err dead-station self-heal, notify_err live-launcher rollback,
      # post-swap supersede (run change & missing update.started + app change), and pass-1 self-upgrade copy failure.
      ran_2f1=0
      if [ -n "${FAIL_SIGUSR2_SO:-}" ]; then
        T23F1="$sa_work/e2e-sa-notify-dead"
        mkdir -p "$T23F1/data/app" "$T23F1/data/run"
        make_fake_rescue "$T23F1/data"
        printf '0.1.100\n' > "$T23F1/data/app/VERSION"
        make_station_tar "$T23F1/src" "$T23F1/release.tar" "0.1.101"
        SHA2F1="$(sa_sha256 "$T23F1/release.tar")"
        printf '{"run":"1030","at":1030}\n' > "$T23F1/data/run/update.started"
        printf '#!/bin/sh\necho healed-notify-err > "%s/healed"\n' "$T23F1" > "$T23F1/fallback.sh"
        chmod +x "$T23F1/fallback.sh"
        cat > "$T23F1/data/run/update.fallback.1030.json" <<EOF
{"script":"$T23F1/fallback.sh","given":[],"version":"0.1.101","at":1030,"run":"1030"}
EOF
        cp "$FAKE_LAUNCHER_BIN" "$T23F1/data/app/stillfail-station-fake"
        chmod +x "$T23F1/data/app/stillfail-station-fake"
        "$LAUNCHER_REAPER_BIN" "$T23F1/data/app/stillfail-station-fake" "$T23F1/data/run" 2500 \
          "$T23F1/kill-trigger" "$T23F1/reaped" "$T23F1/launcher.pid" &
        REAPER_PID=$!
        wait_file_grep "$T23F1/data/run/station.json" '"startedAt":2500' 40 0.05
        wait_file_pid "$T23F1/launcher.pid" 40 0.05
        DEAD_PID="$(cat "$T23F1/launcher.pid")"
        JSON_PID="$(sed -n 's/.*"pid":\([0-9][0-9]*\).*/\1/p' "$T23F1/data/run/station.json")"
        [ "$DEAD_PID" = "$JSON_PID" ] || { echo "FAIL 4n-2f(1): launcher.pid ($DEAD_PID) != station.json pid ($JSON_PID)" >&2; exit 1; }
        set +e
        LD_PRELOAD="$FAIL_SIGUSR2_SO" \
          STILLFAIL_TEST_KILL_BEFORE_SIGUSR2_PID="$DEAD_PID" \
          STILLFAIL_TEST_KILL_TRIGGER_FILE="$T23F1/kill-trigger" \
          STILLFAIL_TEST_KILL_REAPED_FILE="$T23F1/reaped" \
          "$BIN" station-apply \
          --data "$T23F1/data" --app "$T23F1/data/app" \
          --archive "$T23F1/release.tar" --sha256 "$SHA2F1" \
          --channel stable --run 1030 --handoff-wait-ms 500 --poll-ms 25 \
          --log "$T23F1/data/run/update.log" --write-exit
        rc2f1=$?
        set -e
        wait "$REAPER_PID" 2>/dev/null || true
        [ "$rc2f1" = "0" ] || { echo "FAIL 4n-2f(1): expected rc=0, got $rc2f1" >&2; cat "$T23F1/data/run/update.log" >&2 || true; exit 1; }
        [ -f "$T23F1/reaped" ] || { echo "FAIL 4n-2f(1): launcher reaper did not confirm reap" >&2; exit 1; }
        grep -qF "SIGUSR2 failed for pid $DEAD_PID" "$T23F1/data/run/update.log" || { echo "FAIL 4n-2f(1): expected notify_err in log" >&2; cat "$T23F1/data/run/update.log" >&2; exit 1; }
        grep -q 'spawned detached fallback installer pid=' "$T23F1/data/run/update.log"
        [ "$(cat "$T23F1/data/app/VERSION")" = "0.1.101" ] || { echo "FAIL 4n-2f(1): app was rolled back on dead-station notify_err" >&2; exit 1; }
        wait_file_eq "$T23F1/data/run/update.exit" "0" 60 0.05
        wait_file_eq "$T23F1/data/run/update.exit.1030" "0" 40 0.05
        wait_file_eq "$T23F1/healed" "healed-notify-err" 40 0.05
        sa_assert_clean "$T23F1/data"
        ran_2f1=1
      fi

      ran_2f2=0
      if [ -n "${FAIL_SIGUSR2_SO:-}" ]; then
        T23F2="$sa_work/e2e-sa-notify-live"
        mkdir -p "$T23F2/data/app" "$T23F2/data/run"
        make_fake_rescue "$T23F2/data"
        printf '0.1.100\n' > "$T23F2/data/app/VERSION"
        make_station_tar "$T23F2/src" "$T23F2/release.tar" "0.1.101"
        SHA2F2="$(sa_sha256 "$T23F2/release.tar")"
        printf '{"run":"1031","at":1031}\n' > "$T23F2/data/run/update.started"
        printf '#!/bin/sh\necho bad > "%s/healed"\n' "$T23F2" > "$T23F2/fallback.sh"
        chmod +x "$T23F2/fallback.sh"
        cat > "$T23F2/data/run/update.fallback.1031.json" <<EOF
{"script":"$T23F2/fallback.sh","given":[],"version":"0.1.101","at":1031,"run":"1031"}
EOF
        start_fake_launcher "$T23F2/launcher.c" "$T23F2/data" "$T23F2/data/run" 2510 "ignore"
        LIVE_PID="$SA_PID"
        set +e
        LD_PRELOAD="$FAIL_SIGUSR2_SO" STILLFAIL_TEST_FAIL_SIGUSR2_PID="$LIVE_PID" "$BIN" station-apply \
          --data "$T23F2/data" --app "$T23F2/data/app" \
          --archive "$T23F2/release.tar" --sha256 "$SHA2F2" \
          --channel stable --run 1031 --handoff-wait-ms 500 --poll-ms 25 \
          --log "$T23F2/data/run/update.log" --write-exit
        rc2f2=$?
        set -e
        sa_cleanup
        [ "$rc2f2" = "1" ] || { echo "FAIL 4n-2f(2): expected rc=1, got $rc2f2" >&2; cat "$T23F2/data/run/update.log" >&2 || true; exit 1; }
        [ "$(cat "$T23F2/data/run/update.exit")" = "1" ]
        [ "$(cat "$T23F2/data/run/update.exit.1031")" = "1" ]
        [ "$(cat "$T23F2/data/app/VERSION")" = "0.1.100" ] || { echo "FAIL 4n-2f(2): app was not rolled back on live-launcher notify_err" >&2; exit 1; }
        grep -qF "SIGUSR2 failed for pid $LIVE_PID" "$T23F2/data/run/update.log"
        grep -q 'rolled back' "$T23F2/data/run/update.log"
        [ ! -e "$T23F2/healed" ] || { echo "FAIL 4n-2f(2): fallback must not run when old launcher is alive" >&2; exit 1; }
        [ -e "$T23F2/data/run/update.fallback.1031.json" ] || { echo "FAIL 4n-2f(2): fallback record must not be consumed on rollback" >&2; exit 1; }
        sa_assert_clean "$T23F2/data"
        ran_2f2=1
      fi

      T23F3="$sa_work/e2e-sa-dead-superseded"
      mkdir -p "$T23F3/data/app" "$T23F3/data/run"
      make_fake_rescue "$T23F3/data"
      printf '0.1.100\n' > "$T23F3/data/app/VERSION"
      make_station_tar "$T23F3/src" "$T23F3/release.tar" "0.1.101"
      SHA2F3="$(sa_sha256 "$T23F3/release.tar")"
      printf '{"run":"1032","at":1032}\n' > "$T23F3/data/run/update.started"
      printf '77\n' > "$T23F3/data/run/update.exit"
      printf '#!/bin/sh\necho bad > "%s/healed"\n' "$T23F3" > "$T23F3/fallback.sh"
      chmod +x "$T23F3/fallback.sh"
      cat > "$T23F3/data/run/update.fallback.1032.json" <<EOF
{"script":"$T23F3/fallback.sh","given":[],"version":"0.1.101","at":1032,"run":"1032"}
EOF
      start_fake_launcher "$T23F3/launcher.c" "$T23F3/data" "$T23F3/data/run" 2520 "die_supersede"
      set +e
      "$BIN" station-apply \
        --data "$T23F3/data" --app "$T23F3/data/app" \
        --archive "$T23F3/release.tar" --sha256 "$SHA2F3" \
        --channel stable --run 1032 --handoff-wait-ms 500 --poll-ms 25 \
        --log "$T23F3/data/run/update.log" --write-exit
      rc2f3=$?
      set -e
      sa_cleanup
      [ "$rc2f3" = "0" ] || { echo "FAIL 4n-2f(3): expected rc=0, got $rc2f3" >&2; cat "$T23F3/data/run/update.log" >&2 || true; exit 1; }
      [ "$(cat "$T23F3/data/run/update.exit")" = "77" ] || { echo "FAIL 4n-2f(3): main update.exit overwritten" >&2; exit 1; }
      [ "$(cat "$T23F3/data/run/update.exit.1032")" = "0" ]
      [ ! -e "$T23F3/healed" ] || { echo "FAIL 4n-2f(3): superseded dead station spawned fallback" >&2; exit 1; }
      [ -d "$T23F3/data/app.old" ] || { echo "FAIL 4n-2f(3): expected app.old preserved on post-swap supersede" >&2; exit 1; }
      [ -e "$T23F3/data/run/update.fallback.1032.json" ] || { echo "FAIL 4n-2f(3): superseded dead station consumed fallback" >&2; exit 1; }
      grep -q 'superseded after swap before dead-station self-heal; exiting 0' "$T23F3/data/run/update.log"
      sa_assert_clean "$T23F3/data"

      T23F3B="$sa_work/e2e-sa-dead-app-changed"
      mkdir -p "$T23F3B/data/app" "$T23F3B/data/run"
      make_fake_rescue "$T23F3B/data"
      printf '0.1.100\n' > "$T23F3B/data/app/VERSION"
      make_station_tar "$T23F3B/src" "$T23F3B/release.tar" "0.1.101"
      SHA2F3B="$(sa_sha256 "$T23F3B/release.tar")"
      printf '{"run":"1033","at":1033}\n' > "$T23F3B/data/run/update.started"
      printf '77\n' > "$T23F3B/data/run/update.exit"
      printf '#!/bin/sh\necho bad > "%s/healed"\n' "$T23F3B" > "$T23F3B/fallback.sh"
      chmod +x "$T23F3B/fallback.sh"
      cat > "$T23F3B/data/run/update.fallback.1033.json" <<EOF
{"script":"$T23F3B/fallback.sh","given":[],"version":"0.1.101","at":1033,"run":"1033"}
EOF
      start_fake_launcher "$T23F3B/launcher.c" "$T23F3B/data" "$T23F3B/data/run" 2530 "die_change_app"
      set +e
      "$BIN" station-apply \
        --data "$T23F3B/data" --app "$T23F3B/data/app" \
        --archive "$T23F3B/release.tar" --sha256 "$SHA2F3B" \
        --channel stable --run 1033 --handoff-wait-ms 500 --poll-ms 25 \
        --log "$T23F3B/data/run/update.log" --write-exit
      rc2f3b=$?
      set -e
      sa_cleanup
      [ "$rc2f3b" = "0" ] || { echo "FAIL 4n-2f(3b): expected rc=0, got $rc2f3b" >&2; cat "$T23F3B/data/run/update.log" >&2 || true; exit 1; }
      [ "$(cat "$T23F3B/data/run/update.exit")" = "77" ] || { echo "FAIL 4n-2f(3b): main update.exit overwritten" >&2; exit 1; }
      [ "$(cat "$T23F3B/data/run/update.exit.1033")" = "0" ]
      [ "$(cat "$T23F3B/data/app/VERSION")" = "0.9.999" ]
      [ ! -e "$T23F3B/data/run/update.started" ] || { echo "FAIL 4n-2f(3b): expected update.started unlinked" >&2; exit 1; }
      [ -d "$T23F3B/data/app.old" ] || { echo "FAIL 4n-2f(3b): expected app.old preserved on post-swap app change" >&2; exit 1; }
      [ ! -e "$T23F3B/healed" ] || { echo "FAIL 4n-2f(3b): app-changed dead station spawned fallback" >&2; exit 1; }
      [ -e "$T23F3B/data/run/update.fallback.1033.json" ]
      grep -q 'superseded after swap before dead-station self-heal; exiting 0' "$T23F3B/data/run/update.log"
      sa_assert_clean "$T23F3B/data"

      T23F4="$sa_work/e2e-sa-relay-copy-fail"
      mkdir -p "$T23F4/data/app" "$T23F4/data/run/stillfail-apply-next/blocker" "$T23F4/stillfail-handed.1034"
      make_fake_rescue "$T23F4/data"
      printf '0.1.100\n' > "$T23F4/data/app/VERSION"
      mkdir -p "$T23F4/src/stillfail/station"
      printf '0.1.101\n' > "$T23F4/src/stillfail/VERSION"
      printf '#!/bin/sh\nexit 0\n' > "$T23F4/src/stillfail/station/stillfail-station-pion"
      chmod +x "$T23F4/src/stillfail/station/stillfail-station-pion"
      printf '#!/bin/sh\n# stillfail-station-apply-abi=99;rev=1;\nexit 99\n' > "$T23F4/src/stillfail/station/stillfail-updater"
      chmod +x "$T23F4/src/stillfail/station/stillfail-updater"
      tar -cf "$T23F4/stillfail-handed.1034/release.tar" -C "$T23F4/src" stillfail
      SHA2F4="$(sa_sha256 "$T23F4/stillfail-handed.1034/release.tar")"
      make_host_update_meta "$T23F4/data" 1034
      start_fake_launcher "$T23F4/launcher.c" "$T23F4/data" "$T23F4/data/run" 2540 "ok" "$T23F4/sig"
      set +e
      "$BIN" station-apply \
        --data "$T23F4/data" --app "$T23F4/data/app" \
        --archive "$T23F4/stillfail-handed.1034/release.tar" --sha256 "$SHA2F4" \
        --channel stable --run 1034 --handoff-wait-ms 500 --poll-ms 25 \
        --log "$T23F4/data/run/update.log" --write-exit
      rc2f4=$?
      set -e
      sa_cleanup
      [ "$rc2f4" = "75" ] || { echo "FAIL 4n-2f(4): expected rc=75, got $rc2f4" >&2; cat "$T23F4/data/run/update.log" >&2 || true; exit 1; }
      [ "$(cat "$T23F4/data/run/update.exit")" = "75" ]
      [ "$(cat "$T23F4/data/run/update.exit.1034")" = "75" ]
      [ "$(cat "$T23F4/data/app/VERSION")" = "0.1.100" ] || { echo "FAIL 4n-2f(4): app was modified on pass-1 copy failure" >&2; exit 1; }
      [ -f "$T23F4/stillfail-handed.1034/release.tar" ] || { echo "FAIL 4n-2f(4): handed archive missing on pass-1 copy failure" >&2; exit 1; }
      [ -f "$T23F4/data/run/update.fallback.1034.json" ] || { echo "FAIL 4n-2f(4): fallback record missing on pass-1 copy failure" >&2; exit 1; }
      [ ! -e "$T23F4/sig" ] || { echo "FAIL 4n-2f(4): SIGUSR2 sent on pass-1 copy failure" >&2; exit 1; }
      grep -q 'fallback(75): self-upgrade copy failed:' "$T23F4/data/run/update.log"
      sa_assert_clean "$T23F4/data"
      if [ "$ran_2f1" = "1" ] && [ "$ran_2f2" = "1" ]; then
        echo "E2E 4n-2f PASS: notify_err dead-station=ran (heals), live-launcher notify_err=ran (rolled back), post-swap supersede skips fallback, and pass-1 copy failure exits 75"
      else
        echo "E2E 4n-2f PASS: notify_err dead-station=$ran_2f1, live-launcher notify_err=$ran_2f2 (no FAIL_SIGUSR2_SO), post-swap supersede skips fallback, and pass-1 copy failure exits 75"
      fi

      # 4n-2g: P1 regressions for <data>/stopped sentinel before dead-station self-heal.
      if [ "$(uname -s)" = "Linux" ]; then
        T23GA="$sa_work/e2e-sa-no-stopped-dead"
        mkdir -p "$T23GA/data/app" "$T23GA/data/run" "$T23GA/bin"
        make_fake_rescue "$T23GA/data"
        printf '0.1.100\n' > "$T23GA/data/app/VERSION"
        make_station_tar "$T23GA/src" "$T23GA/release.tar" "0.1.101"
        SHA2GA="$(sa_sha256 "$T23GA/release.tar")"
        printf '{"run":"1040","at":1040}\n' > "$T23GA/data/run/update.started"
        printf '#!/bin/sh\necho healed-enabled >> "%s/healed.count"\n' "$T23GA" > "$T23GA/fallback.sh"
        chmod +x "$T23GA/fallback.sh"
        cat > "$T23GA/data/run/update.fallback.1040.json" <<EOF
{"script":"$T23GA/fallback.sh","given":[],"version":"0.1.101","at":1040,"run":"1040"}
EOF
        cp "$FAKE_LAUNCHER_BIN" "$T23GA/data/app/stillfail-station-fake"
        chmod +x "$T23GA/data/app/stillfail-station-fake"
        "$LAUNCHER_REAPER_BIN" "$T23GA/data/app/stillfail-station-fake" "$T23GA/data/run" 2600 \
          "$T23GA/kill-trigger" "$T23GA/reaped" "$T23GA/launcher.pid" &
        REAPER_PID=$!
        wait_file_grep "$T23GA/data/run/station.json" '"startedAt":2600' 40 0.05
        wait_file_pid "$T23GA/launcher.pid" 40 0.05
        DEAD_PID="$(cat "$T23GA/launcher.pid")"
        JSON_PID="$(sed -n 's/.*"pid":\([0-9][0-9]*\).*/\1/p' "$T23GA/data/run/station.json")"
        [ "$DEAD_PID" = "$JSON_PID" ] || { echo "FAIL 4n-2g(A): pid mismatch" >&2; exit 1; }
        set +e
        LD_PRELOAD="$FAIL_SIGUSR2_SO" \
          STILLFAIL_TEST_KILL_BEFORE_SIGUSR2_PID="$DEAD_PID" \
          STILLFAIL_TEST_KILL_TRIGGER_FILE="$T23GA/kill-trigger" \
          STILLFAIL_TEST_KILL_REAPED_FILE="$T23GA/reaped" \
          "$BIN" station-apply \
          --data "$T23GA/data" --app "$T23GA/data/app" \
          --archive "$T23GA/release.tar" --sha256 "$SHA2GA" \
          --channel stable --run 1040 --handoff-wait-ms 500 --poll-ms 25 \
          --log "$T23GA/data/run/update.log" --write-exit
        rc2ga=$?
        set -e
        wait "$REAPER_PID" 2>/dev/null || true
        [ "$rc2ga" = "0" ] || { echo "FAIL 4n-2g(A): expected rc=0, got $rc2ga" >&2; cat "$T23GA/data/run/update.log" >&2 || true; exit 1; }
        grep -qF "SIGUSR2 failed for pid $DEAD_PID" "$T23GA/data/run/update.log"
        wait_file_eq "$T23GA/healed.count" "healed-enabled" 40 0.05
        wait_file_eq "$T23GA/data/run/update.exit" "0" 60 0.05
        wait_file_eq "$T23GA/data/run/update.exit.1040" "0" 40 0.05
        [ "$(wc -l < "$T23GA/healed.count" | tr -d ' ')" = "1" ] || { echo "FAIL 4n-2g(A): expected exactly 1 self-heal, got $(cat "$T23GA/healed.count")" >&2; exit 1; }
        [ "$(cat "$T23GA/data/app/VERSION")" = "0.1.101" ]
        sa_assert_clean "$T23GA/data"

        T23GB1="$sa_work/e2e-sa-stopped-notify"
        mkdir -p "$T23GB1/data/app" "$T23GB1/data/run" "$T23GB1/bin" "$T23GB1/stillfail-handed.1041"
        make_fake_rescue "$T23GB1/data"
        printf '0.1.100\n' > "$T23GB1/data/app/VERSION"
        : > "$T23GB1/data/stopped"
        make_station_tar "$T23GB1/src" "$T23GB1/stillfail-handed.1041/release.tar" "0.1.101"
        SHA2GB1="$(sa_sha256 "$T23GB1/stillfail-handed.1041/release.tar")"
        printf '{"run":"1041","at":1041}\n' > "$T23GB1/data/run/update.started"
        printf '#!/bin/sh\necho bad > "%s/healed"\n' "$T23GB1" > "$T23GB1/fallback.sh"
        chmod +x "$T23GB1/fallback.sh"
        cat > "$T23GB1/data/run/update.fallback.1041.json" <<EOF
{"script":"$T23GB1/fallback.sh","given":[],"version":"0.1.101","at":1041,"run":"1041"}
EOF
        cat > "$T23GB1/data/run/update.fallback.json" <<EOF
{"script":"$T23GB1/fallback.sh","given":[],"version":"0.1.101","at":9999,"run":"9999"}
EOF
        cp "$FAKE_LAUNCHER_BIN" "$T23GB1/data/app/stillfail-station-fake"
        chmod +x "$T23GB1/data/app/stillfail-station-fake"
        "$LAUNCHER_REAPER_BIN" "$T23GB1/data/app/stillfail-station-fake" "$T23GB1/data/run" 2610 \
          "$T23GB1/kill-trigger" "$T23GB1/reaped" "$T23GB1/launcher.pid" &
        REAPER_PID=$!
        wait_file_grep "$T23GB1/data/run/station.json" '"startedAt":2610' 40 0.05
        wait_file_pid "$T23GB1/launcher.pid" 40 0.05
        DEAD_PID="$(cat "$T23GB1/launcher.pid")"
        JSON_PID="$(sed -n 's/.*"pid":\([0-9][0-9]*\).*/\1/p' "$T23GB1/data/run/station.json")"
        [ "$DEAD_PID" = "$JSON_PID" ] || { echo "FAIL 4n-2g(B1): pid mismatch" >&2; exit 1; }
        set +e
        LD_PRELOAD="$FAIL_SIGUSR2_SO" \
          STILLFAIL_TEST_KILL_BEFORE_SIGUSR2_PID="$DEAD_PID" \
          STILLFAIL_TEST_KILL_TRIGGER_FILE="$T23GB1/kill-trigger" \
          STILLFAIL_TEST_KILL_REAPED_FILE="$T23GB1/reaped" \
          "$BIN" station-apply \
          --data "$T23GB1/data" --app "$T23GB1/data/app" \
          --archive "$T23GB1/stillfail-handed.1041/release.tar" --sha256 "$SHA2GB1" \
          --channel stable --run 1041 --handoff-wait-ms 500 --poll-ms 25 \
          --log "$T23GB1/data/run/update.log" --write-exit
        rc2gb1=$?
        set -e
        wait "$REAPER_PID" 2>/dev/null || true
        [ "$rc2gb1" = "0" ] || { echo "FAIL 4n-2g(B1): expected rc=0, got $rc2gb1" >&2; cat "$T23GB1/data/run/update.log" >&2 || true; exit 1; }
        grep -qF "SIGUSR2 failed for pid $DEAD_PID" "$T23GB1/data/run/update.log"
        grep -qF "user stop sentinel present (" "$T23GB1/data/run/update.log"
        grep -qF "skipping dead-station self-heal" "$T23GB1/data/run/update.log"
        [ ! -e "$T23GB1/healed" ] || { echo "FAIL 4n-2g(B1): stopped station spawned fallback" >&2; exit 1; }
        [ ! -e "$T23GB1/data/run/update.fallback.1041.json" ] || { echo "FAIL 4n-2g(B1): run fallback record not removed" >&2; exit 1; }
        [ -f "$T23GB1/data/run/update.fallback.json" ] || { echo "FAIL 4n-2g(B1): foreign shared fallback record lost" >&2; exit 1; }
        [ ! -e "$T23GB1/stillfail-handed.1041" ] || { echo "FAIL 4n-2g(B1): handed archive dir not cleaned" >&2; exit 1; }
        [ "$(cat "$T23GB1/data/run/update.exit")" = "0" ] || { echo "FAIL 4n-2g(B1): expected update.exit=0" >&2; exit 1; }
        [ "$(cat "$T23GB1/data/run/update.exit.1041")" = "0" ] || { echo "FAIL 4n-2g(B1): expected update.exit.1041=0" >&2; exit 1; }
        [ "$(cat "$T23GB1/data/app/VERSION")" = "0.1.101" ]
        [ -f "$T23GB1/data/stopped" ] || { echo "FAIL 4n-2g(B1): stopped sentinel was removed" >&2; exit 1; }
        [ ! -e "$T23GB1/data/app.old" ] || { echo "FAIL 4n-2g(B1): app.old was not cleaned" >&2; exit 1; }
        sa_assert_clean "$T23GB1/data"

        T23GB2="$sa_work/e2e-sa-stopped-timeout"
        mkdir -p "$T23GB2/data/app" "$T23GB2/data/run" "$T23GB2/bin"
        make_fake_rescue "$T23GB2/data"
        printf '0.1.100\n' > "$T23GB2/data/app/VERSION"
        : > "$T23GB2/data/stopped"
        make_station_tar "$T23GB2/src" "$T23GB2/release.tar" "0.1.101"
        SHA2GB2="$(sa_sha256 "$T23GB2/release.tar")"
        printf '{"run":"1042","at":1042}\n' > "$T23GB2/data/run/update.started"
        printf '#!/bin/sh\necho bad > "%s/healed"\n' "$T23GB2" > "$T23GB2/fallback.sh"
        chmod +x "$T23GB2/fallback.sh"
        cat > "$T23GB2/data/run/update.fallback.1042.json" <<EOF
{"script":"$T23GB2/fallback.sh","given":[],"version":"0.1.101","at":1042,"run":"1042"}
EOF
        start_fake_launcher "$T23GB2/launcher.c" "$T23GB2/data" "$T23GB2/data/run" 2620 "die"
        set +e
        PATH="$T23GB2/bin:$PATH" "$BIN" station-apply \
          --data "$T23GB2/data" --app "$T23GB2/data/app" \
          --archive "$T23GB2/release.tar" --sha256 "$SHA2GB2" \
          --channel stable --run 1042 --handoff-wait-ms 500 --poll-ms 25 \
          --log "$T23GB2/data/run/update.log" --write-exit
        rc2gb2=$?
        set -e
        sa_cleanup
        [ "$rc2gb2" = "0" ] || { echo "FAIL 4n-2g(B2): expected rc=0, got $rc2gb2" >&2; cat "$T23GB2/data/run/update.log" >&2 || true; exit 1; }
        grep -qF "handoff timed out" "$T23GB2/data/run/update.log"
        grep -qF "user stop sentinel present (" "$T23GB2/data/run/update.log"
        grep -qF "skipping dead-station self-heal" "$T23GB2/data/run/update.log"
        [ ! -e "$T23GB2/healed" ] || { echo "FAIL 4n-2g(B2): stopped station spawned fallback" >&2; exit 1; }
        [ ! -e "$T23GB2/data/run/update.fallback.1042.json" ] || { echo "FAIL 4n-2g(B2): run fallback record not removed" >&2; exit 1; }
        [ "$(cat "$T23GB2/data/run/update.exit")" = "0" ] || { echo "FAIL 4n-2g(B2): expected update.exit=0" >&2; exit 1; }
        [ "$(cat "$T23GB2/data/run/update.exit.1042")" = "0" ] || { echo "FAIL 4n-2g(B2): expected update.exit.1042=0" >&2; exit 1; }
        [ "$(cat "$T23GB2/data/app/VERSION")" = "0.1.101" ]
        [ -f "$T23GB2/data/stopped" ] || { echo "FAIL 4n-2g(B2): stopped sentinel was removed" >&2; exit 1; }
        [ ! -e "$T23GB2/data/app.old" ] || { echo "FAIL 4n-2g(B2): app.old was not cleaned" >&2; exit 1; }
        sa_assert_clean "$T23GB2/data"
        echo "E2E 4n-2g PASS: absent stopped heals once; present stopped skips self-heal on notify_err and timeout, deletes run fallback and app.old, and exits 0"
      else
        echo "E2E 4n-2g SKIP: Linux stopped sentinel test"
      fi

      # 4n-2h: Pre-swap station.json re-read catches launcher restart or death before directory swap (Linux and macOS).
      T23H1="$sa_work/e2e-sa-preswap-restart"
      mkdir -p "$T23H1/data/app" "$T23H1/data/run" "$T23H1/bin"
      make_fake_rescue "$T23H1/data"
      printf '0.1.100\n' > "$T23H1/data/app/VERSION"
      make_station_tar "$T23H1/src" "$T23H1/release.tar" "0.1.101"
      SHA2H1="$(sa_sha256 "$T23H1/release.tar")"
      printf '{"run":"1043","at":1043}\n' > "$T23H1/data/run/update.started"
      printf '#!/bin/sh\necho bad > "%s/healed"\n' "$T23H1" > "$T23H1/fallback.sh"
      chmod +x "$T23H1/fallback.sh"
      cat > "$T23H1/data/run/update.fallback.1043.json" <<EOF
{"script":"$T23H1/fallback.sh","given":[],"version":"0.1.101","at":1043,"run":"1043"}
EOF
      cp "$FAKE_LAUNCHER_BIN" "$T23H1/data/app/stillfail-station-fake"
      chmod +x "$T23H1/data/app/stillfail-station-fake"
      "$LAUNCHER_REAPER_BIN" "$T23H1/data/app/stillfail-station-fake" "$T23H1/data/run" 2710 \
        "$T23H1/kill-trigger" "$T23H1/reaped" "$T23H1/old.pid" &
      H1_REAPER_PID=$!
      wait_file_grep "$T23H1/data/run/station.json" '"startedAt":2710' 40 0.05
      wait_file_pid "$T23H1/old.pid" 40 0.05
      OLD_PID="$(cat "$T23H1/old.pid")"
      # Supervise the restarted launcher in a watcher outside `cksum` so `run_capture`'s
      # process-group teardown cannot kill it, and its direct parent always kills and waits it.
      (
        new_pid=""
        watch_cleanup() {
          if [ -n "$new_pid" ] && [ "$new_pid" -gt 1 ] 2>/dev/null; then
            kill "$new_pid" 2>/dev/null || true
            wait "$new_pid" 2>/dev/null || true
            new_pid=""
          fi
        }
        trap 'watch_cleanup' EXIT
        trap 'watch_cleanup; exit 143' TERM INT
        end=$(( $(date +%s) + 10 ))
        while [ ! -f "$T23H1/restart-trigger" ]; do
          [ "$(date +%s)" -ge "$end" ] && exit 1
          sleep 0.02
        done
        printf 'kill\n' > "$T23H1/kill-trigger"
        end=$(( $(date +%s) + 5 ))
        while [ ! -f "$T23H1/reaped" ]; do
          [ "$(date +%s)" -ge "$end" ] && exit 1
          sleep 0.02
        done
        "$T23H1/data/app/stillfail-station-fake" "$T23H1/data/run" 2720 ok "$T23H1/new.sig" </dev/null >/dev/null 2>&1 &
        new_pid=$!
        end=$(( $(date +%s) + 5 ))
        while ! grep -q '"startedAt":2720' "$T23H1/data/run/station.json" 2>/dev/null; do
          [ "$(date +%s)" -ge "$end" ] && exit 1
          sleep 0.02
        done
        : > "$T23H1/restart-done"
        wait "$new_pid" 2>/dev/null || true
        new_pid=""
      ) &
      H1_WATCHER_PID=$!
      REAL_CKSUM_H1="$(command -v cksum)"
      cat > "$T23H1/bin/cksum" <<EOF
#!/bin/sh
if [ ! -f "$T23H1/restarted.once" ]; then
  : > "$T23H1/restarted.once"
  : > "$T23H1/restart-trigger"
  end=\$(( \$(date +%s) + 10 ))
  while [ ! -f "$T23H1/restart-done" ]; do
    [ "\$(date +%s)" -ge "\$end" ] && break
    sleep 0.02
  done
fi
exec "$REAL_CKSUM_H1" "\$@"
EOF
      chmod +x "$T23H1/bin/cksum"
      set +e
      PATH="$T23H1/bin:$PATH" "$BIN" station-apply \
        --data "$T23H1/data" --app "$T23H1/data/app" \
        --archive "$T23H1/release.tar" --sha256 "$SHA2H1" \
        --channel stable --run 1043 --handoff-wait-ms 5000 --poll-ms 25 \
        --log "$T23H1/data/run/update.log" --write-exit
      rc2h1=$?
      set -e
      kill_and_wait_pid "$H1_WATCHER_PID"
      H1_WATCHER_PID=""
      wait "$H1_REAPER_PID" 2>/dev/null || true
      H1_REAPER_PID=""
      [ "$rc2h1" = "0" ] || { echo "FAIL 4n-2h(1): expected rc=0, got $rc2h1" >&2; cat "$T23H1/data/run/update.log" >&2 || true; exit 1; }
      ! grep -qF "SIGUSR2 failed for pid $OLD_PID" "$T23H1/data/run/update.log" || { echo "FAIL 4n-2h(1): signaled stale PID $OLD_PID" >&2; exit 1; }
      [ -f "$T23H1/new.sig" ] || { echo "FAIL 4n-2h(1): new launcher did not receive SIGUSR2" >&2; exit 1; }
      [ ! -e "$T23H1/healed" ] || { echo "FAIL 4n-2h(1): unexpected fallback self-heal" >&2; exit 1; }
      [ "$(cat "$T23H1/data/run/update.exit")" = "0" ] || { echo "FAIL 4n-2h(1): expected update.exit=0" >&2; exit 1; }
      [ "$(cat "$T23H1/data/run/update.exit.1043")" = "0" ] || { echo "FAIL 4n-2h(1): expected update.exit.1043=0" >&2; exit 1; }
      [ "$(cat "$T23H1/data/app/VERSION")" = "0.1.101" ]
      [ ! -e "$T23H1/data/app.old" ] || { echo "FAIL 4n-2h(1): app.old was not cleaned" >&2; exit 1; }
      sa_assert_clean "$T23H1/data"

      T23H2="$sa_work/e2e-sa-preswap-dead"
      mkdir -p "$T23H2/data/app" "$T23H2/data/run" "$T23H2/bin" "$T23H2/stillfail-handed.1044"
      make_fake_rescue "$T23H2/data"
      printf '0.1.100\n' > "$T23H2/data/app/VERSION"
      make_station_tar "$T23H2/src" "$T23H2/stillfail-handed.1044/release.tar" "0.1.101"
      SHA2H2="$(sa_sha256 "$T23H2/stillfail-handed.1044/release.tar")"
      printf '{"run":"1044","at":1044}\n' > "$T23H2/data/run/update.started"
      printf '#!/bin/sh\necho bad > "%s/healed"\n' "$T23H2" > "$T23H2/fallback.sh"
      chmod +x "$T23H2/fallback.sh"
      cat > "$T23H2/data/run/update.fallback.1044.json" <<EOF
{"script":"$T23H2/fallback.sh","given":[],"version":"0.1.101","at":1044,"run":"1044"}
EOF
      cp "$FAKE_LAUNCHER_BIN" "$T23H2/data/app/stillfail-station-fake"
      chmod +x "$T23H2/data/app/stillfail-station-fake"
      "$LAUNCHER_REAPER_BIN" "$T23H2/data/app/stillfail-station-fake" "$T23H2/data/run" 2730 \
        "$T23H2/kill-trigger" "$T23H2/reaped" "$T23H2/old.pid" &
      H2_REAPER_PID=$!
      wait_file_grep "$T23H2/data/run/station.json" '"startedAt":2730' 40 0.05
      REAL_CKSUM_H2="$(command -v cksum)"
      cat > "$T23H2/bin/cksum" <<EOF
#!/bin/sh
printf 'kill\n' > "$T23H2/kill-trigger"
end=\$(( \$(date +%s) + 5 ))
while [ ! -f "$T23H2/reaped" ]; do
  [ "\$(date +%s)" -ge "\$end" ] && break
  sleep 0.02
done
exec "$REAL_CKSUM_H2" "\$@"
EOF
      chmod +x "$T23H2/bin/cksum"
      set +e
      PATH="$T23H2/bin:$PATH" "$BIN" station-apply \
        --data "$T23H2/data" --app "$T23H2/data/app" \
        --archive "$T23H2/stillfail-handed.1044/release.tar" --sha256 "$SHA2H2" \
        --channel stable --run 1044 --handoff-wait-ms 500 --poll-ms 25 \
        --log "$T23H2/data/run/update.log" --write-exit
      rc2h2=$?
      set -e
      wait "$H2_REAPER_PID" 2>/dev/null || true
      H2_REAPER_PID=""
      [ "$rc2h2" = "75" ] || { echo "FAIL 4n-2h(2): expected rc=75, got $rc2h2" >&2; cat "$T23H2/data/run/update.log" >&2 || true; exit 1; }
      grep -qF "(before swap)" "$T23H2/data/run/update.log"
      [ "$(cat "$T23H2/data/run/update.exit")" = "75" ] || { echo "FAIL 4n-2h(2): expected update.exit=75" >&2; exit 1; }
      [ "$(cat "$T23H2/data/run/update.exit.1044")" = "75" ] || { echo "FAIL 4n-2h(2): expected update.exit.1044=75" >&2; exit 1; }
      [ -f "$T23H2/data/run/update.fallback.1044.json" ] || { echo "FAIL 4n-2h(2): fallback record was removed" >&2; exit 1; }
      [ -f "$T23H2/stillfail-handed.1044/release.tar" ] || { echo "FAIL 4n-2h(2): handed archive was removed" >&2; exit 1; }
      [ ! -e "$T23H2/healed" ] || { echo "FAIL 4n-2h(2): unexpected fallback self-heal" >&2; exit 1; }
      [ "$(cat "$T23H2/data/app/VERSION")" = "0.1.100" ]
      [ ! -e "$T23H2/data/app.old" ] || { echo "FAIL 4n-2h(2): app.old exists after pre-swap fallback" >&2; exit 1; }
      sa_assert_clean "$T23H2/data"
      echo "E2E 4n-2h PASS: pre-swap station.json re-read hands off to restarted PID and exits 75 before swap when launcher died"

      # 4n-12: Real abi=3;rev=1 -> abi=4;rev=3 first upgrade relays to new updater and preserves <app>/node + <data>/node/v*;
      # a second upgrade run directly by the new abi=4 updater keeps them and prunes stale v20.11.0.
      T32="$sa_work/e2e-sa-abi3-to-abi4"
      OLD_ROOT="$T32/old-root"
      mkdir -p "$OLD_ROOT/pion/updater"
      ln -s "$ROOT/pion/base" "$OLD_ROOT/pion/base"
      ln -s "$ROOT/pion/station" "$OLD_ROOT/pion/station"
      cp -R "$UPDATER_DIR/pion.toml" "$UPDATER_DIR/packages" "$UPDATER_DIR/scripts" "$OLD_ROOT/pion/updater/"
      if [ -f "$UPDATER_DIR/pion.lock" ]; then cp "$UPDATER_DIR/pion.lock" "$OLD_ROOT/pion/updater/"; fi
      python3 - "$OLD_ROOT/pion/updater/packages/updater_cli/src/station_apply.pion" <<'PY'
import pathlib, sys
p = pathlib.Path(sys.argv[1])
src = p.read_text()
old = (
    'pub let STATION_APPLY_ABI : Int = 4\n'
    'pub let STATION_APPLY_REV : Int = 3\n'
    'let STATION_APPLY_ABI_MARKER : String = "stillfail-station-apply-abi=4;rev=3;"'
)
new = (
    'pub let STATION_APPLY_ABI : Int = 3\n'
    'pub let STATION_APPLY_REV : Int = 1\n'
    'let STATION_APPLY_ABI_MARKER : String = "stillfail-station-apply-abi=3;rev=1;"'
)
assert src.count(old) == 1, "expected single ABI=4 declaration"
p.write_text(src.replace(old, new, 1))
PY
      OLD_BIN="$T32/stillfail-updater-abi3"
      UPDATER_HOST_CC=1 bash "$OLD_ROOT/pion/updater/scripts/build.sh" "" "$OLD_BIN" >/dev/null
      OLD_HITS="$(grep -aoE 'stillfail-station-apply-abi=[0-9]+;rev=[0-9]+;' "$OLD_BIN" | sort -u)"
      [ "$OLD_HITS" = "stillfail-station-apply-abi=3;rev=1;" ] || { echo "FAIL 4n-12: unexpected old ABI marker: $OLD_HITS" >&2; exit 1; }
      mkdir -p "$T32/data/app/station" "$T32/data/run" "$T32/data/node/v24.22.1/bin" "$T32/data/node/v20.11.0/bin"
      make_fake_rescue "$T32/data"
      printf '0.1.100\n' > "$T32/data/app/VERSION"
      printf '24.22.1\n' > "$T32/data/app/NODE_VERSION"
      printf '#!/bin/sh\necho v24.22.1\n' > "$T32/data/node/v24.22.1/bin/node"
      printf '#!/bin/sh\necho v20.11.0\n' > "$T32/data/node/v20.11.0/bin/node"
      chmod +x "$T32/data/node/v24.22.1/bin/node" "$T32/data/node/v20.11.0/bin/node"
      ln -s "$T32/data/node/v24.22.1" "$T32/data/app/node"
      cp "$OLD_BIN" "$T32/data/app/station/stillfail-updater"
      cp "$OLD_BIN" "$T32/data/run/stillfail-apply"
      mkdir -p "$T32/src/stillfail/station"
      printf '0.1.101\n' > "$T32/src/stillfail/VERSION"
      printf '#!/bin/sh\nexit 0\n' > "$T32/src/stillfail/station/stillfail-station-pion"
      cp "$BIN" "$T32/src/stillfail/station/stillfail-updater"
      chmod +x "$T32/src/stillfail/station/stillfail-station-pion" "$T32/src/stillfail/station/stillfail-updater"
      tar -cf "$T32/release1.tar" -C "$T32/src" stillfail
      SHA12A="$(sa_sha256 "$T32/release1.tar")"
      make_host_update_meta "$T32/data" 1012
      start_fake_launcher "$T32/launcher.c" "$T32/data" "$T32/data/run" 9300 "ok"
      "$T32/data/run/stillfail-apply" station-apply \
        --data "$T32/data" --app "$T32/data/app" --archive "$T32/release1.tar" --sha256 "$SHA12A" \
        --channel stable --run 1012 --handoff-wait-ms 5000 --poll-ms 25 \
        --log "$T32/data/run/update.log" --write-exit
      sa_cleanup
      [ "$(cat "$T32/data/run/update.exit")" = "0" ]
      [ "$(cat "$T32/data/app/VERSION")" = "0.1.101" ]
      grep -q 'relaying to staged updater' "$T32/data/run/update.log" || { echo "FAIL 4n-12: abi=3 did not relay to abi=4" >&2; exit 1; }
      [ ! -e "$T32/data/app/NODE_VERSION" ] || { echo "FAIL 4n-12: NODE_VERSION leaked" >&2; exit 1; }
      [ -L "$T32/data/app/node" ] && [ -x "$T32/data/app/node/bin/node" ] || { echo "FAIL 4n-12: app/node lost on abi=3->4 upgrade #1" >&2; exit 1; }
      [ -x "$T32/data/node/v24.22.1/bin/node" ] || { echo "FAIL 4n-12: v24.22.1 pruned on abi=3->4 upgrade #1" >&2; exit 1; }
      [ ! -d "$T32/data/node/v20.11.0" ] || { echo "FAIL 4n-12: stale v20.11.0 not pruned on upgrade #1" >&2; exit 1; }
      # Second upgrade run by the newly installed abi=4 updater (no app/NODE_VERSION, stale v20.11.0 re-added).
      printf '0.1.102\n' > "$T32/src/stillfail/VERSION"
      tar -cf "$T32/release2.tar" -C "$T32/src" stillfail
      mkdir -p "$T32/data/node/v20.11.0/bin"
      printf '#!/bin/sh\necho v20.11.0\n' > "$T32/data/node/v20.11.0/bin/node"
      chmod +x "$T32/data/node/v20.11.0/bin/node"
      SHA12B="$(sa_sha256 "$T32/release2.tar")"
      make_host_update_meta "$T32/data" 1013
      start_fake_launcher "$T32/launcher.c" "$T32/data" "$T32/data/run" 9400 "ok"
      "$T32/data/app/station/stillfail-updater" station-apply \
        --data "$T32/data" --app "$T32/data/app" --archive "$T32/release2.tar" --sha256 "$SHA12B" \
        --channel stable --run 1013 --handoff-wait-ms 5000 --poll-ms 25 \
        --log "$T32/data/run/update2.log" --write-exit
      sa_cleanup
      [ "$(cat "$T32/data/run/update.exit")" = "0" ]
      [ "$(cat "$T32/data/app/VERSION")" = "0.1.102" ]
      ! grep -q 'relaying to staged updater' "$T32/data/run/update2.log" || { echo "FAIL 4n-12: abi=4->4 must not relay" >&2; exit 1; }
      [ -L "$T32/data/app/node" ] && [ -x "$T32/data/app/node/bin/node" ] || { echo "FAIL 4n-12: app/node lost on abi=4 upgrade #2" >&2; exit 1; }
      [ -x "$T32/data/node/v24.22.1/bin/node" ] || { echo "FAIL 4n-12: v24.22.1 pruned on abi=4 upgrade #2" >&2; exit 1; }
      [ ! -d "$T32/data/node/v20.11.0" ] || { echo "FAIL 4n-12: stale v20.11.0 not pruned on upgrade #2" >&2; exit 1; }
      sa_assert_clean "$T32/data"
      echo "E2E 4n-12 PASS: real abi=3->abi=4 relay preserves app/node and data/node/v* across both upgrades"
}

lane_ls_recover_and_sa_2e() {
  lane_ls_recover
  lane_sa_2e
}

start_lane() {
  local name="$1" fn="$2"
  local log="$work/lane_${name}.log"
  (
    set -Eeuo pipefail
    LANE_CUR_NAME="$name"
    trap 'rc=$?; case $- in *e*) echo "FAIL lane ${LANE_CUR_NAME} exited at line $LINENO (rc=$rc): $BASH_COMMAND" >&2 ;; esac' ERR
    "$fn"
  ) >"$log" 2>&1 &
  LANE_PIDS+=("$!")
  LANE_NAMES+=("$name")
  LANE_LOGS+=("$log")
}

start_lane nongui lane_nongui
if [ "$(uname -s)" = "Darwin" ] && [ "$(launchctl managername 2>/dev/null || true)" = "Aqua" ]; then
  start_lane mac_gui lane_mac_gui
fi
if [ "$(uname -s)" = "Linux" ] && [ -f "$ROOT/pion/app/linux/install.sh" ]; then
  start_lane linux_install lane_linux_install
fi
case "$(uname -s)" in
  Darwin)
    # Stagger 4n-2e's build.sh behind 4i'' so macos-26 runs 4 lanes max without a t=0 compile spike.
    start_lane ls_recover_and_sa_2e lane_ls_recover_and_sa_2e
    start_lane sa_main lane_sa_main
    ;;
  Linux)
    start_lane sa_2e lane_sa_2e
    start_lane sa_main lane_sa_main
    ;;
esac

failed_lanes=()
for i in "${!LANE_PIDS[@]}"; do
  rc=0
  wait "${LANE_PIDS[$i]}" || rc=$?
  if [ "$rc" -ne 0 ]; then
    failed_lanes+=("${LANE_NAMES[$i]}(rc=$rc)")
  fi
done
LANE_PIDS=()

for i in "${!LANE_NAMES[@]}"; do
  echo "--- [lane: ${LANE_NAMES[$i]}] ---"
  cat "${LANE_LOGS[$i]}"
done

if [ "${#failed_lanes[@]}" -gt 0 ]; then
  echo "FAIL: E2E lane(s) failed: ${failed_lanes[*]}" >&2
  exit 1
fi

echo "ALL pion/updater TESTS PASSED"
