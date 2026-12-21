#!/usr/bin/env bash
set -euo pipefail
exec bash pion/launcher/scripts/isolated.sh node pion/launcher/tests/no_node_self_heal.mjs "${1:?launcher}"
