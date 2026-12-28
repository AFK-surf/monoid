#!/usr/bin/env bash
set -euo pipefail
bin="${1:?launcher}"
if [[ $OSTYPE == linux* ]]; then
  exec bash pion/launcher/scripts/isolated.sh node pion/launcher/tests/no_node_self_heal.mjs "$bin"
elif [[ $OSTYPE == darwin* && ${CI_RUNNER_ENVIRONMENT:-} == github-hosted ]]; then
  exec node pion/launcher/tests/no_node_self_heal.mjs "$bin"
else
  echo 'Use a private Linux PID namespace or a hosted Mac runner.' >&2
  exit 1
fi
