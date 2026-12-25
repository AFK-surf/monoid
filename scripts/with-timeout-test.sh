#!/bin/bash
# scripts/with-timeout.sh: a command that ends in time gives its own status, its output as it was; one that does not is
# stopped at its limit, with what it started, and says 124; an end time already gone runs nothing.
set -u
w=$(cd "$(dirname "$0")" && pwd)/with-timeout.sh
t=$(mktemp -d)
trap 'rm -rf "$t"' EXIT
fail() { echo "with-timeout-test: $*" >&2; exit 1; }

out=$(bash "$w" 5 sh -c 'echo said; exit 0') || fail "a command that ended at once: exit $?"
[ "$out" = said ] || fail "its output: '$out'"
# (and says nothing of its own: the limit's watcher stopped quietly, however soon the command ended)
for _ in 1 2 3 4 5 6 7 8 9 10; do
  err=$(bash "$w" 5 true 2>&1) || fail "true: exit $?"
  [ -z "$err" ] || fail "a command that ended in time, said: $err"
done
bash "$w" 5 sh -c 'exit 7'
[ $? = 7 ] || fail "a command's own status was not passed on"
bash "$w" "@$(( $(date +%s) + 5 ))" true || fail "an end time 5 s on: exit $?"

# (stopped at its limit, its child (a sleep of its own) and grandchild with it, not at the command's own end)
t0=$(date +%s)
bash "$w" 2 sh -c "sleep 30 & echo \$! > '$t/child'; sh -c 'echo \$\$ > \"$t/grandchild\"; sleep 30' & sleep 30"
code=$?
took=$(( $(date +%s) - t0 ))
[ $code = 124 ] || fail "out of time: exit $code, not 124"
[ $took -ge 2 ] && [ $took -le 10 ] || fail "out of time after $took s, its limit 2"
for f in child grandchild; do
  p=$(cat "$t/$f")
  ! kill -0 "$p" 2>/dev/null || fail "its $f ($p) still running"
done

# (one that will not end on TERM is killed)
t0=$(date +%s)
bash "$w" 1 bash -c 'trap "" TERM; sleep 30'
code=$?
took=$(( $(date +%s) - t0 ))
[ $code = 124 ] || fail "deaf to TERM: exit $code"
[ $took -le 12 ] || fail "deaf to TERM: stopped after $took s"

# (an end gone by: nothing run)
bash "$w" "@$(( $(date +%s) - 1 ))" touch "$t/ran" 2>/dev/null
[ $? = 124 ] || fail "an end gone by: not 124"
[ ! -e "$t/ran" ] || fail "an end gone by: the command ran"

# (a command that ends in time leaves nothing of the limit's running)
bash "$w" 37 true
! pgrep -fx "sleep 37" > /dev/null || fail "its sleep left running"

# (Windows Git Bash mode: never touches mkfifo, which can deadlock in MSYS2/Cygwin fhandler_fifo)
mkdir -p "$t/winbin"
cat > "$t/winbin/mkfifo" <<EOF
#!/bin/sh
: > "$t/mkfifo_called"
exit 1
EOF
chmod +x "$t/winbin/mkfifo"
out=$(PATH="$t/winbin:$PATH" WITH_TIMEOUT_WIN=1 bash "$w" 5 sh -c 'echo win-ok' 2>"$t/win.err") || fail "win fast path: exit $?"
[ "$out" = win-ok ] || fail "win fast path output: '$out'"
[ ! -s "$t/win.err" ] || fail "win fast path stderr: $(cat "$t/win.err")"
[ ! -e "$t/mkfifo_called" ] || fail "win mode must not call mkfifo"
WITH_TIMEOUT_WIN=1 bash "$w" 38 true || fail "win fast true: exit $?"
! pgrep -fx "sleep 38" > /dev/null || fail "win mode left sleep 38 running"

# (Windows Git Bash mode: stops the process tree via taskkill /T then /F /T with MSYS_NO_PATHCONV=1)
cat > "$t/winbin/taskkill" <<EOF
#!/bin/sh
printf 'MSYS_NO_PATHCONV=%s %s\n' "\${MSYS_NO_PATHCONV:-}" "\$*" >> "$t/taskkill.log"
exit 0
EOF
chmod +x "$t/winbin/taskkill"
t0=$(date +%s)
err=$(WITH_TIMEOUT_WIN=1 TASKKILL_BIN="$t/winbin/taskkill" bash "$w" 1 sh -c "sleep 30 & echo \$! > '$t/wchild'; sleep 30" 2>&1)
code=$?
took=$(( $(date +%s) - t0 ))
[ $code = 124 ] || fail "win timeout: exit $code, not 124"
[ $took -ge 1 ] && [ $took -le 12 ] || fail "win timeout took $took s"
case "$err" in
  *"with-timeout.sh: sh still running after 1 s: stopped"*) ;;
  *) fail "win timeout stderr missing stop line: $err" ;;
esac
grep -qE '^MSYS_NO_PATHCONV=1 /T /PID [0-9]+$' "$t/taskkill.log" || fail "missing soft taskkill: $(cat "$t/taskkill.log" 2>/dev/null)"
grep -qE '^MSYS_NO_PATHCONV=1 /F /T /PID [0-9]+$' "$t/taskkill.log" || fail "missing force taskkill: $(cat "$t/taskkill.log" 2>/dev/null)"
wp=$(cat "$t/wchild")
! kill -0 "$wp" 2>/dev/null || fail "win child ($wp) still running"

echo "with-timeout-test: ok"
