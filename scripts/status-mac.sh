#!/bin/sh
set -eu

SCRIPT_DIR=$(CDPATH= cd "$(dirname "$0")" && pwd -P)

if [ "$#" -ne 0 ]; then
  echo "Error: status-mac.sh takes no arguments." >&2
  exit 1
fi

if [ "$(uname -s)" != "Darwin" ]; then
  echo "Error: status-mac.sh must run on macOS." >&2
  exit 1
fi

NODE_BIN=$(command -v node 2>/dev/null || true)
if [ -z "$NODE_BIN" ]; then
  echo "Error: Node.js >=22.12.0 is required." >&2
  exit 1
fi

exec "$NODE_BIN" "$SCRIPT_DIR/install.js" --status
