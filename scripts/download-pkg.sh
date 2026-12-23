#!/bin/sh
set -eu

LC_ALL=C
umask 077

REPOSITORY="disdrug/lark_bridge"
RELEASE_TAG="v0.1.2"
RELEASE_VERSION="0.1.2"
RELEASE_BASE_URL="https://github.com/${REPOSITORY}/releases/download/${RELEASE_TAG}"
GITHUB_RELEASE_ASSET_PREFIX="https://release-assets.githubusercontent.com/"

download_only=0
tmp_dir=""
reserved_path=""
keep_reserved=0

cleanup() {
  cleanup_status=$?
  set +e
  trap - 0 1 2 15
  if [ -n "$reserved_path" ] && [ "$keep_reserved" -ne 1 ]; then
    rm -f "$reserved_path"
  fi
  if [ -n "$tmp_dir" ]; then
    rm -rf "$tmp_dir"
  fi
  exit "$cleanup_status"
}

trap cleanup 0
trap 'exit 129' 1
trap 'exit 130' 2
trap 'exit 143' 15

fail() {
  printf '错误：%s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<'EOF'
用法：download-pkg.sh [--download-only]

下载并校验 LarkBridge for Mac v0.1.2 内测 PKG，然后打开 macOS 系统安装器。

选项：
  --download-only  仅下载并校验 PKG，不打开系统安装器
  -h, --help       显示本帮助
EOF
}

if [ "$#" -gt 1 ]; then
  usage >&2
  exit 2
fi

if [ "$#" -eq 1 ]; then
  case "$1" in
    --download-only)
      download_only=1
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      usage >&2
      exit 2
      ;;
  esac
fi

for required_tool in curl shasum mktemp mkdir mv rm uname sysctl tr; do
  if ! command -v "$required_tool" >/dev/null 2>&1; then
    fail "缺少必需命令：$required_tool"
  fi
done

if [ "$(uname -s)" != "Darwin" ]; then
  fail "download-pkg.sh 仅支持 macOS"
fi

case "${HOME:-}" in
  /*) ;;
  *) fail "HOME 必须是绝对路径" ;;
esac

downloads_dir="${HOME}/Downloads"

machine=$(uname -m)
package_arch=""
arch_description=""
case "$machine" in
  arm64)
    package_arch="arm64"
    arch_description="Apple Silicon"
    ;;
  x86_64)
    proc_translated=$(sysctl -in sysctl.proc_translated 2>/dev/null || true)
    if [ "$proc_translated" = "1" ]; then
      package_arch="arm64"
      arch_description="Apple Silicon（通过 Rosetta 运行）"
    else
      arm64_hardware=$(sysctl -in hw.optional.arm64 2>/dev/null || true)
      if [ "$arm64_hardware" = "1" ]; then
        package_arch="arm64"
        arch_description="Apple Silicon"
      else
        package_arch="x64"
        arch_description="Intel Mac"
      fi
    fi
    ;;
  *)
    fail "无法识别 Mac 芯片架构：$machine"
    ;;
esac

package_name="LarkBridge-${RELEASE_VERSION}-macos-${package_arch}.pkg"
checksum_name="${package_name}.sha256"
package_url="${RELEASE_BASE_URL}/${package_name}"
checksum_url="${RELEASE_BASE_URL}/${checksum_name}"

temp_parent=${TMPDIR:-/tmp}
case "$temp_parent" in
  /*) ;;
  *) temp_parent="/tmp" ;;
esac
while [ "$temp_parent" != "/" ] && [ "${temp_parent%/}" != "$temp_parent" ]; do
  temp_parent=${temp_parent%/}
done

tmp_dir=$(mktemp -d "${temp_parent}/lark-bridge-pkg.XXXXXX") ||
  fail "无法创建安全临时目录"

staged_package="${tmp_dir}/${package_name}"
staged_checksum="${tmp_dir}/${checksum_name}"

download_file() {
  download_label=$1
  download_url=$2
  download_output=$3
  download_expected_name=$4
  download_trace="${tmp_dir}/curl-${download_label}.response"

  if ! curl -q -fsSL \
    --proto '=https' \
    --proto-redir '=https' \
    --max-redirs 5 \
    --connect-timeout 20 \
    --output "$download_output" \
    --write-out '%{http_code}\n%{url_effective}\n' \
    "$download_url" >"$download_trace"; then
    printf '错误：下载%s失败，请检查网络、GitHub 可用性或重定向状态\n' "$download_label" >&2
    return 1
  fi

  download_code=""
  download_effective_url=""
  if ! exec 4<"$download_trace"; then
    printf '错误：无法读取%s下载响应元数据\n' "$download_label" >&2
    return 1
  fi
  if ! IFS= read -r download_code <&4; then
    exec 4<&-
    printf '错误：无法读取%s下载响应状态\n' "$download_label" >&2
    return 1
  fi
  if ! IFS= read -r download_effective_url <&4; then
    exec 4<&-
    printf '错误：无法读取%s最终下载地址\n' "$download_label" >&2
    return 1
  fi
  exec 4<&-

  if [ "$download_code" != "200" ]; then
    printf '错误：%s下载返回异常 HTTP 状态：%s\n' "$download_label" "$download_code" >&2
    return 1
  fi

  case "$download_effective_url" in
    "${RELEASE_BASE_URL}/${download_expected_name}")
      ;;
    "${GITHUB_RELEASE_ASSET_PREFIX}"*)
      ;;
    *)
      printf '错误：%s最终下载地址不是受信任的 GitHub HTTPS 发布地址\n' "$download_label" >&2
      return 1
      ;;
  esac
}

verify_package() {
  verify_expected_name=$1
  verify_line=""
  verify_extra=""
  verify_expected_hash=""
  verify_sidecar_name=""
  verify_actual_hash=""

  if ! exec 3<"$staged_checksum"; then
    return 1
  fi
  if ! IFS= read -r verify_line <&3; then
    exec 3<&-
    return 1
  fi
  if IFS= read -r verify_extra <&3; then
    exec 3<&-
    return 1
  fi
  exec 3<&-

  case "$verify_line" in
    *"  ${verify_expected_name}") ;;
    *) return 1 ;;
  esac

  verify_expected_hash=${verify_line%%  *}
  verify_sidecar_name=${verify_line#*  }
  if [ "$verify_sidecar_name" != "$verify_expected_name" ]; then
    return 1
  fi
  if [ "${#verify_expected_hash}" -ne 64 ]; then
    return 1
  fi
  case "$verify_expected_hash" in
    *[!0-9a-fA-F]*) return 1 ;;
  esac
  verify_expected_hash=$(printf '%s' "$verify_expected_hash" | tr 'ABCDEF' 'abcdef')

  if ! verify_actual_hash=$(shasum -a 256 "$staged_package"); then
    return 1
  fi
  verify_actual_hash=${verify_actual_hash%% *}
  if [ "${#verify_actual_hash}" -ne 64 ]; then
    return 1
  fi
  case "$verify_actual_hash" in
    *[!0-9a-fA-F]*) return 1 ;;
  esac
  verify_actual_hash=$(printf '%s' "$verify_actual_hash" | tr 'ABCDEF' 'abcdef')

  [ "$verify_actual_hash" = "$verify_expected_hash" ]
}

reserve_destination() {
  reserve_attempt=0
  reserve_stem=${package_name%.pkg}
  while [ "$reserve_attempt" -lt 1000 ]; do
    if [ "$reserve_attempt" -eq 0 ]; then
      reserve_candidate="${downloads_dir}/${package_name}"
    else
      reserve_candidate="${downloads_dir}/${reserve_stem}-${reserve_attempt}.pkg"
    fi

    if ( set -C; : >"$reserve_candidate" ) 2>/dev/null; then
      reserved_path=$reserve_candidate
      return 0
    fi
    if [ -e "$reserve_candidate" ] || [ -L "$reserve_candidate" ]; then
      reserve_attempt=$((reserve_attempt + 1))
      continue
    fi
    fail "无法在下载目录创建目标文件：$downloads_dir"
  done
  fail "下载目录中同名文件过多，未覆盖现有文件"
}

printf '已检测到 %s，选择 %s。\n' "$arch_description" "$package_name"

if ! download_file "PKG" "$package_url" "$staged_package" "$package_name"; then
  exit 1
fi
if [ ! -s "$staged_package" ]; then
  printf '错误：下载的 PKG 为空文件\n' >&2
  exit 1
fi

if ! download_file "SHA256 校验文件" "$checksum_url" "$staged_checksum" "$checksum_name"; then
  exit 1
fi

if ! verify_package "$package_name"; then
  printf '错误：%s 的 SHA256 校验失败，未打开安装器\n' "$package_name" >&2
  exit 1
fi

mkdir -p "$downloads_dir" || fail "无法创建下载目录：$downloads_dir"
reserve_destination

if ! mv -f "$staged_package" "$reserved_path"; then
  printf '错误：无法保存已校验的 PKG 到 %s\n' "$reserved_path" >&2
  exit 1
fi
keep_reserved=1

if [ "$download_only" -eq 1 ]; then
  printf '已下载并通过 SHA256 校验：%s\n' "$reserved_path"
  printf '仅下载模式，未打开系统安装器。\n'
  exit 0
fi

if ! command -v open >/dev/null 2>&1; then
  fail "缺少系统 open 命令，已保存的 PKG：$reserved_path"
fi

printf '已下载并通过 SHA256 校验：%s\n' "$reserved_path"
printf '正在交给 macOS 系统安装器打开，不执行静默安装，也不使用 sudo。\n'
if ! open "$reserved_path"; then
  printf '错误：无法打开系统安装器，已保存的 PKG：%s\n' "$reserved_path" >&2
  exit 1
fi

printf '安装完成后，请从“应用程序”打开一次 LarkBridge 完成登录与配置。\n'
printf '该内测包未签名、未公证；若被 Gatekeeper 或公司设备策略拦截，请按组织要求处理，本脚本不会绕过安全检查。\n'