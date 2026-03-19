#!/usr/bin/env bash
set -euo pipefail

candidate_nodes=(
  "$HOME/.nvm/versions/node/v23.3.0/bin/node"
  "$HOME/.nvm/versions/node/v22.18.0/bin/node"
  "$HOME/.nvm/versions/node/v20.20.0/bin/node"
  "$HOME/.nvm/versions/node/v20.19.5/bin/node"
  "$HOME/.nvm/versions/node/v20.19.4/bin/node"
)

for node_bin in "${candidate_nodes[@]}"; do
  if [ -x "$node_bin" ]; then
    exec "$node_bin" "$@"
  fi
done

exec node "$@"
