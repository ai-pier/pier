# @ai-pier/setup (One-Command Installer)

**English** · [简体中文](#中文说明) · [Home](../../README.md) · [Multi-Device Guide](../../docs/multi-device.en.md)

Portable one-command setup CLI and bootstrap script (`npx @ai-pier/setup` / `install.sh`) for **macOS and Linux (x64 & arm64)**. Compatible with Node.js `>= 18` at invocation time: reuses an existing Node.js `>= 24.12` runtime or automatically downloads an isolated Node 24 runtime, installs `@ai-pier/cli`, and optionally pairs the device with a Hub in one step.

## Quick Start (Online via npm)

```sh
# Install & pair directly with a managed Hub (root domain or reverse-proxy path prefix)
npx @ai-pier/setup --hub https://hub.example.com --pair ABCD-1234
npx @ai-pier/setup --hub https://hub.example.com/pier-hub --pair ABCD-1234

# Install & start a standalone local Pier workspace (headless SSH)
npx @ai-pier/setup --no-open

# Custom npm registry or Node.js binary mirror
npx @ai-pier/setup --registry https://registry.npmmirror.com --hub https://hub.example.com --pair ABCD-1234
```

## Offline / Local Tarball Mode

```sh
# 1. Build tarballs in the source repository
pnpm install --frozen-lockfile
PIER_PACKAGE_VERSION=0.9.4 pnpm pack:distribution

# 2. Copy dist/packages/ai-pier-cli-0.9.4.tgz, packages/setup/install.sh,
#    and any desired ai-pier-runtime-*.tgz tarballs into one directory on the target host

# 3. Run the installer (add --no-open on headless SSH machines, or --hub/--pair to pair immediately)
bash install.sh --no-open
```

---

## 中文说明

适用于 Intel 与 ARM 64 位 macOS / Linux 的一键引导包（支持 `npx @ai-pier/setup` 与离线 `install.sh`）。入口脚本零第三方依赖且兼容 Node.js 18/20/22/24，会自动检测本机 Node.js `>= 24.12` 或下载隔离的 Node 24 运行环境，安装 `@ai-pier/cli` 并在传入 `--hub` / `--pair` 时自动完成入网配对。

```sh
# 一键安装并配对接入汇总中心（支持根域名或反代路径前缀）
npx @ai-pier/setup --hub https://hub.example.com --pair ABCD-1234
npx @ai-pier/setup --hub https://hub.example.com/pier-hub --pair ABCD-1234

# 仅安装并启动本机独立工作区（无头 SSH 推荐 --no-open）
npx @ai-pier/setup --no-open

# 指定镜像源
npx @ai-pier/setup --registry https://registry.npmmirror.com --node-mirror https://cdn.npmmirror.com/binaries/node --hub https://hub.example.com --pair ABCD-1234
```

离线模式：在源码仓库执行 `pnpm install --frozen-lockfile && PIER_PACKAGE_VERSION=0.9.4 pnpm pack:distribution`，将 `ai-pier-cli-*.tgz`、`install.sh` 及所需运行时包放到同一目录后执行 `bash install.sh`（支持 `PIER_EXTRA_RUNTIME_SCOPES=@my-org` 自动注册自定义 scope 扩展）。
