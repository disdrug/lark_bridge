#!/bin/bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: npm run build:mac-local
   or: bash scripts/build-mac-local.sh

Build the local unsigned Apple Silicon (arm64) PKG only, using the existing
offline and PKG builders. No arguments are accepted.

Output:
  artifacts/macos-arm64/<version>/ (or <version>-N for repeat builds)
    LarkBridge-<version>-macos-arm64.pkg
    LarkBridge-<version>-macos-arm64.pkg.sha256

Run this from a native arm64 Terminal on an Apple Silicon Mac. If Terminal is
running under Rosetta, reopen it natively before running this command.
EOF
}

die() {
  printf 'build-mac-local: %s\n' "$*" >&2
  exit 1
}

log() {
  printf 'build-mac-local: %s\n' "$*" >&2
}

require_tool() {
  command -v "$1" >/dev/null 2>&1 || die "required tool not found: $1"
}

if [ "$#" -gt 0 ]; then
  if [ "$#" -eq 1 ] && { [ "$1" = "-h" ] || [ "$1" = "--help" ]; }; then
    usage
    exit 0
  fi
  usage >&2
  exit 2
fi

for tool in awk bash cp dirname env find grep lipo mkdir mktemp mv node plutil pkgutil rm sed shasum sysctl uname; do
  require_tool "$tool"
done

[ "$(uname -s)" = "Darwin" ] || die "this builder only supports macOS"

MACHINE=$(uname -m)
case "$MACHINE" in
  arm64) ;;
  x86_64)
    PROC_TRANSLATED=$(sysctl -in sysctl.proc_translated 2>/dev/null || true)
    if [ "$PROC_TRANSLATED" = "1" ]; then
      die "this shell is running under Rosetta (x86_64). Open a native Apple Silicon arm64 terminal and rerun: npm run build:mac-local"
    fi
    die "only native Apple Silicon (arm64) is supported; got Intel x86_64"
    ;;
  *)
    die "only native Apple Silicon (arm64) is supported; got $MACHINE"
    ;;
esac

SCRIPT_DIR=$(CDPATH= cd "$(dirname "$0")" && pwd -P)
REPO_ROOT=$(CDPATH= cd "$SCRIPT_DIR/.." && pwd -P)
PACKAGE_JSON="$REPO_ROOT/package.json"
OFFLINE_BUILDER="$REPO_ROOT/scripts/build-offline.js"
PKG_BUILDER="$REPO_ROOT/scripts/build-pkg.sh"

[ -f "$PACKAGE_JSON" ] || die "package.json is missing"
[ -f "$OFFLINE_BUILDER" ] || die "scripts/build-offline.js is missing"
[ -f "$PKG_BUILDER" ] || die "scripts/build-pkg.sh is missing"

VERSION=$(plutil -extract version raw -o - "$PACKAGE_JSON") || die "unable to read version from package.json"
if ! printf '%s\n' "$VERSION" | LC_ALL=C grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'; then
  die "package.json version is not a supported semantic version"
fi

ZIP_NAME="lark-bridge-mac-${VERSION}-macos-arm64.zip"
PKG_NAME="LarkBridge-${VERSION}-macos-arm64.pkg"
SHA_NAME="${PKG_NAME}.sha256"
OUTPUT_ROOT="$REPO_ROOT/artifacts/macos-arm64"

TEMP_PARENT=${TMPDIR:-/tmp}
case "$TEMP_PARENT" in
  /*) ;;
  *) TEMP_PARENT=/tmp ;;
esac

WORK_DIR=$(mktemp -d "${TEMP_PARENT}/larkbridge-mac-local.XXXXXX") || die "unable to create temporary directory"
PUBLISH_DIR=""
PUBLISH_DIR_CREATED=0
PUBLISHED_PACKAGE=0
PUBLISHED_SHA=0

cleanup() {
  if [ "$PUBLISH_DIR_CREATED" -eq 1 ] && [ -n "$PUBLISH_DIR" ] && [ -d "$PUBLISH_DIR" ]; then
    if [ "$PUBLISHED_SHA" -eq 1 ]; then
      rm -f "$PUBLISH_DIR/$SHA_NAME"
    fi
    if [ "$PUBLISHED_PACKAGE" -eq 1 ]; then
      rm -f "$PUBLISH_DIR/$PKG_NAME"
    fi
    rmdir "$PUBLISH_DIR" 2>/dev/null || true
  fi
  if [ -d "$WORK_DIR" ]; then
    rm -rf "$WORK_DIR"
  fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

OFFLINE_DIR="$WORK_DIR/offline"
mkdir -p "$OFFLINE_DIR"
log "building arm64 offline payload"
if ! node "$OFFLINE_BUILDER" --arch arm64 --output "$OFFLINE_DIR" --cache "$REPO_ROOT/.cache/offline-build" > "$WORK_DIR/offline-result.json"; then
  die "arm64 offline build failed"
fi

ZIP_PATH="$OFFLINE_DIR/$ZIP_NAME"
[ -s "$ZIP_PATH" ] || die "arm64 offline ZIP was not created"
[ -f "$ZIP_PATH.sha256" ] || die "arm64 offline ZIP checksum was not created"

PKG_REPO="$WORK_DIR/pkg-repo"
mkdir -p "$PKG_REPO/scripts" "$PKG_REPO/artifacts/offline"
cp "$PACKAGE_JSON" "$PKG_REPO/package.json"
cp "$PKG_BUILDER" "$PKG_REPO/scripts/build-pkg.sh"
mv "$ZIP_PATH" "$PKG_REPO/artifacts/offline/$ZIP_NAME"
mv "$ZIP_PATH.sha256" "$PKG_REPO/artifacts/offline/$ZIP_NAME.sha256"

log "building arm64 PKG"
if ! bash "$PKG_REPO/scripts/build-pkg.sh" arm64; then
  die "arm64 PKG build failed"
fi

BUILT_PKG="$PKG_REPO/artifacts/pkg/$PKG_NAME"
BUILT_SHA="$BUILT_PKG.sha256"
[ -s "$BUILT_PKG" ] || die "arm64 PKG was not created"
[ -s "$BUILT_SHA" ] || die "arm64 PKG checksum was not created"

STAGE_DIR="$WORK_DIR/stage"
mkdir -p "$STAGE_DIR"
STAGED_PKG="$STAGE_DIR/$PKG_NAME"
STAGED_SHA="$STAGE_DIR/$SHA_NAME"
mv "$BUILT_PKG" "$STAGED_PKG"
mv "$BUILT_SHA" "$STAGED_SHA"

log "verifying arm64 PKG"
LC_ALL=C awk -v expected="$PKG_NAME" '
  {
    count += 1
    hash = substr($0, 1, 64)
    separator = substr($0, 65, 2)
    name = substr($0, 67)
    if (length($0) < 67 || hash ~ /[^0-9a-f]/ || separator != "  " || name != expected) bad = 1
  }
  END { exit (bad || count != 1) ? 1 : 0 }
' "$STAGED_SHA" || die "PKG checksum sidecar has an unexpected format"

(
  cd "$STAGE_DIR"
  LC_ALL=C shasum -a 256 -c "$SHA_NAME" >/dev/null
) || die "PKG SHA-256 verification failed"

SHA256=$(LC_ALL=C awk '{print $1}' "$STAGED_SHA")
[ "${#SHA256}" -eq 64 ] || die "unable to read PKG SHA-256"

VERIFY_DIR="$WORK_DIR/verify"
mkdir -p "$VERIFY_DIR"
pkgutil --expand-full "$STAGED_PKG" "$VERIFY_DIR/expanded" >/dev/null || die "unable to expand PKG for verification"

APP_LIST="$WORK_DIR/app-paths.txt"
find "$VERIFY_DIR" -type d -path '*/Applications/LarkBridge.app' -print > "$APP_LIST"
APP_COUNT=$(LC_ALL=C awk 'END { print NR + 0 }' "$APP_LIST")
[ "$APP_COUNT" -eq 1 ] || die "PKG must contain exactly one LarkBridge.app"
APP_PATH=$(LC_ALL=C sed -n '1p' "$APP_LIST")
PAYLOAD_ROOT="$APP_PATH/Contents/Resources/LarkBridge"

for required in \
  "$APP_PATH/Contents/Info.plist" \
  "$APP_PATH/Contents/MacOS/LarkBridge" \
  "$PAYLOAD_ROOT/offline-manifest.json" \
  "$PAYLOAD_ROOT/package.json" \
  "$PAYLOAD_ROOT/runtime/bin/node" \
  "$PAYLOAD_ROOT/src/index.js" \
  "$PAYLOAD_ROOT/scripts/install.js" \
  "$PAYLOAD_ROOT/scripts/lib/select-node.sh"
do
  [ -f "$required" ] || die "PKG is missing required runtime file: $required"
done

for executable in \
  "$APP_PATH/Contents/MacOS/LarkBridge" \
  "$PAYLOAD_ROOT/runtime/bin/node"
do
  [ -x "$executable" ] || die "PKG runtime file is not executable: $executable"
done

MANIFEST="$PAYLOAD_ROOT/offline-manifest.json"
MANIFEST_VERSION=$(plutil -extract version raw -o - "$MANIFEST") || die "unable to read offline manifest version"
MANIFEST_ARCH=$(plutil -extract arch raw -o - "$MANIFEST") || die "unable to read offline manifest architecture"
BUNDLE_VERSION=$(plutil -extract CFBundleShortVersionString raw -o - "$APP_PATH/Contents/Info.plist") || die "unable to read bundle version"

[ "$MANIFEST_VERSION" = "$VERSION" ] || die "offline manifest version mismatch"
[ "$MANIFEST_ARCH" = "arm64" ] || die "offline manifest architecture is not arm64"
[ "$BUNDLE_VERSION" = "$VERSION" ] || die "bundle version mismatch"

NODE_ARCHS=$(lipo -archs "$PAYLOAD_ROOT/runtime/bin/node" 2>/dev/null) || die "unable to inspect bundled Node.js architecture"
[ "$NODE_ARCHS" = "arm64" ] || die "bundled Node.js must be arm64 only (got $NODE_ARCHS)"

RUNTIME_HOME="$WORK_DIR/runtime-home"
RUNTIME_TMP="$WORK_DIR/runtime-tmp"
RUNTIME_CONFIG="$WORK_DIR/runtime-config"
RUNTIME_CACHE="$WORK_DIR/runtime-cache"
RUNTIME_DATA="$WORK_DIR/runtime-data"
RUNTIME_COPILOT="$WORK_DIR/runtime-copilot"
RUNTIME_CWD="$WORK_DIR/runtime-cwd"
mkdir -p "$RUNTIME_HOME" "$RUNTIME_TMP" "$RUNTIME_CONFIG" "$RUNTIME_CACHE" "$RUNTIME_DATA" "$RUNTIME_COPILOT" "$RUNTIME_CWD"

if ! (
  cd "$RUNTIME_CWD" || exit 1
  env -i \
    HOME="$RUNTIME_HOME" \
    TMPDIR="$RUNTIME_TMP" \
    XDG_CONFIG_HOME="$RUNTIME_CONFIG" \
    XDG_CACHE_HOME="$RUNTIME_CACHE" \
    XDG_DATA_HOME="$RUNTIME_DATA" \
    COPILOT_HOME="$RUNTIME_COPILOT" \
    PATH="/usr/bin:/bin:/usr/sbin:/sbin" \
    "$PAYLOAD_ROOT/runtime/bin/node" --input-type=module -e '
      import { readFile } from "node:fs/promises";
      import { pathToFileURL } from "node:url";

      const [manifestPath, entryPath] = process.argv.slice(1);
      const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
      if (
        process.platform !== "darwin" ||
        process.arch !== "arm64" ||
        manifest.node?.version !== process.versions.node
      ) {
        process.exit(1);
      }
      const entry = await import(pathToFileURL(entryPath).href);
      if (typeof entry.main !== "function") {
        process.exit(1);
      }
    ' "$MANIFEST" "$PAYLOAD_ROOT/src/index.js"
); then
  die "bundled arm64 Node.js failed the isolated entry-module check"
fi

if [ -e "$OUTPUT_ROOT" ] || [ -L "$OUTPUT_ROOT" ]; then
  if [ ! -d "$OUTPUT_ROOT" ] || [ -L "$OUTPUT_ROOT" ]; then
    die "output root is not a real directory: $OUTPUT_ROOT"
  fi
else
  mkdir -p "$OUTPUT_ROOT" || die "unable to create output root: $OUTPUT_ROOT"
fi

CANDIDATE="$OUTPUT_ROOT/$VERSION"
SUFFIX=2
while :; do
  if mkdir "$CANDIDATE" 2>/dev/null; then
    PUBLISH_DIR="$CANDIDATE"
    PUBLISH_DIR_CREATED=1
    break
  fi
  if [ -e "$CANDIDATE" ] || [ -L "$CANDIDATE" ]; then
    CANDIDATE="$OUTPUT_ROOT/${VERSION}-${SUFFIX}"
    SUFFIX=$((SUFFIX + 1))
    continue
  fi
  die "unable to create output directory: $CANDIDATE"
done

mv "$STAGED_PKG" "$PUBLISH_DIR/$PKG_NAME"
PUBLISHED_PACKAGE=1
mv "$STAGED_SHA" "$PUBLISH_DIR/$SHA_NAME"
PUBLISHED_SHA=1
PUBLISH_DIR_CREATED=0

printf 'LarkBridge arm64 PKG ready\n'
printf 'Directory: %s\n' "$PUBLISH_DIR"
printf 'Package: %s\n' "$PUBLISH_DIR/$PKG_NAME"
printf 'SHA-256: %s\n' "$SHA256"