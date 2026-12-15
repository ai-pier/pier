#!/usr/bin/env bash
set -euo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
if ! command -v node >/dev/null 2>&1; then
  echo '请先安装 Node.js 24.12 或更高版本。' >&2
  exit 1
fi
cd -- "$script_dir"
if [[ "${1:-}" == --help || "${1:-}" == -h ]]; then
  echo 'bash start-device.sh [--no-open]'
  echo '安装、构建并启动 Pier。首次可粘贴链接配对，Ctrl+C 停止服务。'
  exit 0
fi
node -e 'const [major, minor] = process.versions.node.split(".").map(Number); if (major < 24 || (major === 24 && minor < 12)) { console.error("请先安装 Node.js 24.12 或更高版本。"); process.exitCode = 1; }'
package_manager=$(node -p 'require("./package.json").packageManager')
if command -v pnpm >/dev/null 2>&1 && [[ "pnpm@$(pnpm --version)" == "$package_manager" ]]; then
  package_command=(pnpm)
else
  package_command=(npx --yes "$package_manager")
fi
"${package_command[@]}" install --frozen-lockfile </dev/null
"${package_command[@]}" build </dev/null
exec node apps/daemon/src/cli.ts start "$@"
