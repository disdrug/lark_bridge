#!/bin/bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: bash scripts/build-pkg.sh arm64|x64

Build an unsigned internal macOS PKG from the matching verified offline ZIP:
  artifacts/offline/lark-bridge-mac-<version>-macos-<arch>.zip
Output:
  artifacts/pkg/LarkBridge-<version>-macos-<arch>.pkg
  artifacts/pkg/LarkBridge-<version>-macos-<arch>.pkg.sha256

The version is read from package.json. Run on macOS with Apple Command Line Tools.
EOF
}

die() {
  printf 'build-pkg: %s\n' "$*" >&2
  exit 1
}

log() {
  printf 'build-pkg: %s\n' "$*" >&2
}

require_tool() {
  command -v "$1" >/dev/null 2>&1 || die "required tool not found: $1"
}

if [ "$#" -ne 1 ]; then
  usage >&2
  exit 2
fi

TARGET_ARCH=$1
case "$TARGET_ARCH" in
  arm64)
    MACHO_ARCH=arm64
    HOST_ARCH=arm64
    ;;
  x64)
    MACHO_ARCH=x86_64
    HOST_ARCH=x86_64
    ;;
  *)
    die "architecture must be arm64 or x64"
    ;;
esac

if [ "$(uname -s)" != "Darwin" ]; then
  die "this builder must run on macOS"
fi

for tool in awk chmod ditto find grep lipo mktemp plutil pkgbuild pkgutil productbuild sed shasum unzip; do
  require_tool "$tool"
done

SCRIPT_DIR=$(CDPATH= cd "$(dirname "$0")" && pwd -P)
REPO_ROOT=$(CDPATH= cd "$SCRIPT_DIR/.." && pwd -P)
PACKAGE_JSON="$REPO_ROOT/package.json"
[ -f "$PACKAGE_JSON" ] || die "package.json is missing"

VERSION=$(plutil -extract version raw -o - "$PACKAGE_JSON") || die "unable to read version from package.json"
if ! printf '%s\n' "$VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'; then
  die "package.json version is not a supported semantic version"
fi

OFFLINE_DIR="$REPO_ROOT/artifacts/offline"
INPUT_ZIP_NAME="lark-bridge-mac-${VERSION}-macos-${TARGET_ARCH}.zip"
INPUT_ZIP="$OFFLINE_DIR/$INPUT_ZIP_NAME"
INPUT_SHA="$INPUT_ZIP.sha256"
OUTPUT_DIR="$REPO_ROOT/artifacts/pkg"
OUTPUT_NAME="LarkBridge-${VERSION}-macos-${TARGET_ARCH}.pkg"
OUTPUT_PKG="$OUTPUT_DIR/$OUTPUT_NAME"
OUTPUT_SHA="$OUTPUT_PKG.sha256"

[ -f "$INPUT_ZIP" ] || die "missing offline ZIP: $INPUT_ZIP"
[ -f "$INPUT_SHA" ] || die "missing offline ZIP checksum: $INPUT_SHA"

awk -v expected="$INPUT_ZIP_NAME" '
  {
    count += 1
    hash = substr($0, 1, 64)
    separator = substr($0, 65, 2)
    name = substr($0, 67)
    if (length($0) < 67 || hash ~ /[^0-9a-fA-F]/ || separator != "  " || name != expected) bad = 1
  }
  END {
    if (count != 1) bad = 1
    exit bad ? 1 : 0
  }
' "$INPUT_SHA" || die "offline checksum sidecar has an unexpected format"

log "verifying offline ZIP checksum for $TARGET_ARCH"
(
  cd "$OFFLINE_DIR"
  shasum -a 256 -c "$INPUT_ZIP_NAME.sha256" >/dev/null
) || die "offline ZIP checksum verification failed"

WORK_DIR=$(mktemp -d "${TMPDIR:-/tmp}/larkbridge-pkg.XXXXXX")
OUTPUT_TMP_DIR=
cleanup() {
  if [ -n "$OUTPUT_TMP_DIR" ] && [ -d "$OUTPUT_TMP_DIR" ]; then
    rm -rf "$OUTPUT_TMP_DIR"
  fi
  if [ -n "$WORK_DIR" ] && [ -d "$WORK_DIR" ]; then
    rm -rf "$WORK_DIR"
  fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

EXTRACT_DIR="$WORK_DIR/extract"
mkdir -p "$EXTRACT_DIR"
ZIP_MEMBERS="$WORK_DIR/zip-members.txt"
log "listing offline ZIP"
unzip -Z1 "$INPUT_ZIP" > "$ZIP_MEMBERS" || die "unable to list offline ZIP"
[ -s "$ZIP_MEMBERS" ] || die "offline ZIP is empty"
if awk '
  function is_apple_metadata(path, parts, count, i, name) {
    count = split(path, parts, "/")
    for (i = 1; i <= count; i += 1) {
      name = parts[i]
      if (name ~ /^\._/ || name == ".AppleDouble" || name == ".DS_Store" || name == "__MACOSX") return 1
    }
    return 0
  }
  {
    if (is_apple_metadata($0)) { found = 1; exit }
  }
  END { exit found ? 0 : 1 }
' "$ZIP_MEMBERS"; then
  die "offline ZIP contains AppleDouble or Finder metadata"
fi
if awk '
  function is_unsafe(path, parts, count, i, name) {
    if (path == "" || substr(path, 1, 1) == "/" || index(path, "\\") > 0 || index(path, "//") > 0) return 1
    if (path != "LarkBridge/" && substr(path, 1, 11) != "LarkBridge/") return 1
    count = split(path, parts, "/")
    for (i = 1; i <= count; i += 1) {
      name = parts[i]
      if (name == "." || name == "..") return 1
    }
    return 0
  }
  {
    if (is_unsafe($0)) { found = 1; exit }
  }
  END { exit found ? 0 : 1 }
' "$ZIP_MEMBERS"; then
  die "offline ZIP contains an unsafe member path"
fi
log "extracting offline ZIP"
ditto -x -k "$INPUT_ZIP" "$EXTRACT_DIR" >/dev/null || die "unable to extract offline ZIP"
TOP_COUNT=0
TOP_NAME=
for entry in "$EXTRACT_DIR"/* "$EXTRACT_DIR"/.[!.]* "$EXTRACT_DIR"/..?*; do
  if [ -e "$entry" ] || [ -L "$entry" ]; then
    TOP_COUNT=$((TOP_COUNT + 1))
    TOP_NAME=$entry
  fi
done
[ "$TOP_COUNT" -eq 1 ] || die "offline ZIP must contain exactly one top-level directory"
[ "$TOP_NAME" = "$EXTRACT_DIR/LarkBridge" ] || die "offline ZIP root must be LarkBridge"
APP_SOURCE="$EXTRACT_DIR/LarkBridge"
[ -d "$APP_SOURCE" ] && [ ! -L "$APP_SOURCE" ] || die "offline ZIP root is not a real directory"

UNSUPPORTED_FILE=$(find "$APP_SOURCE" ! -type d ! -type f -print | sed -n '1p')
[ -z "$UNSUPPORTED_FILE" ] || die "offline ZIP contains a symlink or unsupported file type"

APPLE_METADATA=$(find "$APP_SOURCE" \( -name '._*' -o -name '.AppleDouble' -o -name '.DS_Store' -o -name '__MACOSX' \) -print | sed -n '1p')
[ -z "$APPLE_METADATA" ] || die "offline ZIP contains AppleDouble or Finder metadata"

[ -f "$APP_SOURCE/SHA256SUMS" ] || die "offline ZIP is missing SHA256SUMS"
awk '
  {
    line = $0
    hash = substr(line, 1, 64)
    separator = substr(line, 65, 2)
    path = substr(line, 67)
    if (length(line) < 67 || hash ~ /[^0-9a-f]/ || separator != "  " || path == "") bad = 1
    if (substr(path, 1, 1) == "/" || index(path, "\\") > 0 || path == "." || path == ".." || index("/" path "/", "/../") > 0) bad = 1
  }
  END { exit bad ? 1 : 0 }
' "$APP_SOURCE/SHA256SUMS" || die "SHA256SUMS contains an unexpected or unsafe entry"
log "verifying extracted payload checksums"
(
  cd "$APP_SOURCE"
  shasum -a 256 -c SHA256SUMS >/dev/null
) || die "extracted payload checksum verification failed"

for required in \
  package.json \
  package-lock.json \
  prompt.md \
  offline-manifest.json \
  runtime/bin/node \
  scripts/install-mac.sh \
  scripts/install.js \
  scripts/lib/select-node.sh \
  scripts/status-mac.sh \
  scripts/uninstall-mac.sh; do
  [ -f "$APP_SOURCE/$required" ] || die "offline payload is missing $required"
done
for executable in \
  runtime/bin/node \
  scripts/install-mac.sh; do
  [ -x "$APP_SOURCE/$executable" ] || die "offline payload executable bit is missing: $executable"
done

[ ! -e "$APP_SOURCE/runtime/bin/copilot" ] || die "offline payload must not contain bundled Copilot CLI"
[ ! -e "$APP_SOURCE/licenses/copilot" ] || die "offline payload must not contain bundled Copilot CLI licenses"
[ -d "$APP_SOURCE/node_modules" ] || die "offline payload is missing node_modules"
BUNDLED_COPILOT_PACKAGE=$(find "$APP_SOURCE/node_modules" \( \
  -path '*/node_modules/@microsoft/copilot-sdk-*' -o \
  -path '*/node_modules/@github/copilot' -o \
  -path '*/node_modules/@github/copilot-*' -o \
  -path '*/node_modules/copilot' -o \
  -path '*/node_modules/copilot-*' \) -print | sed -n '1p')
[ -z "$BUNDLED_COPILOT_PACKAGE" ] || die "offline payload contains a bundled Copilot CLI dependency"
grep -q 'select-node.sh' "$APP_SOURCE/scripts/install-mac.sh" || die "install-mac.sh does not use select-node.sh"
grep -q 'resolve_larkbridge_node' "$APP_SOURCE/scripts/lib/select-node.sh" || die "select-node.sh is missing its node resolver"

MANIFEST="$APP_SOURCE/offline-manifest.json"
MANIFEST_VERSION=$(plutil -extract version raw -o - "$MANIFEST") || die "unable to read manifest version"
MANIFEST_ARCH=$(plutil -extract arch raw -o - "$MANIFEST") || die "unable to read manifest architecture"
if plutil -extract copilot raw -o - "$MANIFEST" >/dev/null 2>&1; then
  die "offline payload manifest must not declare a bundled Copilot CLI"
fi
PAYLOAD_VERSION=$(plutil -extract version raw -o - "$APP_SOURCE/package.json") || die "unable to read payload version"
[ "$MANIFEST_VERSION" = "$VERSION" ] || die "offline payload version does not match package.json"
[ "$PAYLOAD_VERSION" = "$VERSION" ] || die "packaged package.json version does not match repository package.json"
[ "$MANIFEST_ARCH" = "$TARGET_ARCH" ] || die "offline payload architecture does not match requested architecture"

NODE_ARCHS=$(lipo -archs "$APP_SOURCE/runtime/bin/node" 2>/dev/null) || die "unable to inspect bundled Node.js architecture"
[ "$NODE_ARCHS" = "$MACHO_ARCH" ] || die "bundled Node.js does not match $MACHO_ARCH"

PAYLOAD_ROOT="$WORK_DIR/payload"
APP_BUNDLE="$PAYLOAD_ROOT/Applications/LarkBridge.app"
APP_RESOURCES="$APP_BUNDLE/Contents/Resources"
mkdir -p "$APP_BUNDLE/Contents/MacOS" "$APP_RESOURCES"
mv "$APP_SOURCE" "$APP_RESOURCES/LarkBridge"
cat > "$APP_BUNDLE/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>LarkBridge</string>
  <key>CFBundleExecutable</key>
  <string>LarkBridge</string>
  <key>CFBundleIdentifier</key>
  <string>com.larkbridge.mac</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>LarkBridge</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${VERSION}</string>
  <key>CFBundleVersion</key>
  <string>${VERSION}</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.5</string>
  <key>NSAppleEventsUsageDescription</key>
  <string>用于打开终端完成 LarkBridge 配置或升级。</string>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
EOF

cat > "$APP_BUNDLE/Contents/MacOS/LarkBridge" <<'EOF'
#!/bin/sh
set -eu

if [ "$(/usr/bin/id -u)" -eq 0 ]; then
  echo "Error: LarkBridge must be opened by the signed-in user, never as root." >&2
  exit 1
fi

CONTENTS_DIR=$(CDPATH= cd "$(/usr/bin/dirname "$0")/.." && pwd -P)
APP_ROOT="$CONTENTS_DIR/Resources/LarkBridge"
. "$APP_ROOT/scripts/lib/select-node.sh"

show_runtime_error() {
  /usr/bin/osascript -e 'display alert "LarkBridge" message "The bundled runtime is unavailable or does not match this Mac. Reinstall the matching architecture package." as critical' >/dev/null 2>&1 || true
}

NODE_BIN=$(resolve_larkbridge_node "$APP_ROOT") || {
  show_runtime_error
  exit 1
}

exec "$NODE_BIN" "$APP_ROOT/scripts/install.js" --terminal
EOF

find "$APP_BUNDLE" -type d -exec chmod 0755 {} +
find "$APP_BUNDLE" -type f -exec sh -c '
  for path do
    if [ -x "$path" ]; then
      chmod 0755 "$path"
    else
      chmod 0644 "$path"
    fi
  done
' sh {} +
chmod 0755 \
  "$APP_BUNDLE/Contents/MacOS/LarkBridge" \
  "$APP_RESOURCES/LarkBridge/runtime/bin/node" \
  "$APP_RESOURCES/LarkBridge/scripts/install-mac.sh" \
  "$APP_RESOURCES/LarkBridge/scripts/status-mac.sh" \
  "$APP_RESOURCES/LarkBridge/scripts/uninstall-mac.sh" \
  "$APP_RESOURCES/LarkBridge/安装.command"
chmod 0644 "$APP_BUNDLE/Contents/Info.plist"

COMPONENT_DIR="$WORK_DIR/component"
mkdir -p "$COMPONENT_DIR"
COMPONENT_PLIST="$COMPONENT_DIR/component.plist"
COMPONENT_NAME="LarkBridge-component.pkg"
COMPONENT_PKG="$COMPONENT_DIR/$COMPONENT_NAME"
PKG_ID="com.larkbridge.mac.pkg"

cat > "$COMPONENT_PLIST" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<array>
  <dict>
    <key>BundleHasStrictIdentifier</key>
    <true/>
    <key>BundleIsRelocatable</key>
    <false/>
    <key>BundleIsVersionChecked</key>
    <true/>
    <key>BundleOverwriteAction</key>
    <string>upgrade</string>
    <key>RootRelativeBundlePath</key>
    <string>Applications/LarkBridge.app</string>
  </dict>
</array>
</plist>
EOF

log "building component package"
pkgbuild \
  --root "$PAYLOAD_ROOT" \
  --component-plist "$COMPONENT_PLIST" \
  --identifier "$PKG_ID" \
  --version "$VERSION" \
  --install-location "/" \
  --ownership recommended \
  "$COMPONENT_PKG"
pkgutil --payload-files "$COMPONENT_PKG" > "$WORK_DIR/payload-files.txt" || die "unable to inspect component package payload"
awk '
  length($0) == 0 || $0 == "." { next }
  {
    line = $0
    sub(/^\.?\//, "", line)
    if (line !~ /^Applications(\/LarkBridge\.app(\/|$)|$)/) bad = 1
  }
  END { exit bad ? 1 : 0 }
' "$WORK_DIR/payload-files.txt" || die "component package writes outside /Applications/LarkBridge.app"

for expected_payload_path in \
  Applications/LarkBridge.app/Contents/Info.plist \
  Applications/LarkBridge.app/Contents/MacOS/LarkBridge \
  Applications/LarkBridge.app/Contents/Resources/LarkBridge/offline-manifest.json \
  Applications/LarkBridge.app/Contents/Resources/LarkBridge/runtime/bin/node \
  Applications/LarkBridge.app/Contents/Resources/LarkBridge/scripts/lib/select-node.sh \
  Applications/LarkBridge.app/Contents/Resources/LarkBridge/scripts/install.js; do
  grep -Eq "^(\./|/)?${expected_payload_path}$" "$WORK_DIR/payload-files.txt" \
    || die "component package is missing $expected_payload_path"
done

DISTRIBUTION="$WORK_DIR/Distribution.xml"
cat > "$DISTRIBUTION" <<EOF
<?xml version="1.0" encoding="utf-8"?>
<installer-gui-script minSpecVersion="2">
  <title>LarkBridge</title>
  <organization>com.larkbridge</organization>
  <domains enable_anywhere="false" enable_currentUserHome="false" enable_localSystem="true"/>
  <options customize="never" require-scripts="false" hostArchitectures="${HOST_ARCH}"/>
  <choices-outline>
    <line choice="${PKG_ID}.choice"/>
  </choices-outline>
  <choice id="${PKG_ID}.choice" visible="false">
    <pkg-ref id="${PKG_ID}"/>
  </choice>
  <pkg-ref id="${PKG_ID}" version="${VERSION}">${COMPONENT_NAME}</pkg-ref>
</installer-gui-script>
EOF

mkdir -p "$OUTPUT_DIR"
OUTPUT_TMP_DIR=$(mktemp -d "$OUTPUT_DIR/.pkg-build.XXXXXX")
TEMP_PKG="$OUTPUT_TMP_DIR/$OUTPUT_NAME"

log "building product archive"
productbuild \
  --distribution "$DISTRIBUTION" \
  --package-path "$COMPONENT_DIR" \
  "$TEMP_PKG"

[ -s "$TEMP_PKG" ] || die "productbuild did not create the expected package"
OUTPUT_HASH=$(shasum -a 256 "$TEMP_PKG" | awk '{print $1}')
[ "${#OUTPUT_HASH}" -eq 64 ] || die "unable to calculate package SHA-256"

mv -f "$TEMP_PKG" "$OUTPUT_PKG"
printf '%s  %s\n' "$OUTPUT_HASH" "$OUTPUT_NAME" > "$OUTPUT_TMP_DIR/$OUTPUT_NAME.sha256"
mv -f "$OUTPUT_TMP_DIR/$OUTPUT_NAME.sha256" "$OUTPUT_SHA"

log "created $OUTPUT_PKG"
log "created $OUTPUT_SHA"
