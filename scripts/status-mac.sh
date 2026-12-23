#!/bin/sh
set -eu

SCRIPT_DIR=$(CDPATH= cd "$(dirname "$0")" && pwd -P)
. "$SCRIPT_DIR/lib/select-node.sh"

if [ "$#" -ne 0 ]; then
  echo "Error: status-mac.sh takes no arguments." >&2
  exit 1
fi

if [ "$(uname -s)" != "Darwin" ]; then
  echo "Error: status-mac.sh must run on macOS." >&2
  exit 1
fi

NODE_BIN=$(resolve_larkbridge_node "$SCRIPT_DIR/..") || exit 1

exec "$NODE_BIN" "$SCRIPT_DIR/install.js" --status
