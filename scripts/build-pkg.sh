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

for tool in awk chmod diff ditto find grep lipo locale mktemp plutil pkgbuild pkgutil productbuild sed shasum unzip; do
  require_tool "$tool"
done

SCRIPT_DIR=$(CDPATH= cd "$(dirname "$0")" && pwd -P)
REPO_ROOT=$(CDPATH= cd "$SCRIPT_DIR/.." && pwd -P)
PACKAGE_JSON="$REPO_ROOT/package.json"
[ -f "$PACKAGE_JSON" ] || die "package.json is missing"

VERSION=$(plutil -extract version raw -o - "$PACKAGE_JSON") || die "unable to read version from package.json"
if ! printf '%s\n' "$VERSION" | LC_ALL=C grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'; then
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

LC_ALL=C awk -v expected="$INPUT_ZIP_NAME" '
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
  LC_ALL=C shasum -a 256 -c "$INPUT_ZIP_NAME.sha256" >/dev/null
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

PATH_VALIDATOR="$WORK_DIR/validate-component-paths.awk"
cat > "$PATH_VALIDATOR" <<'AWK'
function normalize(raw,    p, parts, count, i, part) {
  normalized = ""
  metadata = 0
  p = raw
  sub(/\r$/, "", p)
  if (p == "." || p == "./") {
    normalized = "."
    return 0
  }
  while (substr(p, 1, 2) == "./") p = substr(p, 3)
  if (p == ".") {
    normalized = "."
    return 0
  }
  if (p == "") return -1
  if (p ~ /[[:cntrl:]]/ || substr(p, 1, 1) == "/" || index(p, "\\") > 0 || index(p, "//") > 0) return -1
  if (substr(p, length(p), 1) == "/") p = substr(p, 1, length(p) - 1)
  if (p == "" || p == ".") return -1
  count = split(p, parts, "/")
  if (count == 0) return -1
  for (i = 1; i <= count; i += 1) {
    part = parts[i]
    if (part == "" || part == "." || part == "..") return -1
    if (part == ".DS_Store" || part == ".AppleDouble" || part == "__MACOSX") return -1
    if (substr(part, 1, 2) == "._") {
      if (i != count || length(part) <= 2) return -1
      metadata = 1
    }
  }
  normalized = p
  return 1
}
function in_scope(p) {
  return p == "Applications" || p ~ /^Applications\/LarkBridge\.app(\/|$)/
}
function metadata_target(p,    last, i, base) {
  last = 0
  for (i = 1; i <= length(p); i += 1) {
    if (substr(p, i, 1) == "/") last = i
  }
  base = substr(p, last + 1)
  if (substr(base, 1, 2) != "._" || length(base) <= 2) return ""
  return substr(p, 1, last) substr(base, 3)
}
BEGIN {
  error = ""
  expected_count = 0
  real_count = 0
  metadata_count = 0
  raw_root_seen = 0
}
FNR == NR {
  result = normalize($0)
  if (result < 0) { error = "staging path list contains an unsafe or invalid path"; exit }
  if (result == 0) {
    if (normalized != ".") { error = "staging path list contains an empty path"; exit }
    next
  }
  if (metadata) { error = "staging path list contains AppleDouble metadata: " normalized; exit }
  if (!in_scope(normalized)) { error = "staging path is outside /Applications/LarkBridge.app: " normalized; exit }
  if (normalized in expected) { error = "staging path list contains a duplicate: " normalized; exit }
  expected[normalized] = 1
  expected_count += 1
  next
}
{
  result = normalize($0)
  if (result < 0) { error = "unsafe or invalid component payload path: " $0; exit }
  if (result == 0) {
    if (normalized == ".") {
      if (raw_root_seen) { error = "component package payload manifest contains a duplicate root entry"; exit }
      raw_root_seen = 1
    } else {
      error = "component package payload manifest contains an empty path"
      exit
    }
    next
  }
  if (normalized in seen) { error = "component package payload manifest contains a duplicate path: " normalized; exit }
  seen[normalized] = 1
  if (metadata) {
    target = metadata_target(normalized)
    if (target == "") { error = "component package payload manifest contains invalid AppleDouble metadata: " normalized; exit }
    metadata_targets[normalized] = target
    metadata_count += 1
  } else {
    if (!in_scope(normalized)) {
      error = "component package writes outside /Applications/LarkBridge.app: " normalized
      exit
    }
    if (!(normalized in expected)) {
      error = "component package payload manifest contains an unknown path: " normalized
      exit
    }
    real_paths[normalized] = 1
    real_count += 1
  }
}
END {
  if (error != "") {
    print error
    exit 1
  }
  if (expected_count == 0) {
    print "staging path list is empty"
    exit 1
  }
  if (real_count != expected_count) {
    print "component package real payload paths do not exactly match staging"
    exit 1
  }
  for (path in expected) {
    if (!(path in real_paths)) {
      print "component package is missing payload path: " path
      exit 1
    }
  }
  for (metadata_path in metadata_targets) {
    target = metadata_targets[metadata_path]
    if (!(target in real_paths) || !(target in expected)) {
      print "component package contains unpaired AppleDouble metadata: " metadata_path
      exit 1
    }
  }
  print metadata_count + 0
}
AWK

EXTRACT_DIR="$WORK_DIR/extract"
mkdir -p "$EXTRACT_DIR"
ZIP_MEMBERS="$WORK_DIR/zip-members.txt"
UNZIP_LOCALE=
for locale_candidate in en_US.UTF-8 en_US.utf8 C.UTF-8 C.utf8 UTF-8; do
  if LC_ALL="$locale_candidate" locale charmap 2>/dev/null | LC_ALL=C grep -Fxi "UTF-8" >/dev/null; then
    UNZIP_LOCALE=$locale_candidate
    break
  fi
done
[ -n "$UNZIP_LOCALE" ] || die "no UTF-8 locale is available for listing ZIP member names"
log "listing offline ZIP"
UNZIP= UNZIPOPT= ZIPINFO= ZIPINFOOPT= LC_ALL="$UNZIP_LOCALE" unzip -Z1 "$INPUT_ZIP" > "$ZIP_MEMBERS" || die "unable to list offline ZIP"
[ -s "$ZIP_MEMBERS" ] || die "offline ZIP is empty"
ZIP_METADATA_STATUS=0
LC_ALL=C awk '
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
' "$ZIP_MEMBERS" || ZIP_METADATA_STATUS=$?
case "$ZIP_METADATA_STATUS" in
  0) die "offline ZIP contains AppleDouble or Finder metadata" ;;
  1) ;;
  *) die "unable to scan offline ZIP member paths for AppleDouble or Finder metadata (awk exit $ZIP_METADATA_STATUS)" ;;
esac

ZIP_UNSAFE_STATUS=0
LC_ALL=C awk '
  function is_unsafe(path, parts, count, i, name) {
    if (path == "" || path ~ /[[:cntrl:]]/ || substr(path, 1, 1) == "/" || index(path, "\\") > 0 || index(path, "//") > 0) return 1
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
' "$ZIP_MEMBERS" || ZIP_UNSAFE_STATUS=$?
case "$ZIP_UNSAFE_STATUS" in
  0) die "offline ZIP contains an unsafe member path" ;;
  1) ;;
  *) die "unable to scan offline ZIP member paths for safety (awk exit $ZIP_UNSAFE_STATUS)" ;;
esac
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

UNSUPPORTED_FILE=$(LC_ALL=C find "$APP_SOURCE" ! -type d ! -type f -print | LC_ALL=C sed -n '1p')
[ -z "$UNSUPPORTED_FILE" ] || die "offline ZIP contains a symlink or unsupported file type"

APPLE_METADATA=$(LC_ALL=C find "$APP_SOURCE" \( -name '._*' -o -name '.AppleDouble' -o -name '.DS_Store' -o -name '__MACOSX' \) -print | LC_ALL=C sed -n '1p')
[ -z "$APPLE_METADATA" ] || die "offline ZIP contains AppleDouble or Finder metadata"

[ -f "$APP_SOURCE/SHA256SUMS" ] || die "offline ZIP is missing SHA256SUMS"
LC_ALL=C awk '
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
  LC_ALL=C shasum -a 256 -c SHA256SUMS >/dev/null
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
BUNDLED_COPILOT_PACKAGE=$(LC_ALL=C find "$APP_SOURCE/node_modules" \( \
  -path '*/node_modules/@microsoft/copilot-sdk-*' -o \
  -path '*/node_modules/@github/copilot' -o \
  -path '*/node_modules/@github/copilot-*' -o \
  -path '*/node_modules/copilot' -o \
  -path '*/node_modules/copilot-*' \) -print | LC_ALL=C sed -n '1p')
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

UNSUPPORTED_STAGE_ENTRY=$(LC_ALL=C find "$PAYLOAD_ROOT" ! -type d ! -type f -print | LC_ALL=C sed -n '1p')
[ -z "$UNSUPPORTED_STAGE_ENTRY" ] || die "temporary payload staging contains a symlink or unsupported file type"
STAGING_METADATA=$(LC_ALL=C find "$PAYLOAD_ROOT" \( -name '._*' -o -name '.AppleDouble' -o -name '.DS_Store' -o -name '__MACOSX' \) -print | LC_ALL=C sed -n '1p')
[ -z "$STAGING_METADATA" ] || die "temporary payload staging contains AppleDouble or Finder metadata"
STAGING_PATHS="$WORK_DIR/staging-paths.txt"
(
  cd "$PAYLOAD_ROOT"
  LC_ALL=C find . \( -type d -o -type f \) -print
) | LC_ALL=C sed -e '/^\.$/d' -e 's#^\./##' > "$STAGING_PATHS"
[ -s "$STAGING_PATHS" ] || die "temporary payload staging is empty"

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
RAW_PAYLOAD_FILES="$WORK_DIR/payload-files.txt"
pkgutil --payload-files "$COMPONENT_PKG" > "$RAW_PAYLOAD_FILES" || die "unable to inspect component package payload"
if ! PAYLOAD_VALIDATION=$(LC_ALL=C awk -f "$PATH_VALIDATOR" "$STAGING_PATHS" "$RAW_PAYLOAD_FILES"); then
  die "component package payload manifest validation failed: ${PAYLOAD_VALIDATION:-unknown error}"
fi
case "$PAYLOAD_VALIDATION" in
  ''|*[!0-9]*) die "component package payload manifest validation returned an invalid result" ;;
esac
APPLE_DOUBLE_COUNT=$PAYLOAD_VALIDATION

if [ "$APPLE_DOUBLE_COUNT" -gt 0 ]; then
  EXPAND_FULL_DIR="$WORK_DIR/expanded-full"
  [ ! -e "$EXPAND_FULL_DIR" ] || die "internal component expansion directory already exists"
  log "validating paired pkgbuild AppleDouble metadata in isolated temporary expansion"
  pkgutil --expand-full "$COMPONENT_PKG" "$EXPAND_FULL_DIR" \
    || die "unable to expand internal component package for AppleDouble verification"
  [ -d "$EXPAND_FULL_DIR" ] && [ ! -L "$EXPAND_FULL_DIR" ] \
    || die "internal component expansion root is not a real directory"

  EXPANDED_TOP_COUNT=0
  for expanded_entry in "$EXPAND_FULL_DIR"/* "$EXPAND_FULL_DIR"/.[!.]* "$EXPAND_FULL_DIR"/..?*; do
    if [ -e "$expanded_entry" ] || [ -L "$expanded_entry" ]; then
      EXPANDED_TOP_COUNT=$((EXPANDED_TOP_COUNT + 1))
      case "${expanded_entry##*/}" in
        Bom|PackageInfo|Payload) ;;
        *) die "internal component expansion contains an unexpected top-level entry: ${expanded_entry##*/}" ;;
      esac
    fi
  done
  [ "$EXPANDED_TOP_COUNT" -eq 3 ] || die "internal component expansion does not contain exactly Bom, PackageInfo, and Payload"
  for metadata_file in Bom PackageInfo; do
    [ -f "$EXPAND_FULL_DIR/$metadata_file" ] && [ ! -L "$EXPAND_FULL_DIR/$metadata_file" ] \
      || die "internal component expansion is missing metadata file: $metadata_file"
  done
  EXPANDED_PAYLOAD="$EXPAND_FULL_DIR/Payload"
  [ -d "$EXPANDED_PAYLOAD" ] && [ ! -L "$EXPANDED_PAYLOAD" ] \
    || die "internal component expansion is missing its Payload directory"

  EXPANDED_UNSUPPORTED=$(LC_ALL=C find "$EXPANDED_PAYLOAD" ! -type d ! -type f -print | LC_ALL=C sed -n '1p')
  [ -z "$EXPANDED_UNSUPPORTED" ] || die "expanded component payload contains a symlink or unsupported file type"
  EXPANDED_METADATA=$(LC_ALL=C find "$EXPANDED_PAYLOAD" \
    \( -name '._*' -o -name '.AppleDouble' -o -name '.DS_Store' -o -name '__MACOSX' \) \
    -print | LC_ALL=C sed -n '1p')
  [ -z "$EXPANDED_METADATA" ] || die "expanded component payload contains AppleDouble or Finder metadata entities"

  EXPANDED_PATHS="$WORK_DIR/expanded-payload-paths.txt"
  (
    cd "$EXPANDED_PAYLOAD"
    LC_ALL=C find . \( -type d -o -type f \) -print
  ) | LC_ALL=C sed -e '/^\.$/d' -e 's#^\./##' > "$EXPANDED_PATHS"
  if ! EXPANDED_VALIDATION=$(LC_ALL=C awk -f "$PATH_VALIDATOR" "$STAGING_PATHS" "$EXPANDED_PATHS"); then
    die "expanded component payload path validation failed: ${EXPANDED_VALIDATION:-unknown error}"
  fi
  [ "$EXPANDED_VALIDATION" = "0" ] || die "expanded component payload must not contain AppleDouble metadata entities"

  DIFF_OUTPUT="$WORK_DIR/expanded-payload-diff.txt"
  if ! LC_ALL=C diff -qr "$PAYLOAD_ROOT" "$EXPANDED_PAYLOAD" > "$DIFF_OUTPUT" 2>&1; then
    FIRST_DIFF=$(LC_ALL=C sed -n '1p' "$DIFF_OUTPUT")
    die "expanded component payload content does not match trusted staging: ${FIRST_DIFF:-content mismatch}"
  fi
  for expected_executable in \
    Applications/LarkBridge.app/Contents/MacOS/LarkBridge \
    Applications/LarkBridge.app/Contents/Resources/LarkBridge/runtime/bin/node \
    Applications/LarkBridge.app/Contents/Resources/LarkBridge/scripts/install-mac.sh \
    Applications/LarkBridge.app/Contents/Resources/LarkBridge/scripts/status-mac.sh \
    Applications/LarkBridge.app/Contents/Resources/LarkBridge/scripts/uninstall-mac.sh \
    Applications/LarkBridge.app/Contents/Resources/LarkBridge/安装.command; do
    [ -x "$EXPANDED_PAYLOAD/$expected_executable" ] \
      || die "expanded component payload lost executable mode: $expected_executable"
  done
fi

for expected_payload_path in \
  Applications/LarkBridge.app/Contents/Info.plist \
  Applications/LarkBridge.app/Contents/MacOS/LarkBridge \
  Applications/LarkBridge.app/Contents/Resources/LarkBridge/offline-manifest.json \
  Applications/LarkBridge.app/Contents/Resources/LarkBridge/runtime/bin/node \
  Applications/LarkBridge.app/Contents/Resources/LarkBridge/scripts/lib/select-node.sh \
  Applications/LarkBridge.app/Contents/Resources/LarkBridge/scripts/install.js; do
  LC_ALL=C grep -Eq "^(\./|/)?${expected_payload_path}$" "$WORK_DIR/payload-files.txt" \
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
OUTPUT_HASH=$(LC_ALL=C shasum -a 256 "$TEMP_PKG" | LC_ALL=C awk '{print $1}')
[ "${#OUTPUT_HASH}" -eq 64 ] || die "unable to calculate package SHA-256"

mv -f "$TEMP_PKG" "$OUTPUT_PKG"
printf '%s  %s\n' "$OUTPUT_HASH" "$OUTPUT_NAME" > "$OUTPUT_TMP_DIR/$OUTPUT_NAME.sha256"
mv -f "$OUTPUT_TMP_DIR/$OUTPUT_NAME.sha256" "$OUTPUT_SHA"

log "created $OUTPUT_PKG"
log "created $OUTPUT_SHA"
