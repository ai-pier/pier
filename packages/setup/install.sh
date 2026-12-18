#!/usr/bin/env bash
set -euo pipefail
umask 077

readonly node_version=24.17.0
registry=${PIER_NPM_REGISTRY:-https://registry.npmjs.org}
runtime_mirror=${PIER_NODE_MIRROR:-https://nodejs.org/dist}
cli_version=${PIER_CLI_VERSION:-latest}
readonly install_root=${PIER_INSTALL_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/ai-pier}
runtime_stage=''
cli_stage=''

hub_origin=''
pair_code=''
invitation_link=''
enroll_token=''
device_name=''
cert_pin=''
install_only=0
passthrough_args=()

cleanup() {
  if [[ -n "$runtime_stage" ]]; then rm -rf -- "$runtime_stage"; fi
  if [[ -n "$cli_stage" ]]; then rm -rf -- "$cli_stage"; fi
}
trap cleanup EXIT

fail() {
  printf '%s\n' "$1" >&2
  exit 1
}

usage() {
  cat <<'EOF'
Usage: install.sh [options]

Options:
  --hub <origin>          Hub URL to pair with after installation (supports path-prefix reverse proxies)
  --pair <code>           One-time pairing code from the Hub (requires --hub)
  --invitation <link>     Full pier://pair invitation link
  --token <token>         Bearer token for direct Hub enrollment (requires --hub)
  --name <name>           Optional device display name
  --pin <sha256>          Optional HTTPS certificate SHA-256 fingerprint
  --registry <url>        npm registry URL (default: https://registry.npmjs.org)
  --node-mirror <url>     Node.js download mirror (default: https://nodejs.org/dist)
  --cli-version <ver>     @ai-pier/cli version or dist-tag when installing from npm
  --install-only          Prepare Node 24 and install @ai-pier/cli without starting Pier
  --no-open               Do not open browser when launching standalone workspace
  -h, --help              Show this help message
EOF
}

require_value() {
  if [[ $# -lt 2 || -z "$2" || "$2" == -* ]]; then
    fail "参数 $1 缺少有效取值。"
  fi
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    --hub)
      require_value "$@"
      hub_origin=$2
      shift 2
      ;;
    --hub=*)
      hub_origin=${1#*=}
      [[ -n "$hub_origin" ]] || fail '参数 --hub 缺少有效取值。'
      shift
      ;;
    --pair)
      require_value "$@"
      pair_code=$2
      shift 2
      ;;
    --pair=*)
      pair_code=${1#*=}
      [[ -n "$pair_code" ]] || fail '参数 --pair 缺少有效取值。'
      shift
      ;;
    --invitation)
      require_value "$@"
      invitation_link=$2
      shift 2
      ;;
    --invitation=*)
      invitation_link=${1#*=}
      [[ -n "$invitation_link" ]] || fail '参数 --invitation 缺少有效取值。'
      shift
      ;;
    --token)
      require_value "$@"
      enroll_token=$2
      shift 2
      ;;
    --token=*)
      enroll_token=${1#*=}
      [[ -n "$enroll_token" ]] || fail '参数 --token 缺少有效取值。'
      shift
      ;;
    --name)
      require_value "$@"
      device_name=$2
      shift 2
      ;;
    --name=*)
      device_name=${1#*=}
      [[ -n "$device_name" ]] || fail '参数 --name 缺少有效取值。'
      shift
      ;;
    --pin)
      require_value "$@"
      cert_pin=$2
      shift 2
      ;;
    --pin=*)
      cert_pin=${1#*=}
      [[ -n "$cert_pin" ]] || fail '参数 --pin 缺少有效取值。'
      shift
      ;;
    --registry)
      require_value "$@"
      registry=$2
      shift 2
      ;;
    --registry=*)
      registry=${1#*=}
      [[ -n "$registry" ]] || fail '参数 --registry 缺少有效取值。'
      shift
      ;;
    --node-mirror)
      require_value "$@"
      runtime_mirror=$2
      shift 2
      ;;
    --node-mirror=*)
      runtime_mirror=${1#*=}
      [[ -n "$runtime_mirror" ]] || fail '参数 --node-mirror 缺少有效取值。'
      shift
      ;;
    --cli-version)
      require_value "$@"
      cli_version=$2
      shift 2
      ;;
    --cli-version=*)
      cli_version=${1#*=}
      [[ -n "$cli_version" ]] || fail '参数 --cli-version 缺少有效取值。'
      shift
      ;;
    --install-only)
      install_only=1
      shift
      ;;
    --)
      shift
      while [[ $# -gt 0 ]]; do
        passthrough_args+=("$1")
        shift
      done
      ;;
    *)
      passthrough_args+=("$1")
      shift
      ;;
  esac
done

if [[ -n "$pair_code" && -z "$hub_origin" ]]; then
  fail '参数 --pair 必须与 --hub <origin> 同时提供。'
fi
if [[ -n "$enroll_token" && -z "$hub_origin" ]]; then
  fail '参数 --token 必须与 --hub <origin> 同时提供。'
fi

checksum256() {
  local result
  if command -v shasum >/dev/null 2>&1; then
    result=$(shasum -a 256 "$1") || return
  else
    result=$(sha256sum "$1") || return
  fi
  printf '%s\n' "${result%% *}"
}

case "$(uname -s)/$(uname -m)" in
  Darwin/arm64)
    target=darwin-arm64
    runtime_sha=4fc3266a3702eebc39cc37661cf4eeceeade307e242ab64e4d7ce7949197e11f
    ;;
  Darwin/x86_64)
    target=darwin-x64
    runtime_sha=80da552fe037290cb130e9dea590f5eeeb7aa450636f0c89ab41415511c1ec27
    ;;
  Linux/aarch64|Linux/arm64)
    target=linux-arm64
    runtime_sha=faa0d59ba7fe7045c950ed09b190578fb8eee73e4358686d38fcc99ca58c1480
    ;;
  Linux/x86_64)
    target=linux-x64
    runtime_sha=e0472427aa791ad80bdc426ff7cc73cdd28ed0f616d1ff9689a23a7f47f1265f
    ;;
  *) fail '当前安装包适用于 macOS 和 Linux 的 Intel 或 ARM 64 位电脑。' ;;
esac

script_source="${BASH_SOURCE[0]:-}"
if [[ -n "$script_source" && -e "$script_source" ]]; then
  script_dir=$(cd -- "$(dirname -- "$script_source")" && pwd -P)
else
  script_dir="$PWD"
fi
cli_package=''
cli_from_registry=0
if [[ -n "${PIER_CLI_PACKAGE:-}" ]]; then
  [[ -f "$PIER_CLI_PACKAGE" ]] || fail '找不到 PIER_CLI_PACKAGE 指定的 Pier CLI 安装包。'
  cli_package=$(cd -- "$(dirname -- "$PIER_CLI_PACKAGE")" && printf '%s/%s\n' "$(pwd -P)" "$(basename -- "$PIER_CLI_PACKAGE")")
  cli_digest=$(checksum256 "$cli_package") || fail '无法读取 Pier CLI 安装包。'
else
  for candidate in "$script_dir"/ai-pier-cli-*.tgz; do
    if [[ -f "$candidate" ]]; then
      cli_package=$(cd -- "$(dirname -- "$candidate")" && printf '%s/%s\n' "$(pwd -P)" "$(basename -- "$candidate")")
      cli_digest=$(checksum256 "$cli_package") || fail '无法读取 Pier CLI 安装包。'
      break
    fi
  done
fi

if [[ -z "$cli_package" ]]; then
  cli_package="@ai-pier/cli@${cli_version}"
  cli_from_registry=1
  cli_digest=$(printf '%s|%s' "$cli_package" "$registry" | checksum256 -)
fi

module_dir=${PIER_RUNTIME_PACKAGE_DIR:-$script_dir}
module_dir=$(cd -- "$module_dir" && pwd -P) || fail '找不到运行时安装包目录。'
extra_scopes=()
if [[ -n "${PIER_EXTRA_RUNTIME_SCOPES:-}" ]]; then
  IFS=',' read -r -a raw_scopes <<< "$PIER_EXTRA_RUNTIME_SCOPES"
  for scope in "${raw_scopes[@]}"; do
    scope=${scope#@}
    scope=${scope// /}
    [[ -n "$scope" ]] && extra_scopes+=("$scope")
  done
fi
module_packages=()
package_digests=$cli_digest
for package in "$module_dir"/ai-pier-runtime-*.tgz; do
  [[ -f "$package" ]] || continue
  module_packages+=("$package")
  package_digests="$package_digests $(checksum256 "$package")"
done
for scope in "${extra_scopes[@]+"${extra_scopes[@]}"}"; do
  for package in "$module_dir"/"$scope"-runtime-*.tgz; do
    [[ -f "$package" ]] || continue
    module_packages+=("$package")
    package_digests="$package_digests $(checksum256 "$package")"
  done
done

mkdir -p -- "$install_root" || fail '无法创建 Pier 安装目录。'
install_root_path=$(cd -- "$install_root" && pwd -P)
if [[ "$target" == darwin-* ]]; then
  install_mode=$(stat -f %Lp "$install_root_path")
else
  install_mode=$(stat -c %a "$install_root_path")
fi
[[ -O "$install_root_path" ]] && (( (8#$install_mode & 077) == 0 )) || fail 'Pier 安装目录必须是当前用户的私有目录。'
readonly runtime="$install_root_path/runtime-$node_version-$target"
if [[ "$package_digests" == "$cli_digest" ]]; then
  release_digest=$cli_digest
else
  release_digest=$(printf '%s' "$package_digests" | checksum256 -)
fi
release="$install_root_path/pier-$release_digest-$target"
readonly bin_path='node_modules/@ai-pier/cli/apps/daemon/src/cli.js'

compatible_node() {
  [[ -n "$1" && -x "$1" ]] && "$1" -e '
    const [major, minor] = process.versions.node.split(".").map(Number);
    if (major < 24 || (major === 24 && minor < 12)) process.exit(1);
    if (process.platform + "-" + process.arch !== process.argv[1]) process.exit(1);
    require("node:sqlite");
  ' "$target" >/dev/null 2>&1
}

# Publish a completed directory without replacing an installation won by another process.
publish() {
  if [[ -e "$2" && ! -L "$2" ]]; then fail '安装目录已被占用。'; fi
  ln -sn -- "$1" "$2" 2>/dev/null
}

prepare_runtime() {
  if compatible_node "$runtime/bin/node"; then return; fi
  if [[ -e "$runtime" || -L "$runtime" ]]; then fail 'Pier 运行环境不完整，无法启动。'; fi
  printf '%s\n' '正在为这台设备准备 Pier 运行环境…'
  runtime_stage=$(mktemp -d "$install_root_path/.runtime.XXXXXXXX")
  local asset="node-v$node_version-$target.tar.gz"
  local download="$runtime_stage/runtime.tar.gz"
  # The checksum is pinned to the upstream release's SHASUMS256.txt.
  curl --proto '=https' -fsSL --connect-timeout 15 --max-time 180 \
    "$runtime_mirror/v$node_version/$asset" -o "$download" \
    || fail '无法下载 Pier 运行环境，请检查网络连接。'
  [[ "$(checksum256 "$download")" == "$runtime_sha" ]] || fail '下载文件校验失败，请重新运行安装命令。'
  tar -xzf "$download" -C "$runtime_stage" --strip-components=1
  rm -- "$download"
  compatible_node "$runtime_stage/bin/node" || fail '下载的运行环境无法在这台设备上启动。'
  if publish "$runtime_stage" "$runtime"; then runtime_stage=''; fi
  compatible_node "$runtime/bin/node" || fail '无法保存 Pier 运行环境。'
}

node_bin=$(type -P node || true)
npm_bin=$(type -P npm || true)
need_install=0
if [[ "$cli_from_registry" -eq 1 || ! -f "$release/$bin_path" ]]; then
  need_install=1
fi
if ! compatible_node "$node_bin" || {
  [[ "$need_install" -eq 1 ]] && { [[ -z "$npm_bin" || ! -x "$npm_bin" ]] || ! "$npm_bin" --version >/dev/null 2>&1; }
}; then
  prepare_runtime
  node_bin="$runtime/bin/node"
  npm_bin="$runtime/bin/npm"
fi
export PATH="$(dirname -- "$node_bin"):$PATH"

if [[ "$need_install" -eq 1 ]]; then
  if [[ "$cli_from_registry" -eq 0 && ( -e "$release" || -L "$release" ) ]]; then
    fail 'Pier 安装不完整，无法启动。'
  fi
  printf '%s\n' '正在安装 Pier…'
  cli_stage=$(mktemp -d "$install_root_path/.pier.XXXXXXXX")
  install_log=$(mktemp "$install_root_path/install.XXXXXXXX.log")
  # npm searches ancestor directories for a project even after cd. Pin the
  # install so a parent package.json cannot receive Pier's dependencies.
  printf '%s\n' '{"private":true}' >"$cli_stage/package.json"
  if ! (cd -- "$cli_stage" && "$npm_bin" install --prefix "$cli_stage" --cache "$install_root_path/cache" \
      --registry "$registry" --package-lock=true --omit=dev --no-audit --no-fund --no-progress --loglevel=error \
      "$cli_package" ${module_packages[@]+"${module_packages[@]}"}) </dev/null >"$install_log" 2>&1; then
    fail "安装未完成。请检查网络连接和安装包。诊断日志 $install_log"
  fi
  [[ -f "$cli_stage/$bin_path" ]] || fail '安装包缺少 Pier 启动文件。'
  if [[ "$cli_from_registry" -eq 1 && -f "$cli_stage/package-lock.json" ]]; then
    lock_digest=$(checksum256 "$cli_stage/package-lock.json") || fail '无法校验 Pier 安装锁文件。'
    if [[ "$package_digests" == "$cli_digest" ]]; then
      release_digest=$lock_digest
    else
      release_digest=$(printf '%s %s' "$lock_digest" "${package_digests#"$cli_digest"}" | checksum256 -)
    fi
    release="$install_root_path/pier-$release_digest-$target"
  fi
  if [[ ! -f "$release/$bin_path" ]]; then
    if [[ -e "$release" || -L "$release" ]]; then fail 'Pier 安装不完整，无法启动。'; fi
    if [[ "$package_digests" != "$cli_digest" ]]; then
      "$node_bin" --input-type=module - "$cli_stage" "$release" "${#module_packages[@]}" <<'NODE'
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [, , stage, release, expected] = process.argv;
const extraScopes = (process.env.PIER_EXTRA_RUNTIME_SCOPES || '')
  .split(',')
  .map((s) => s.trim().replace(/^@/, ''))
  .filter(Boolean)
  .map((s) => `node_modules/@${s}`);
const namespaces = [...new Set(['node_modules/@ai-pier', ...extraScopes])];
const runtimes = namespaces.flatMap((namespace) =>
  existsSync(join(stage, namespace))
    ? readdirSync(join(stage, namespace))
        .filter((name) => name.startsWith('runtime-'))
        .map((name) => ({ namespace, name }))
    : [],
);
if (runtimes.length !== Number(expected))
  throw new Error(`运行时安装包数量不符：预期 ${expected}，实际 ${runtimes.length}。`);
if (new Set(runtimes.map(({ name }) => name)).size !== runtimes.length)
  throw new Error('同一运行时不能在多个 scope 重复安装。');
const config = runtimes.map(({ namespace, name }) => ({
  module: join(release, namespace, name, 'index.js'),
}));
writeFileSync(join(stage, 'runtimes.json'), JSON.stringify(config, null, 2));
NODE
    fi
    if publish "$cli_stage" "$release"; then cli_stage=''; fi
  fi
  [[ -f "$release/$bin_path" ]] || fail '无法保存 Pier 安装结果。'
  rm -- "$install_log"
fi

# Publish a managed `pier` shim under $install_root_path/bin/pier so subsequent
# CLI commands (`pier status`, `pier doctor`, `pier upgrade`) work out of the box.
shim_dir="$install_root_path/bin"
mkdir -p -- "$shim_dir"
shim_tmp=$(mktemp "$shim_dir/.pier.XXXXXXXX")
cat >"$shim_tmp" <<SHIM
#!/usr/bin/env bash
# ai-pier-managed-shim
set -euo pipefail
export PATH="$(dirname -- "$node_bin"):\$PATH"
exec "$node_bin" "$release/$bin_path" "\$@"
SHIM
chmod 0755 "$shim_tmp"
mv -f "$shim_tmp" "$shim_dir/pier"

cleanup
trap - EXIT
export PIER_LOG_LEVEL=${PIER_LOG_LEVEL:-warn}
if [[ -z "${PIER_RUNTIME_CONFIG:-}" && -f "$release/runtimes.json" ]]; then
  export PIER_RUNTIME_CONFIG="$release/runtimes.json"
fi

if [[ "$install_only" -eq 1 || "${PIER_SETUP_INSTALL_ONLY:-0}" == "1" ]]; then
  if [[ -n "${PIER_SETUP_META_FILE:-}" ]]; then
    "$node_bin" --input-type=module - "$PIER_SETUP_META_FILE" "$node_bin" "$release/$bin_path" "$release" "$install_root_path" <<'NODE'
import { writeFileSync } from 'node:fs';
const [, , metaFile, nodeBin, cliBin, releaseDir, installRoot] = process.argv;
writeFileSync(
  metaFile,
  JSON.stringify({ nodeBin, cliBin, releaseDir, installRoot }, null, 2),
  { mode: 0o600 },
);
NODE
  fi
  exit 0
fi

if [[ -n "$hub_origin" || -n "$invitation_link" ]]; then
  connect_args=(connect)
  if [[ -n "$hub_origin" ]]; then connect_args+=(--hub "$hub_origin"); fi
  if [[ -n "$pair_code" ]]; then connect_args+=(--pair "$pair_code"); fi
  if [[ -n "$invitation_link" ]]; then connect_args+=(--invitation "$invitation_link"); fi
  if [[ -n "$enroll_token" ]]; then connect_args+=(--token "$enroll_token"); fi
  if [[ -n "$device_name" ]]; then connect_args+=(--name "$device_name"); fi
  if [[ -n "$cert_pin" ]]; then connect_args+=(--pin "$cert_pin"); fi
  printf '%s\n' '正在连接 Pier 汇总中心…'
  exec "$node_bin" "$release/$bin_path" "${connect_args[@]}" "${passthrough_args[@]+"${passthrough_args[@]}"}"
fi

if [[ -n "${SSH_CONNECTION:-}${SSH_CLIENT:-}${SSH_TTY:-}" ]]; then
  has_no_open=0
  for arg in "${passthrough_args[@]+"${passthrough_args[@]}"}"; do
    if [[ "$arg" == "--no-open" ]]; then
      has_no_open=1
      break
    fi
  done
  if [[ "$has_no_open" -eq 0 ]]; then
    passthrough_args+=(--no-open)
  fi
fi

printf '%s\n' '正在打开 Pier…'
exec "$node_bin" "$release/$bin_path" start "${passthrough_args[@]+"${passthrough_args[@]}"}"
