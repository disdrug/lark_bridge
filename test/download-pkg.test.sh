#!/bin/sh
set -eu

LC_ALL=C
umask 077

TEST_DIR=$(CDPATH= cd -P "$(dirname "$0")" && pwd)
REPO_ROOT=$(CDPATH= cd -P "${TEST_DIR}/.." && pwd)
DOWNLOAD_SCRIPT="${REPO_ROOT}/scripts/download-pkg.sh"
README_FILE="${REPO_ROOT}/README.md"

TEST_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/download-pkg-test.XXXXXXXX")
MOCK_BIN="${TEST_ROOT}/mock bin"
mkdir -p "$MOCK_BIN"

cleanup() {
  cleanup_status=$?
  set +e
  trap - 0 1 2 15
  rm -rf "$TEST_ROOT"
  exit "$cleanup_status"
}

trap cleanup 0
trap 'exit 129' 1
trap 'exit 130' 2
trap 'exit 143' 15

FAILED=0
PASSED=0
TEST_NUMBER=0

fail() {
  FAILED=1
  printf 'FAIL: %s\n' "$*" >&2
  if [ -n "${output_file:-}" ] && [ -f "$output_file" ]; then
    printf '%s\n' '--- command output ---' >&2
    cat "$output_file" >&2
    printf '%s\n' '--- end output ---' >&2
  fi
  exit 1
}

assert_file_contains() {
  assert_literal=$1
  assert_file=$2
  if ! grep -F -- "$assert_literal" "$assert_file" >/dev/null 2>&1; then
    fail "expected to find [$assert_literal] in $assert_file"
  fi
}

assert_file_not_contains() {
  assert_literal=$1
  assert_file=$2
  if grep -F -- "$assert_literal" "$assert_file" >/dev/null 2>&1; then
    fail "did not expect to find [$assert_literal] in $assert_file"
  fi
}

assert_text() {
  assert_label=$1
  assert_expected=$2
  assert_actual=$3
  if [ "$assert_actual" != "$assert_expected" ]; then
    fail "$assert_label: expected [$assert_expected], got [$assert_actual]"
  fi
}

cat >"${MOCK_BIN}/uname" <<'EOF'
#!/bin/sh
case "${1:-}" in
  -s)
    printf '%s\n' "Darwin"
    ;;
  -m)
    printf '%s\n' "${MOCK_UNAME_M:-arm64}"
    ;;
  *)
    printf 'unexpected uname invocation\n' >&2
    exit 90
    ;;
esac
EOF

cat >"${MOCK_BIN}/sysctl" <<'EOF'
#!/bin/sh
set -eu
key=""
for argument in "$@"; do
  key=$argument
done
case "$key" in
  sysctl.proc_translated)
    value=${MOCK_PROC_TRANSLATED:-__MISSING__}
    ;;
  hw.optional.arm64)
    value=${MOCK_ARM64_HARDWARE:-__MISSING__}
    ;;
  *)
    value="__MISSING__"
    ;;
esac
if [ "$value" = "__MISSING__" ]; then
  exit 1
fi
printf '%s\n' "$value"
EOF

cat >"${MOCK_BIN}/curl" <<'EOF'
#!/bin/sh
set -eu
output_path=""
previous=""
url=""
for argument in "$@"; do
  if [ "$previous" = "--output" ] || [ "$previous" = "-o" ]; then
    output_path=$argument
  fi
  previous=$argument
  url=$argument
done

if [ -n "${MOCK_CURL_LOG:-}" ]; then
  {
    printf 'CALL\n'
    for argument in "$@"; do
      printf 'ARG:%s\n' "$argument"
    done
    printf 'URL:%s\n' "$url"
  } >>"$MOCK_CURL_LOG"
fi

base_url="https://github.com/disdrug/lark_bridge/releases/download/v0.1.3"
case "$url" in
  "${base_url}/download-pkg.sh")
    kind="bootstrap"
    package_arch=""
    expected_name="download-pkg.sh"
    ;;
  "${base_url}/LarkBridge-0.1.3-macos-arm64.pkg")
    kind="package"
    package_arch="arm64"
    expected_name="LarkBridge-0.1.3-macos-arm64.pkg"
    ;;
  "${base_url}/LarkBridge-0.1.3-macos-arm64.pkg.sha256")
    kind="checksum"
    package_arch="arm64"
    expected_name="LarkBridge-0.1.3-macos-arm64.pkg"
    ;;
  "${base_url}/LarkBridge-0.1.3-macos-x64.pkg")
    kind="package"
    package_arch="x64"
    expected_name="LarkBridge-0.1.3-macos-x64.pkg"
    ;;
  "${base_url}/LarkBridge-0.1.3-macos-x64.pkg.sha256")
    kind="checksum"
    package_arch="x64"
    expected_name="LarkBridge-0.1.3-macos-x64.pkg"
    ;;
  *)
    printf 'unexpected curl URL: %s\n' "$url" >&2
    exit 90
    ;;
esac

if [ -z "$output_path" ]; then
  printf 'missing --output path\n' >&2
  exit 91
fi

if [ "$kind" = "bootstrap" ]; then
  case "${MOCK_BOOTSTRAP_MODE:-ok}" in
    ok)
      cp "$MOCK_DOWNLOAD_SCRIPT" "$output_path"
      ;;
    tamper)
      printf '%s\n' 'exit 0' >"$output_path"
      ;;
    fail)
      exit 22
      ;;
    *)
      printf 'unexpected bootstrap mode\n' >&2
      exit 93
      ;;
  esac
  exit 0
fi

case "${MOCK_CURL_FAIL_KIND:-}" in
  "$kind"|all)
    exit 22
    ;;
  redirect-loop)
    exit 47
    ;;
esac

if [ "$kind" = "package" ]; then
  printf 'mock %s package\n' "$package_arch" >"$output_path"
else
  expected_content=$(printf 'mock %s package\n' "$package_arch" | shasum -a 256)
  expected_hash=${expected_content%% *}
  sidecar_name=$expected_name
  line="${expected_hash}  ${sidecar_name}"
  case "${MOCK_BAD_SIDECAR:-}" in
    bad-hash)
      line="0000000000000000000000000000000000000000000000000000000000000000  ${sidecar_name}"
      ;;
    bad-name)
      line="${expected_hash}  larkBridge-0.1.3-macos-${package_arch}.pkg"
      ;;
    multiple-lines)
      line="${line}
extra"
      ;;
  esac
  printf '%s\n' "$line" >"$output_path"
fi

case "${MOCK_CURL_METADATA:-ok}" in
  ok)
    printf '200\nhttps://release-assets.githubusercontent.com/mock-asset\n'
    ;;
  bad-status)
    printf '302\nhttps://release-assets.githubusercontent.com/mock-asset\n'
    ;;
  bad-host)
    printf '200\nhttps://example.invalid/mock-asset\n'
    ;;
  *)
    printf 'unexpected metadata mode\n' >&2
    exit 92
    ;;
esac
EOF

cat >"${MOCK_BIN}/open" <<'EOF'
#!/bin/sh
set -eu
if [ -n "${MOCK_OPEN_LOG:-}" ]; then
  for argument in "$@"; do
    printf 'ARG:%s\n' "$argument" >>"$MOCK_OPEN_LOG"
  done
fi
exit "${MOCK_OPEN_EXIT:-0}"
EOF

chmod 755 "${MOCK_BIN}/uname" "${MOCK_BIN}/sysctl" "${MOCK_BIN}/curl" "${MOCK_BIN}/open"

begin_case() {
  TEST_NUMBER=$((TEST_NUMBER + 1))
  case_dir="${TEST_ROOT}/case with spaces ${TEST_NUMBER}"
  home_dir="${case_dir}/home with spaces"
  tmp_root="${case_dir}/tmp with spaces"
  downloads_dir="${home_dir}/Downloads"
  curl_log="${case_dir}/curl.log"
  open_log="${case_dir}/open.log"
  output_file="${case_dir}/output.log"
  mkdir -p "$home_dir" "$tmp_root"
  : >"$curl_log"
  : >"$open_log"
  : >"$output_file"

  uname_m="arm64"
  proc_translated="__MISSING__"
  arm64_hardware="__MISSING__"
  curl_fail_kind=""
  curl_metadata="ok"
  bad_sidecar=""
  open_exit="0"
  bootstrap_mode="ok"
}

run_test_command() {
  HOME="$home_dir" \
  TMPDIR="$tmp_root" \
  PATH="${MOCK_BIN}:/usr/bin:/bin:/usr/sbin:/sbin" \
  MOCK_UNAME_M="$uname_m" \
  MOCK_PROC_TRANSLATED="$proc_translated" \
  MOCK_ARM64_HARDWARE="$arm64_hardware" \
  MOCK_CURL_LOG="$curl_log" \
  MOCK_OPEN_LOG="$open_log" \
  MOCK_CURL_FAIL_KIND="$curl_fail_kind" \
  MOCK_CURL_METADATA="$curl_metadata" \
  MOCK_BAD_SIDECAR="$bad_sidecar" \
  MOCK_OPEN_EXIT="$open_exit" \
  MOCK_DOWNLOAD_SCRIPT="$DOWNLOAD_SCRIPT" \
  MOCK_BOOTSTRAP_MODE="$bootstrap_mode" \
  "$@"
}

run_download() {
  run_test_command sh "$DOWNLOAD_SCRIPT" "$@"
}

run_bootstrap() {
  run_test_command sh -c "$bootstrap_command"
}

expect_success() {
  expect_label=$1
  shift
  if ! run_download "$@" >"$output_file" 2>&1; then
    fail "$expect_label: command failed"
  fi
}

expect_failure() {
  expect_label=$1
  shift
  if run_download "$@" >"$output_file" 2>&1; then
    fail "$expect_label: command unexpectedly succeeded"
  fi
}

assert_not_opened() {
  if [ -s "$open_log" ]; then
    fail "open must not be called"
  fi
}

assert_opened() {
  expected_open=$1
  line_count=$(wc -l <"$open_log")
  assert_text "open argument count" "1" "$(printf '%s' "$line_count" | tr -d ' ')"
  actual_open=$(cat "$open_log")
  assert_text "open target" "ARG:${expected_open}" "$actual_open"
}

assert_temp_clean() {
  for leftover in "${tmp_root}"/lark-bridge-pkg.* "${tmp_root}"/larkbridge-download.*; do
    if [ -e "$leftover" ] || [ -L "$leftover" ]; then
      fail "temporary file was not cleaned up: $leftover"
    fi
  done
}

assert_package_content() {
  assert_path=$1
  assert_arch=$2
  [ -f "$assert_path" ] || fail "package was not saved: $assert_path"
  actual_content=$(cat "$assert_path")
  assert_text "saved package content" "mock ${assert_arch} package" "$actual_content"
}

assert_no_saved_package() {
  for candidate in "${downloads_dir}"/LarkBridge-0.1.3-macos-*.pkg; do
    if [ -e "$candidate" ] || [ -L "$candidate" ]; then
      fail "unexpected saved package after failure: $candidate"
    fi
  done
}

# 1. Contract checks: README pins the exact script hash and command shape.
begin_case
if ! sh -n "$DOWNLOAD_SCRIPT"; then
  fail "download-pkg.sh has invalid shell syntax"
fi
script_hash_output=$(shasum -a 256 "$DOWNLOAD_SCRIPT")
script_hash=${script_hash_output%% *}
assert_file_contains "$script_hash" "$README_FILE"
assert_file_contains "https://github.com/disdrug/lark_bridge/releases/download/v0.1.3/download-pkg.sh" "$README_FILE"
assert_file_contains "shasum -a 256 -c -" "$README_FILE"
if grep -E '^[[:space:]]*(sudo|xattr|spctl|installer)([[:space:]]|$)' "$DOWNLOAD_SCRIPT" >/dev/null 2>&1; then
  fail "download-pkg.sh must not invoke sudo, xattr, spctl, or installer"
fi
assert_file_contains 'open "$reserved_path"' "$DOWNLOAD_SCRIPT"
bootstrap_command=$(awk '
  /^## v0\.1\.3 内测：下载并打开 PKG$/ { in_section=1; next }
  in_section && /^```bash$/ { in_code=1; next }
  in_code && /^```$/ { exit }
  in_code { print }
' "$README_FILE")
if [ -z "$bootstrap_command" ]; then
  fail "README one-line bootstrap command was not found"
fi
PASSED=$((PASSED + 1))
printf 'ok %s - README pin, script contract, and syntax\n' "$TEST_NUMBER"

# 2. Native Apple Silicon download, verification, save, and default open.
begin_case
uname_m="arm64"
expect_success "native arm64"
package_path="${downloads_dir}/LarkBridge-0.1.3-macos-arm64.pkg"
assert_package_content "$package_path" "arm64"
assert_opened "$package_path"
assert_file_contains "URL:https://github.com/disdrug/lark_bridge/releases/download/v0.1.3/LarkBridge-0.1.3-macos-arm64.pkg" "$curl_log"
assert_file_contains "URL:https://github.com/disdrug/lark_bridge/releases/download/v0.1.3/LarkBridge-0.1.3-macos-arm64.pkg.sha256" "$curl_log"
assert_file_not_contains "macos-x64" "$curl_log"
assert_file_contains "--proto-redir" "$curl_log"
assert_file_contains "=https" "$curl_log"
assert_file_contains "--max-redirs" "$curl_log"
assert_temp_clean
PASSED=$((PASSED + 1))
printf 'ok %s - native arm64 default download and open\n' "$TEST_NUMBER"

# 3. Intel x64 with --download-only must not call open.
begin_case
uname_m="x86_64"
proc_translated="0"
arm64_hardware="0"
expect_success "Intel x64" --download-only
package_path="${downloads_dir}/LarkBridge-0.1.3-macos-x64.pkg"
assert_package_content "$package_path" "x64"
assert_not_opened
assert_file_contains "URL:https://github.com/disdrug/lark_bridge/releases/download/v0.1.3/LarkBridge-0.1.3-macos-x64.pkg" "$curl_log"
assert_file_not_contains "macos-arm64" "$curl_log"
assert_temp_clean
PASSED=$((PASSED + 1))
printf 'ok %s - Intel x64 with --download-only\n' "$TEST_NUMBER"

# 4. Rosetta reports x86_64 but must select physical Apple Silicon arm64.
begin_case
uname_m="x86_64"
proc_translated="1"
expect_success "Rosetta arm64" --download-only
package_path="${downloads_dir}/LarkBridge-0.1.3-macos-arm64.pkg"
assert_package_content "$package_path" "arm64"
assert_not_opened
assert_file_contains "LarkBridge-0.1.3-macos-arm64.pkg" "$curl_log"
assert_file_not_contains "macos-x64" "$curl_log"
assert_temp_clean
PASSED=$((PASSED + 1))
printf 'ok %s - Rosetta chooses arm64\n' "$TEST_NUMBER"

# 5. If proc_translated is unavailable, hw.optional.arm64 still selects physical arm64.
begin_case
uname_m="x86_64"
proc_translated="__MISSING__"
arm64_hardware="1"
expect_success "arm64 hardware fallback" --download-only
package_path="${downloads_dir}/LarkBridge-0.1.3-macos-arm64.pkg"
assert_package_content "$package_path" "arm64"
assert_temp_clean
PASSED=$((PASSED + 1))
printf 'ok %s - physical arm64 fallback detection\n' "$TEST_NUMBER"

# 6. Unknown architectures fail before any network request.
begin_case
uname_m="ppc64"
expect_failure "unknown architecture"
assert_not_opened
if [ -s "$curl_log" ]; then
  fail "unknown architecture must fail before curl"
fi
PASSED=$((PASSED + 1))
printf 'ok %s - unknown architecture rejected\n' "$TEST_NUMBER"

# 7. Package download failure must not open or save anything.
begin_case
curl_fail_kind="package"
expect_failure "package download failure"
assert_not_opened
assert_no_saved_package
assert_temp_clean
PASSED=$((PASSED + 1))
printf 'ok %s - package download failure does not open\n' "$TEST_NUMBER"

# 8. Sidecar download failure must not open or save anything.
begin_case
curl_fail_kind="checksum"
expect_failure "checksum download failure"
assert_not_opened
assert_no_saved_package
assert_temp_clean
PASSED=$((PASSED + 1))
printf 'ok %s - checksum download failure does not open\n' "$TEST_NUMBER"

# 9. SHA256 mismatch must not open or save anything.
begin_case
bad_sidecar="bad-hash"
expect_failure "checksum mismatch"
assert_not_opened
assert_no_saved_package
assert_temp_clean
assert_file_contains "SHA256" "$output_file"
PASSED=$((PASSED + 1))
printf 'ok %s - checksum mismatch does not open\n' "$TEST_NUMBER"

# 10. Sidecar filename comparison is case-sensitive.
begin_case
bad_sidecar="bad-name"
expect_failure "sidecar filename case mismatch"
assert_not_opened
assert_no_saved_package
assert_temp_clean
PASSED=$((PASSED + 1))
printf 'ok %s - sidecar filename must match exact case\n' "$TEST_NUMBER"

# 11. Sidecar must contain exactly one standard checksum line.
begin_case
bad_sidecar="multiple-lines"
expect_failure "multi-line sidecar"
assert_not_opened
assert_no_saved_package
assert_temp_clean
PASSED=$((PASSED + 1))
printf 'ok %s - malformed multi-line sidecar rejected\n' "$TEST_NUMBER"

# 12. A non-200 response is rejected even if curl exits successfully.
begin_case
curl_metadata="bad-status"
expect_failure "bad HTTP status"
assert_not_opened
assert_no_saved_package
assert_temp_clean
PASSED=$((PASSED + 1))
printf 'ok %s - non-200 response rejected\n' "$TEST_NUMBER"

# 13. A redirect outside the approved GitHub release hosts is rejected.
begin_case
curl_metadata="bad-host"
expect_failure "untrusted redirect host"
assert_not_opened
assert_no_saved_package
assert_temp_clean
assert_file_contains "GitHub HTTPS" "$output_file"
PASSED=$((PASSED + 1))
printf 'ok %s - untrusted redirect host rejected\n' "$TEST_NUMBER"

# 14. curl redirect-loop failure propagates without opening.
begin_case
curl_fail_kind="redirect-loop"
expect_failure "redirect loop"
assert_not_opened
assert_no_saved_package
assert_temp_clean
PASSED=$((PASSED + 1))
printf 'ok %s - redirect loop failure does not open\n' "$TEST_NUMBER"

# 15. Existing same-name file and symlink are preserved; a suffix path is used.
begin_case
uname_m="arm64"
mkdir -p "$downloads_dir"
existing_package="${downloads_dir}/LarkBridge-0.1.3-macos-arm64.pkg"
existing_suffix_package="${downloads_dir}/LarkBridge-0.1.3-macos-arm64-1.pkg"
symlink_target="${case_dir}/existing symlink target"
printf 'keep exact\n' >"$existing_package"
printf 'keep symlink target\n' >"$symlink_target"
ln -s "$symlink_target" "$existing_suffix_package"
expect_success "same-name preservation" --download-only
new_package="${downloads_dir}/LarkBridge-0.1.3-macos-arm64-2.pkg"
assert_package_content "$new_package" "arm64"
assert_text "existing exact file preserved" "keep exact" "$(cat "$existing_package")"
assert_text "symlink target preserved" "keep symlink target" "$(cat "$symlink_target")"
if [ ! -L "$existing_suffix_package" ]; then
  fail "existing symlink was replaced"
fi
assert_not_opened
assert_temp_clean
PASSED=$((PASSED + 1))
printf 'ok %s - spaced paths and same-name files preserved\n' "$TEST_NUMBER"

# 16. If open fails, the verified package remains available and the script fails.
begin_case
open_exit="1"
expect_failure "open failure"
package_path="${downloads_dir}/LarkBridge-0.1.3-macos-arm64.pkg"
assert_package_content "$package_path" "arm64"
assert_opened "$package_path"
assert_temp_clean
assert_file_contains "无法打开系统安装器" "$output_file"
PASSED=$((PASSED + 1))
printf 'ok %s - open failure keeps verified package\n' "$TEST_NUMBER"

# 17. Help and invalid options work without network access.
begin_case
expect_success "help" --help
assert_file_contains "用法：download-pkg.sh" "$output_file"
if [ -s "$curl_log" ]; then
  fail "help must not invoke curl"
fi
assert_not_opened
PASSED=$((PASSED + 1))
printf 'ok %s - help output\n' "$TEST_NUMBER"

begin_case
expect_failure "unknown option" --unexpected
if [ -s "$curl_log" ]; then
  fail "unknown option must not invoke curl"
fi
assert_not_opened
PASSED=$((PASSED + 1))
printf 'ok %s - unknown option rejected\n' "$TEST_NUMBER"

# 18. Execute the exact README one-line command with offline mocks.
begin_case
uname_m="arm64"
if ! run_bootstrap >"$output_file" 2>&1; then
  fail "README bootstrap success: command failed"
fi
package_path="${downloads_dir}/LarkBridge-0.1.3-macos-arm64.pkg"
assert_package_content "$package_path" "arm64"
assert_opened "$package_path"
assert_file_contains "download-pkg.sh" "$curl_log"
assert_file_contains "LarkBridge-0.1.3-macos-arm64.pkg" "$curl_log"
assert_temp_clean
PASSED=$((PASSED + 1))
printf 'ok %s - README one-line command succeeds end to end\n' "$TEST_NUMBER"

# 19. Bootstrap download failure must stop before execution.
begin_case
bootstrap_mode="fail"
if run_bootstrap >"$output_file" 2>&1; then
  fail "README bootstrap download failure: command unexpectedly succeeded"
fi
assert_not_opened
assert_no_saved_package
assert_temp_clean
assert_file_contains "download-pkg.sh" "$curl_log"
assert_file_not_contains "LarkBridge-0.1.3-macos-arm64.pkg" "$curl_log"
assert_file_not_contains "已检测到" "$output_file"
PASSED=$((PASSED + 1))
printf 'ok %s - README bootstrap download failure does not execute\n' "$TEST_NUMBER"

# 20. A tampered bootstrap script fails the pinned SHA256 check and is not run.
begin_case
bootstrap_mode="tamper"
if run_bootstrap >"$output_file" 2>&1; then
  fail "README bootstrap checksum failure: tampered script was accepted"
fi
assert_not_opened
assert_no_saved_package
assert_temp_clean
assert_file_contains "download-pkg.sh" "$curl_log"
assert_file_not_contains "LarkBridge-0.1.3-macos-arm64.pkg" "$curl_log"
assert_file_contains "FAILED" "$output_file"
PASSED=$((PASSED + 1))
printf 'ok %s - README bootstrap checksum rejects tampered script\n' "$TEST_NUMBER"

printf '\n全部通过：%s 个离线 mock 测试。\n' "$PASSED"