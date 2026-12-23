larkbridge_macho_supports_arch() {
  _lb_macho_file=$1
  _lb_macho_expected=$2
  _lb_macho_header=$(/usr/bin/od -A n -t x1 -N 8 "$_lb_macho_file" 2>/dev/null || true)
  set -- $_lb_macho_header
  if [ "$#" -lt 8 ]; then
    return 2
  fi

  case "$1:$2:$3:$4" in
    cf:fa:ed:fe)
      case "$5:$6:$7:$8" in
        0c:00:00:01) _lb_macho_arch=arm64 ;;
        07:00:00:01) _lb_macho_arch=x86_64 ;;
        *) return 1 ;;
      esac
      if [ "$_lb_macho_arch" = "$_lb_macho_expected" ]; then
        return 0
      fi
      return 1
      ;;
    fe:ed:fa:cf)
      case "$5:$6:$7:$8" in
        01:00:00:0c) _lb_macho_arch=arm64 ;;
        01:00:00:07) _lb_macho_arch=x86_64 ;;
        *) return 1 ;;
      esac
      if [ "$_lb_macho_arch" = "$_lb_macho_expected" ]; then
        return 0
      fi
      return 1
      ;;
    ca:fe:ba:be)
      _lb_macho_entry_size=20
      ;;
    ca:fe:ba:bf)
      _lb_macho_entry_size=32
      ;;
    *)
      return 2
      ;;
  esac

  _lb_macho_count=$((0x$5$6$7$8))
  if [ "$_lb_macho_count" -lt 1 ] || [ "$_lb_macho_count" -gt 64 ]; then
    return 2
  fi
  _lb_macho_index=0
  _lb_macho_offset=8
  while [ "$_lb_macho_index" -lt "$_lb_macho_count" ]; do
    _lb_macho_entry=$(/usr/bin/od -A n -t x1 -j "$_lb_macho_offset" -N 4 "$_lb_macho_file" 2>/dev/null || true)
    set -- $_lb_macho_entry
    if [ "$#" -ne 4 ]; then
      return 2
    fi
    case "$1:$2:$3:$4" in
      01:00:00:0c) _lb_macho_arch=arm64 ;;
      01:00:00:07) _lb_macho_arch=x86_64 ;;
      *) _lb_macho_arch=unknown ;;
    esac
    if [ "$_lb_macho_arch" = "$_lb_macho_expected" ]; then
      return 0
    fi
    _lb_macho_index=$((_lb_macho_index + 1))
    _lb_macho_offset=$((_lb_macho_offset + _lb_macho_entry_size))
  done
  return 1
}

resolve_larkbridge_node() {
  _lb_root=$1
  _lb_bundled_node=$_lb_root/runtime/bin/node
  _lb_manifest=$_lb_root/offline-manifest.json
  _lb_runtime=$_lb_root/runtime

  if [ -e "$_lb_manifest" ] || [ -e "$_lb_bundled_node" ] || [ -d "$_lb_runtime" ]; then
    if [ ! -f "$_lb_bundled_node" ] || [ ! -x "$_lb_bundled_node" ]; then
      echo "Error: offline package is missing executable runtime/bin/node." >&2
      return 1
    fi

    _lb_machine=$(uname -m 2>/dev/null || true)
    _lb_arm64_optional=$(/usr/sbin/sysctl -n hw.optional.arm64 2>/dev/null || true)
    if [ "$_lb_arm64_optional" = "1" ] || [ "$_lb_machine" = "arm64" ]; then
      _lb_expected_arch=arm64
    elif [ "$_lb_machine" = "x86_64" ] || [ "$_lb_machine" = "amd64" ]; then
      _lb_expected_arch=x86_64
    else
      echo "Error: unable to determine this Mac architecture." >&2
      return 1
    fi

    if larkbridge_macho_supports_arch "$_lb_bundled_node" "$_lb_expected_arch"; then
      :
    else
      _lb_arch_status=$?
      if [ "$_lb_arch_status" -eq 1 ]; then
        echo "Error: offline package architecture does not match this Mac." >&2
      else
        echo "Error: offline runtime/bin/node is not a valid Mach-O executable." >&2
      fi
      return 1
    fi
    printf '%s\n' "$_lb_bundled_node"
    return 0
  fi

  _lb_system_node=$(command -v node 2>/dev/null || true)
  if [ -z "$_lb_system_node" ]; then
    echo "Error: Node.js >=22.12.0 is required." >&2
    return 1
  fi
  printf '%s\n' "$_lb_system_node"
}
