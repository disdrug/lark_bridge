#!/bin/sh
set -eu

SCRIPT_DIR=$(CDPATH= cd "$(dirname "$0")" && pwd -P)

if [ "$(uname -s)" != "Darwin" ]; then
  echo "Error: uninstall-mac.sh must run on macOS." >&2
  exit 1
fi

if [ "$(id -u)" -eq 0 ]; then
  echo "Error: do not run this uninstaller as root." >&2
  exit 1
fi

NODE_BIN=$(command -v node 2>/dev/null || true)
if [ -z "$NODE_BIN" ]; then
  echo "Error: Node.js >=22.12.0 is required." >&2
  exit 1
fi

exec "$NODE_BIN" "$SCRIPT_DIR/install.js" --uninstall "$@"
