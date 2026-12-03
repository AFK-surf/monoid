#!/bin/sh
# The entrypoint of still.fail's station container (Dockerfile beside it): installs the station on the first start and
# runs it, starting it again whenever it ends (a restart the installer asks for, a crash), until the container stops.
#   <token> [<lock>] [rig:<person>]   what 「添加 station」 gives install.sh: used only while the station has joined no
#                                     workspace, so the same `docker run` line starts the container again unchanged
#   STILLFAIL_ORIGIN                  the cloud, https://app.still.fail unless said (another product's, a self-hosted one)
#   STILLFAIL_CHANNEL=beta            the test channel's release, on the first install
#   STILLFAIL_LANG=en                 the installer's words (zh unless said)
# The release, the station's data and the agents' homes are all in the volume ($HOME): the installer puts the release in
# ~/.stillfail/app, and from then on the station updates itself there (cloud/src/install.ts, STILLFAIL_CONTAINER).
set -eu
export STILLFAIL_CONTAINER=1
export STILLFAIL_CONTAINER_ROLLBACK=1
origin=${STILLFAIL_ORIGIN:-https://app.still.fail}
data=${STILLFAIL_DATA:-$HOME/.stillfail}
log="$data/stillfail.log"
say() { printf 'stillfail-container: %s\n' "$*" >&2; }

# A volume made root's (a bind mount of a directory docker made): nothing could be written in it.
if [ ! -w "$HOME" ]; then
  say "$HOME is not writable by $(id -un) (uid $(id -u)): give it to that uid, e.g. sudo chown -R $(id -u):$(id -g) <the host directory>"
  exit 1
fi

# The installer from the cloud, as the machine's own command does it: the release for this machine, its Node, joining.
install() {
  mkdir -p "$data"
  case "${STILLFAIL_LANG:-zh}" in en) lang=en ;; *) lang=zh ;; esac
  curl -fsSL --retry 5 --retry-all-errors "$origin/install.sh?lang=$lang" -o "$data/install.sh.part"
  mv "$data/install.sh.part" "$data/install.sh"
  STILLFAIL_DATA="$data" sh "$data/install.sh" "$@"
  rm -f "$data/install.sh"
}

rollback_app_old() {
  [ -d "$data/app.old" ] || return 1
  rm -rf "$data/app.failed"
  if [ -e "$data/app" ]; then
    mv "$data/app" "$data/app.failed" || return 1
  fi
  if mv "$data/app.old" "$data/app"; then
    rm -rf "$data/app.failed" "$data/run/rollback-pending"
    return 0
  fi
  [ -e "$data/app.failed" ] && mv "$data/app.failed" "$data/app" 2>/dev/null || true
  return 1
}

joined() { [ -f "$data/mesh/cloud.json" ]; }
if [ -f "$data/uninstalled" ]; then
  say "the station here was uninstalled (stillfail uninstall); its data is kept in the volume. Remove $data/uninstalled to install it again"
  exit 0
fi
if ! joined; then
  if [ $# -eq 0 ]; then
    say "this station has joined no workspace yet: give the token from 「添加 station」 in still.fail as the container's argument"
    say "  docker run -d --name stillfail --restart unless-stopped -v stillfail:/home/stillfail <image> <token>"
    exit 2
  fi
  install "$@"
elif [ ! -x "$data/app/bin/stillfail" ] && [ ! -d "$data/app.old" ] && [ ! -d "$data/run/install.lock" ]; then
  # Joined, its release gone (a volume restored without it): installed again, the same station.
  install
fi

# The station's output goes to its log in the data, as the installer's services write it (the station cuts it in place);
# what is added to it is shown on the container's own output too, for docker logs.
touch "$log"
tail -n 0 -F "$log" 2>/dev/null &
tailer=$!

station=""
rescue_sup=""
stopping=""
trial_lock_held=""
release_trial_lock() {
  if [ -n "$trial_lock_held" ]; then
    [ "$(cat "$data/run/install.lock/pid" 2>/dev/null || true)" = "$$" ] && rm -rf "$data/run/install.lock"
    trial_lock_held=""
  fi
}
stop() {
  stopping=yes
  [ -z "$station" ] || kill -TERM "$station" 2>/dev/null || true
  [ -z "$rescue_sup" ] || kill -TERM "$rescue_sup" 2>/dev/null || true
}
trap stop TERM INT HUP

# Independent rescue supervisor: runs alongside the main station loop and NEVER waits on run/install.lock,
# so a wedged install or broken <data>/app/ never takes down out-of-band rescue. If a newly upgraded rescue
# binary exits twice in a row before 60 s (even pre-main), automatically rolls prev back to current.
rescue_loop() {
  r_dir="$data/rescue"
  r_cur="$r_dir/bin/current/stillfail-rescue"
  r_prev="$r_dir/bin/prev/stillfail-rescue"
  r_log="$r_dir/rescue.log"
  r_short=0
  r_child=""
  r_stop=""
  trap 'r_stop=yes; [ -z "$r_child" ] || kill -TERM "$r_child" 2>/dev/null || true' TERM INT HUP
  while [ -z "$r_stop" ]; do
    if [ ! -x "$r_cur" ]; then
      sleep 5
      continue
    fi
    mkdir -p "$r_dir"
    r_started=$(date +%s)
    MALLOC_ARENA_MAX=2 STILLFAIL_DATA="$data" "$r_cur" run --data "$data" >> "$r_log" 2>&1 &
    r_child=$!
    while kill -0 "$r_child" 2>/dev/null; do wait "$r_child" 2>/dev/null || true; done
    r_child=""
    [ -z "$r_stop" ] || break
    r_elapsed=$(($(date +%s) - r_started))
    if [ "$r_elapsed" -lt 60 ]; then
      r_short=$((r_short + 1))
      r_cur_ver=$(tr -d ' \r\n' < "$r_dir/VERSION" 2>/dev/null || true)
      r_pending=$(sed -n 's/.*"pendingVersion"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$r_dir/state.json" 2>/dev/null | head -1 || true)
      if [ "$r_short" -ge 2 ] && [ -n "$r_cur_ver" ] && [ "$r_pending" = "$r_cur_ver" ] && [ -x "$r_prev" ] && "$r_prev" --self-check >/dev/null 2>&1; then
        say "stillfail-rescue pending upgrade $r_cur_ver exited twice within 60s; rolling back prev -> current"
        mv "$r_cur" "$r_cur.failed" 2>/dev/null || true
        if mv "$r_prev" "$r_cur"; then
          rm -f "$r_cur.failed"
          [ ! -f "$r_dir/bin/prev/VERSION" ] || cp "$r_dir/bin/prev/VERSION" "$r_dir/VERSION" 2>/dev/null || true
          r_stable=$(sed -n 's/.*"stableVersion"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$r_dir/state.json" 2>/dev/null | head -1 || true)
          r_now_ms=$(($(date +%s) * 1000))
          if [ -n "$r_stable" ]; then
            printf '{"stableVersion":"%s","consecutiveShortBoots":0,"lastBootMs":%s,"blockedVersion":"%s","lastRollbackMs":%s}\n' \
              "$r_stable" "$r_now_ms" "$r_cur_ver" "$r_now_ms" > "$r_dir/state.json.tmp" && mv "$r_dir/state.json.tmp" "$r_dir/state.json" || true
          else
            printf '{"consecutiveShortBoots":0,"lastBootMs":%s,"blockedVersion":"%s","lastRollbackMs":%s}\n' \
              "$r_now_ms" "$r_cur_ver" "$r_now_ms" > "$r_dir/state.json.tmp" && mv "$r_dir/state.json.tmp" "$r_dir/state.json" || true
          fi
          chmod 600 "$r_dir/state.json" 2>/dev/null || true
          r_short=0
        else
          [ -f "$r_cur.failed" ] && mv "$r_cur.failed" "$r_cur" 2>/dev/null || true
        fi
      fi
      sleep 3
    else
      r_short=0
      sleep 3
    fi
  done
}
if [ -z "${STILLFAIL_NO_RESCUE:-}" ]; then
  rescue_loop &
  rescue_sup=$!
fi

# An install under way (the station updating itself while it could not hand over): its lock is held until the new
# release is in place, so the station is started again only once it is let go of (or a stale lock is reclaimed).
lock_boot_id() {
  if [ -r /proc/sys/kernel/random/boot_id ]; then
    tr -d ' \r\n' < /proc/sys/kernel/random/boot_id 2>/dev/null || true
  fi
}
lock_proc_sig() {
  ps -o lstart=,command= -p "$1" 2>/dev/null | tr '\n' ' ' | sed 's/^ *//;s/ *$//' || true
}
lock_mtime() {
  stat -c %Y "$1" 2>/dev/null || stat -f %m "$1" 2>/dev/null || true
}
cur_boot=$(lock_boot_id)
lock_is_stale() {
  lock="$data/run/install.lock"
  [ -d "$lock" ] || return 1
  holder=$(cat "$lock/pid" 2>/dev/null || true)
  if [ -z "$holder" ]; then
    lmt=$(lock_mtime "$lock")
    now_s=$(date +%s 2>/dev/null || true)
    [ -n "$lmt" ] && [ -n "$now_s" ] && [ $((now_s - lmt)) -ge 30 ] && return 0
    return 1
  fi
  # PID 1 (or our own PID) left behind by a SIGKILL'd previous container run before we hold trial_lock_held.
  if [ "$holder" = "$$" ] && [ -z "$trial_lock_held" ]; then
    return 0
  fi
  stale=""
  if ! kill -0 "$holder" 2>/dev/null; then
    stale=1
  elif [ -f "$lock/meta" ]; then
    h_boot=$(sed -n '1p' "$lock/meta" 2>/dev/null || true)
    h_sig=$(sed -n '2p' "$lock/meta" 2>/dev/null || true)
    if [ -n "$h_boot" ] && [ -n "$cur_boot" ] && [ "$h_boot" != "$cur_boot" ]; then
      stale=1
    elif [ -n "$h_sig" ]; then
      cur_sig=$(lock_proc_sig "$holder")
      if [ -n "$cur_sig" ] && [ "$cur_sig" != "$h_sig" ]; then
        stale=1
      fi
    fi
  fi
  if [ -n "$stale" ]; then
    next_h=$(cat "$lock/next_pid" 2>/dev/null || true)
    cur_h=$(cat "$lock/pid" 2>/dev/null || true)
    if [ -n "$next_h" ] && [ "$next_h" != "$holder" ] && { [ -z "${h_boot:-}" ] || [ -z "$cur_boot" ] || [ "$h_boot" = "$cur_boot" ]; } && kill -0 "$next_h" 2>/dev/null; then
      return 1
    elif [ -n "$cur_h" ] && [ "$cur_h" != "$holder" ]; then
      return 1
    fi
    return 0
  fi
  return 1
}
install_done() {
  lock="$data/run/install.lock"
  waited=0
  while [ -d "$lock" ] && [ -z "$stopping" ]; do
    if lock_is_stale; then
      rm -rf "$lock"
      break
    fi
    [ "$waited" -lt 600 ] || break
    sleep 1
    waited=$((waited + 1))
  done
}
acquire_trial_lock() {
  lock="$data/run/install.lock"
  mkdir -p "$data/run"
  t_waited=0
  while [ -z "$stopping" ]; do
    if mkdir "$lock" 2>/dev/null; then
      printf '%s\n%s\n' "$cur_boot" "$(lock_proc_sig "$$")" > "$lock/meta.tmp" && mv "$lock/meta.tmp" "$lock/meta"
      printf '%s\n' "$$" > "$lock/pid.tmp" && mv "$lock/pid.tmp" "$lock/pid"
      trial_lock_held=yes
      return 0
    fi
    if lock_is_stale; then
      rm -rf "$lock"
      continue
    fi
    [ "$t_waited" -lt 600 ] || return 1
    sleep 1
    t_waited=$((t_waited + 1))
  done
  return 1
}

# Read a numeric field from station.json (written by the launcher only after the station takes over).
said_field() {
  [ -f "$data/run/station.json" ] || return 0
  sed -n "s/.*\"$1\"[[:space:]]*:[[:space:]]*\([0-9]*\).*/\1/p" "$data/run/station.json" 2>/dev/null | head -n 1 || true
}

prune_unused_node() {
  if [ -f "$data/app/NODE_VERSION" ]; then
    keep_node="v$(tr -d ' \t\r\n' < "$data/app/NODE_VERSION" 2>/dev/null || true)"
    for nd in "$data/node"/*; do
      [ -d "$nd" ] || continue
      [ "$(basename "$nd")" = "$keep_node" ] || rm -rf "$nd"
    done
  else
    rm -rf "$data/node"
  fi
}

while [ -z "$stopping" ]; do
  install_done
  [ -z "$stopping" ] || break
  pending_prev=""
  have_rollback=""
  if [ -d "$data/app.old" ]; then
    # Hold run/install.lock for the entire trial window so no concurrent installer can overwrite $data/app
    # or $data/app.old until this trial either commits or rolls back (reclaiming stale locks on boot).
    if ! acquire_trial_lock; then
      [ -z "$stopping" ] || break
      sleep 1
      continue
    fi
    if [ -d "$data/app.old" ]; then
      have_rollback=yes
      if [ -f "$data/run/rollback-pending" ]; then
        pending_prev=$(tr -d ' \t\r\n' < "$data/run/rollback-pending" 2>/dev/null || true)
      else
        pending_prev=$(said_field startedAt)
      fi
    else
      release_trial_lock
    fi
  fi
  if [ ! -x "$data/app/bin/stillfail" ]; then
    if [ -f "$data/uninstalled" ]; then
      release_trial_lock
      say "the station was uninstalled; its data is kept in the volume"
      break
    fi
    if [ -x "$data/app.old/bin/stillfail" ] && rollback_app_old; then
      release_trial_lock
      say "new station binary missing; rolled back to previous release"
      continue
    fi
    release_trial_lock
    say "no release in $data/app; installing it again"
    install || { sleep 10; continue; }
  fi
  started=$(date +%s)
  # (its data named, as the installer is told it: never what bin/stillfail makes of the path it is called by)
  STILLFAIL_DATA="$data" "$data/app/bin/stillfail" start >> "$log" 2>&1 &
  station=$!
  if [ -n "$have_rollback" ]; then
    start_ok=""
    wait_s="${STILLFAIL_START_WAIT:-150}"
    waited_s=0
    while [ "$waited_s" -lt "$wait_s" ] && [ -z "$stopping" ]; do
      cur_started=$(said_field startedAt)
      cur_pid=$(said_field pid)
      if [ -n "$cur_started" ] && [ "$cur_started" != "$pending_prev" ] && [ -n "$cur_pid" ] && kill -0 "$cur_pid" 2>/dev/null; then
        start_ok=yes
        break
      fi
      kill -0 "$station" 2>/dev/null || break
      sleep 1
      waited_s=$((waited_s + 1))
    done
    if [ -n "$start_ok" ]; then
      rm -rf "$data/app.old" "$data/app.before-replace" "$data/run/rollback-pending"
      prune_unused_node
      release_trial_lock
    elif [ -z "$stopping" ]; then
      if kill -0 "$station" 2>/dev/null; then
        kill "$station" 2>/dev/null || true
        for _ in 1 2 3 4 5; do kill -0 "$station" 2>/dev/null || break; sleep 1; done
        kill -9 "$station" 2>/dev/null || true
      fi
      wait "$station" 2>/dev/null || true
      station=""
      if rollback_app_old; then
        release_trial_lock
        say "new station failed to start; rolled back to previous release"
        continue
      else
        release_trial_lock
        say "new station failed to start and rollback of $data/app.old failed"
      fi
    else
      release_trial_lock
    fi
  fi
  # (wait returns at a signal too: waited for again until the station has ended)
  while [ -n "$station" ] && kill -0 "$station" 2>/dev/null; do wait "$station" 2>/dev/null || true; done
  station=""
  [ -z "$stopping" ] || break
  # Ended at once, again and again: not started faster than every 10 s.
  [ $(($(date +%s) - started)) -ge 10 ] || sleep 10
done
release_trial_lock
[ -z "$rescue_sup" ] || { kill -TERM "$rescue_sup" 2>/dev/null || true; wait "$rescue_sup" 2>/dev/null || true; }
kill "$tailer" 2>/dev/null || true
