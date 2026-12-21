#!/usr/bin/env bash
set -euo pipefail

# Strict verifier for Node `--test` runner output (used by server/check.sh and its self-test).
# Enforces:
#   - summary counts `tests`, `pass`, `fail`, `skipped` each appear exactly once
#   - optional `cancelled` / `todo` counts (if present) appear at most once and equal 0
#   - tests > 0 && pass == tests && fail == 0 && skipped == 0
#   - exact 3-engine 6-seed parity PBT pass line is present (no 2-engine fallback, no failure)
# Never relies on `! grep ...` under `set -e`.

if [[ $# -gt 1 ]]; then
  echo "usage: $0 [output-file|-]" >&2
  exit 2
fi

INPUT="${1:--}"
if [[ "$INPUT" != "-" && ! -f "$INPUT" ]]; then
  echo "verify_node_test_output: file not found: $INPUT" >&2
  exit 1
fi

parse_and_verify() {
  awk '
    {
      # Strip trailing CR and ANSI CSI escape sequences
      sub(/\r$/, "")
      gsub(/\033\[[0-9;]*[A-Za-z]/, "")
    }
    /^[[:space:]]*✔ 6-seed 3-engine parity: TS Directory, Miniflare HTTP, and Gleam\+PG17( \([0-9]+(\.[0-9]+)?ms\))?$/ {
      pbt_pass++
    }
    /^[[:space:]]*✖ 6-seed 3-engine parity: TS Directory, Miniflare HTTP, and Gleam\+PG17/ {
      pbt_fail++
    }
    /^(ℹ |# )(tests|pass|fail|cancelled|skipped|todo) / {
      line = $0
      sub(/^(ℹ |# )/, "", line)
      split(line, parts, / +/)
      key = parts[1]
      val = parts[2]
      if (length(parts) != 2 || val !~ /^[0-9]+$/) {
        bad_summary = bad_summary " malformed=" key ":" val
      } else {
        seen[key]++
        vals[key] = val + 0
      }
    }
    END {
      errs = ""
      if (bad_summary != "") {
        errs = errs bad_summary
      }
      req_keys[1] = "tests"
      req_keys[2] = "pass"
      req_keys[3] = "fail"
      req_keys[4] = "skipped"
      for (i = 1; i <= 4; i++) {
        k = req_keys[i]
        if (seen[k] != 1) {
          errs = errs " summary_" k "_count=" (seen[k] + 0)
        }
      }
      opt_keys[1] = "cancelled"
      opt_keys[2] = "todo"
      for (i = 1; i <= 2; i++) {
        k = opt_keys[i]
        if (seen[k] > 1) {
          errs = errs " summary_" k "_count=" seen[k]
        } else if (seen[k] == 1 && vals[k] != 0) {
          errs = errs " " k "=" vals[k]
        }
      }
      if (seen["tests"] == 1 && vals["tests"] <= 0) {
        errs = errs " tests_must_be_positive=" vals["tests"]
      }
      if (seen["tests"] == 1 && seen["pass"] == 1 && vals["pass"] != vals["tests"]) {
        errs = errs " pass_ne_tests=" vals["pass"] "/" vals["tests"]
      }
      if (seen["fail"] == 1 && vals["fail"] != 0) {
        errs = errs " fail=" vals["fail"]
      }
      if (seen["skipped"] == 1 && vals["skipped"] != 0) {
        errs = errs " skipped=" vals["skipped"]
      }
      if (pbt_fail > 0) {
        errs = errs " pbt_3engine_failed=" pbt_fail
      }
      if (pbt_pass != 1) {
        errs = errs " pbt_3engine_pass_count=" (pbt_pass + 0)
      }
      if (errs != "") {
        print "verify_node_test_output: FAILED:" errs > "/dev/stderr"
        exit 1
      }
      printf "VERIFY_NODE_TEST_OUTPUT_OK tests=%d pass=%d fail=%d skipped=%d\n", vals["tests"], vals["pass"], vals["fail"], vals["skipped"]
      exit 0
    }
  '
}

if [[ "$INPUT" == "-" ]]; then
  parse_and_verify
else
  parse_and_verify < "$INPUT"
fi
