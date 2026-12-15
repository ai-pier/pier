# @ai-pier/setup (One-Command Installer)

**English** · [简体中文](#中文说明) · [Home](../../README.md) · [Multi-Device Guide](../../docs/multi-device.en.md)

Portable one-command setup script (`install.sh`) for **macOS and Linux (x64 & arm64)**. Can reuse an existing Node.js `>= 24.12` installation or bootstrap its own isolated Node runtime on the target machine.

## Pack & Install

```sh
# 1. Build tarballs in the source repository
pnpm install --frozen-lockfile
PIER_PACKAGE_VERSION=0.3.0 pnpm pack:distribution

# 2. Copy dist/packages/ai-pier-cli-0.3.0.tgz, packages/setup/install.sh,
#    and any desired ai-pier-runtime-*.tgz tarballs into one directory on the target host

# 3. Run the installer (add --no-open on headless SSH machines)
bash install.sh
```

Press `Enter` at the first-run prompt to launch a local hub, or paste a pairing link from your hub to join as a node.

---

## 中文说明

适用于 Intel 与 ARM 64 位 macOS / Linux 的一键安装脚本，支持复用本机 Node.js `>= 24.12` 或自动下载隔离运行环境。

1. 在源码仓库执行 `pnpm install --frozen-lockfile && PIER_PACKAGE_VERSION=0.3.0 pnpm pack:distribution`。
2. 将 `dist/packages/ai-pier-cli-0.3.0.tgz`、`packages/setup/install.sh` 及所需运行时包 `ai-pier-runtime-*.tgz` 放到目标机器同一目录（如需自动注册自定义私有 scope 扩展如 `@my-org/runtime-*`，可设置 `PIER_EXTRA_RUNTIME_SCOPES=@my-org`；国内网络加速下载 Node 运行时可设置 `PIER_NODE_MIRROR=https://cdn.npmmirror.com/binaries/node`）。
3. 执行 `bash install.sh`（SSH 终端可用 `bash install.sh --no-open`）。首次运行直接回车启动本机工作区，或粘贴汇总中心配对链接加入。
4. 已有 Node 环境也可直接全局安装：`npm install --global ./ai-pier-cli-0.3.0.tgz`。
