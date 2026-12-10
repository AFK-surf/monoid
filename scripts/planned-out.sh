#!/bin/sh
# Main's pipeline, in `done`: every part the plan said changed went out, or the run fails (a job skipped where it should
# have run went unnoticed for a day: the API, 2026-10-04 to 05). Skipped is right only for a part the plan left alone.
#
#   sh scripts/planned-out.sh <part> <planned: true|false> <result: success|failure|cancelled|skipped> ...
set -eu
missed=""
while [ $# -ge 3 ]; do
  [ "$2" = true ] && [ "$3" = skipped ] && missed="$missed $1"
  shift 3
done
if [ $# -ne 0 ]; then echo "planned-out.sh: arguments come in threes: <part> <planned> <result>" >&2; exit 2; fi
if [ -n "$missed" ]; then echo "::error::changed, planned, and not released:$missed"; exit 1; fi
echo "every planned part went out"
