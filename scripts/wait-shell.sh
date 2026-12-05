#!/usr/bin/env bash
# Pre-waiter for pion-station.yml and pion-station-main.yml: waits for same-SHA
# pipeline.yml (and on main, main-natives-linux.yml) native builds of the given
# <part>:<target> specs before downstream test/build jobs fan out.
#
# Usage: bash scripts/wait-shell.sh <part:target>...
# Expects JOB_END, GITHUB_REPOSITORY, GITHUB_REF, GITHUB_SHA, and GH_TOKEN.
#
# On reaching JOB_END - reserve, hands off cleanly (exit 0) ONLY when at least
# one upstream builder for a still-missing target is actively `in_progress` (or
# `completed success` awaiting release propagation). If upstream runs are still
# queued, cancelled, or failed with no active builder, fails fast (exit 1) so
# downstream jobs do not fan out to burn runner minutes on a guaranteed failure.
set -euo pipefail

if [ "$#" -eq 0 ]; then
  echo "usage: wait-shell.sh <part:target>..." >&2
  exit 2
fi
: "${JOB_END:?JOB_END must be set}"

poll_sleep="${WAIT_SHELL_POLL_SLEEP:-15}"
no_run_grace="${WAIT_SHELL_NO_RUN_GRACE:-25}"
reserve="${WAIT_SHELL_RESERVE:-10}"
for val in "$poll_sleep" "$no_run_grace" "$reserve"; do
  if ! [[ "$val" =~ ^[0-9]+$ ]]; then
    echo "wait-shell: invalid numeric setting: $val" >&2
    exit 2
  fi
done

deadline=$(( JOB_END - reserve ))
api() { gh api "repos/$GITHUB_REPOSITORY/$1" --jq "$2"; }

slot_of() {
  case "$1" in
    shell-station) echo "shell" ;;
    mesh) echo "mesh" ;;
    rescue) echo "rescue" ;;
    *) echo "other" ;;
  esac
}

pipe_job_state() {
  local json="$1" part="$2" target="$3" slot
  slot="$(slot_of "$part")"
  printf '%s' "$json" | jq -r \
    --arg a "natives-build ($target · $slot)" \
    --arg b "natives-build ($target)" \
    '[.jobs[]? | select(.name == $a or .name == $b) | "\(.status) \(.conclusion // "")"]
     | (map(select(. == "completed success"))[0]
        // map(select(startswith("completed ") and . != "completed skipped"))[0]
        // map(select(startswith("in_progress ")))[0]
        // .[0] // empty)' 2>/dev/null || true
}

main_pub_job_state() {
  local json="$1" part="$2" target="$3" slot
  slot="$(slot_of "$part")"
  printf '%s' "$json" | jq -r \
    --arg a "publish ($target · $slot)" \
    '[.jobs[]? | select(.name == $a) | "\(.status) \(.conclusion // "")"]
     | (map(select(. == "completed success"))[0]
        // map(select(startswith("completed ") and . != "completed skipped"))[0]
        // map(select(startswith("in_progress ")))[0]
        // .[0] // empty)' 2>/dev/null || true
}

if ! missing="$(node scripts/native.ts missing "$@")"; then
  echo "warning: initial native.ts missing failed; watching all requested targets"
  missing="$(printf '%s\n' "$@")"
fi
if [ -z "$missing" ]; then
  echo "all watched native targets already published"
  exit 0
fi

remaining=()
for spec in $missing; do
  remaining+=("$spec")
done
echo "waiting for same-SHA native targets: ${remaining[*]}"

t0=$SECONDS
tick=0
pipe_run=""
pipe_status=""
pipe_conclusion=""
mn_run=""
mn_status=""
mn_conclusion=""
any_building=0
settled_ok=0
settled_bad=0

while :; do
  if [ "$GITHUB_REF" = refs/heads/main ] && [ "$tick" -gt 0 ]; then
    if missing_now="$(node scripts/native.ts missing "${remaining[@]}")"; then
      if [ -z "$missing_now" ]; then
        echo "(all watched native targets published after $((SECONDS - t0)) s)"
        exit 0
      fi
      filtered=()
      for spec in "${remaining[@]}"; do
        if printf '%s\n' "$missing_now" | grep -qx "$spec"; then
          filtered+=("$spec")
        else
          settled_ok=$((settled_ok + 1))
        fi
      done
      if [ "${#filtered[@]}" -eq 0 ]; then
        echo "(all watched native targets published after $((SECONDS - t0)) s)"
        exit 0
      fi
      remaining=("${filtered[@]}")
    fi
  fi

  now=$(date +%s)
  if [ "$now" -ge "$deadline" ]; then
    break
  fi

  # Refresh pipeline.yml run metadata (re-queried if not yet found or still active).
  if [ -z "$pipe_run" ] || [ "$pipe_status" != completed ]; then
    pipe_info="$(api "actions/workflows/pipeline.yml/runs?head_sha=$GITHUB_SHA&per_page=1" \
      '.workflow_runs[0] | "\(.id // "") \(.status // "") \(.conclusion // "")"' 2>/dev/null || true)"
    read -r p_id p_st p_con <<< "$pipe_info"
    if [ -n "${p_id:-}" ]; then
      pipe_run="$p_id"
      pipe_status="${p_st:-}"
      pipe_conclusion="${p_con:-}"
    fi
  fi

  pipe_jobs_json=""
  natives_state=""
  if [ -n "$pipe_run" ]; then
    pipe_jobs_json="$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$pipe_run/jobs?per_page=100" 2>/dev/null || true)"
    natives_state="$(printf '%s' "$pipe_jobs_json" | jq -r '[.jobs[]? | select(.name == "natives") | "\(.status) \(.conclusion // "")"][0] // empty' 2>/dev/null || true)"
  fi

  if [ "$GITHUB_REF" = refs/heads/main ]; then
    if [ -z "$mn_run" ] || [ "$mn_status" != completed ]; then
      mn_info="$(api "actions/workflows/main-natives-linux.yml/runs?head_sha=$GITHUB_SHA&per_page=1" \
        '.workflow_runs[0] | "\(.id // "") \(.status // "") \(.conclusion // "")"' 2>/dev/null || true)"
      read -r m_id m_st m_con <<< "$mn_info"
      if [ -n "${m_id:-}" ]; then
        mn_run="$m_id"
        mn_status="${m_st:-}"
        mn_conclusion="${m_con:-}"
      fi
    fi

    mn_jobs_json=""
    if [ -n "$mn_run" ]; then
      mn_jobs_json="$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$mn_run/jobs?per_page=100" 2>/dev/null || true)"
    fi

    if [ -z "$pipe_run" ] && [ -z "$mn_run" ] && [ $((SECONDS - t0)) -ge "$no_run_grace" ]; then
      echo "no same-SHA pipeline or main-natives-linux run found after $((SECONDS - t0)) s (e.g. workflow_dispatch); continuing"
      exit 0
    fi

    any_building=0
    any_pending=0
    for spec in "${remaining[@]}"; do
      part="${spec%%:*}"
      target="${spec#*:}"
      pst=""
      mst=""
      [ -n "$pipe_jobs_json" ] && pst="$(pipe_job_state "$pipe_jobs_json" "$part" "$target")"
      [ -n "$mn_jobs_json" ] && mst="$(main_pub_job_state "$mn_jobs_json" "$part" "$target")"
      case "$pst" in
        "in_progress "*|"completed success") any_building=1; any_pending=1 ;;
      esac
      case "$mst" in
        "in_progress "*|"completed success") any_building=1; any_pending=1 ;;
      esac
      # Check whether either workflow still has a pending/uncompleted chance to build this spec.
      pipe_alive=0
      if [ -n "$pipe_run" ] && [ "$pipe_status" != completed ]; then
        case "$pst" in
          completed*) ;;
          *)
            case "$natives_state" in
              completed*) ;;
              *) pipe_alive=1 ;;
            esac ;;
        esac
      fi
      mn_alive=0
      if [ -n "$mn_run" ] && [ "$mn_status" != completed ]; then
        case "$mst" in
          completed*) ;;
          *) mn_alive=1 ;;
        esac
      elif [ -z "$mn_run" ] && [ $((SECONDS - t0)) -lt "$no_run_grace" ]; then
        mn_alive=1
      fi
      if [ "$pipe_alive" -eq 1 ] || [ "$mn_alive" -eq 1 ]; then
        any_pending=1
      fi
    done

    if [ "$any_pending" -eq 0 ]; then
      # Both pipeline and main-natives-linux settled without leaving any active/queued builder.
      # Re-check GraphQL once in case the release upload landed right as the job finished.
      if missing_final="$(node scripts/native.ts missing "${remaining[@]}")" && [ -z "$missing_final" ]; then
        echo "(all watched native targets published after $((SECONDS - t0)) s)"
        exit 0
      fi
      echo "::error::same-SHA builders finished without publishing ${remaining[*]} (pipeline=${pipe_run:-none}:${pipe_status:-none}/${pipe_conclusion:-none}, main-natives-linux=${mn_run:-none}:${mn_status:-none}/${mn_conclusion:-none})"
      exit 1
    fi
  else
    # PR branch: wait for same-SHA pipeline.yml natives-build receipt artifacts.
    if [ -n "$pipe_run" ]; then
      any_non_queued=0
      any_building=0
      for spec in "${remaining[@]}"; do
        part="${spec%%:*}"
        target="${spec#*:}"
        pst="$(pipe_job_state "$pipe_jobs_json" "$part" "$target")"
        case "$pst" in
          "in_progress "*|completed*) any_non_queued=1 ;;
        esac
      done
      arts_json=""
      if [ "$any_non_queued" -eq 1 ]; then
        arts_json="$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$pipe_run/artifacts?per_page=100" 2>/dev/null || true)"
      fi
      next_remaining=()
      for spec in "${remaining[@]}"; do
        part="${spec%%:*}"
        target="${spec#*:}"
        slot="$(slot_of "$part")"
        pst="$(pipe_job_state "$pipe_jobs_json" "$part" "$target")"
        art=""
        if [ -n "$arts_json" ]; then
          if [ "$part" = shell-station ]; then
            art="$(printf '%s' "$arts_json" | jq -r \
              --arg a "natives-$target-$slot-$GITHUB_SHA" \
              '[.artifacts[]? | select((.expired | not) and .name == $a) | .name][0] // empty' 2>/dev/null || true)"
          else
            art="$(printf '%s' "$arts_json" | jq -r \
              --arg a "natives-$target-$slot-$GITHUB_SHA" \
              --arg b "natives-$target-$GITHUB_SHA" \
              '[.artifacts[]? | select((.expired | not) and (.name == $a or .name == $b)) | .name][0] // empty' 2>/dev/null || true)"
          fi
        fi
        if [ -n "$art" ] || [ "$pst" = "completed success" ]; then
          settled_ok=$((settled_ok + 1))
          continue
        fi
        case "$pst" in
          completed*)
            echo "::warning::same-SHA pipeline $spec ended '$pst' (run $pipe_run); dropping from pre-wait"
            settled_bad=$((settled_bad + 1)) ;;
          "in_progress "*)
            any_building=1
            next_remaining+=("$spec") ;;
          *)
            if [ "$pipe_status" = completed ]; then
              echo "::warning::same-SHA pipeline run $pipe_run ended '$pipe_status $pipe_conclusion' without building $spec; dropping from pre-wait"
              settled_bad=$((settled_bad + 1))
            else
              case "$natives_state" in
                completed*)
                  echo "pipeline natives ended '$natives_state' with $spec unplanned (run $pipe_run); dropping from pre-wait"
                  settled_bad=$((settled_bad + 1)) ;;
                *)
                  next_remaining+=("$spec") ;;
              esac
            fi ;;
        esac
      done
      if [ "${#next_remaining[@]}" -eq 0 ]; then
        if [ "$settled_bad" -gt 0 ] && [ "$settled_ok" -eq 0 ]; then
          echo "::error::same-SHA pipeline failed/cancelled/skipped all watched native targets (run $pipe_run); failing fast instead of fanning out doomed downstream jobs"
          exit 1
        fi
        echo "(all watched native targets settled after $((SECONDS - t0)) s: run $pipe_run)"
        exit 0
      fi
      remaining=("${next_remaining[@]}")
    elif [ $((SECONDS - t0)) -ge "$no_run_grace" ]; then
      echo "no same-SHA pipeline run found after $((SECONDS - t0)) s (e.g. workflow_dispatch); continuing"
      exit 0
    fi
  fi

  tick=$((tick + 1))
  rem=$(( deadline - $(date +%s) ))
  if [ "$rem" -le 0 ]; then
    break
  fi
  [ "$rem" -gt "$poll_sleep" ] && rem=$poll_sleep
  sleep "$rem"
done

# Final publication check on main before deciding whether to hand off or fail fast.
if [ "$GITHUB_REF" = refs/heads/main ]; then
  if missing_final="$(node scripts/native.ts missing "${remaining[@]}")" && [ -z "$missing_final" ]; then
    echo "(all watched native targets published after $((SECONDS - t0)) s)"
    exit 0
  fi
fi

if [ "$any_building" -eq 1 ]; then
  echo "wait-shell reached job budget while upstream build is in_progress; handing off cleanly to downstream jobs"
  exit 0
fi

echo "::error::wait-shell reached job budget with no active builder for: ${remaining[*]} (pipeline=${pipe_run:-none}:${pipe_status:-none}/${pipe_conclusion:-none}, main-natives-linux=${mn_run:-none}:${mn_status:-none}/${mn_conclusion:-none}); failing fast instead of fanning out doomed downstream jobs"
exit 1
