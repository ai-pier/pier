# @ai-pier/setup (One-Command Installer)

**English** · [简体中文](#中文说明) · [Home](../../README.md) · [Multi-Device Guide](../../docs/multi-device.en.md)

Zero-dependency one-command setup CLI and bootstrap script (`npx -y @ai-pier/setup` / `install.sh` / `install.ps1`) for **macOS, Linux and Windows (x64 & arm64)**. Compatible with **Node.js `>= 18`** at invocation time:

- Reuses an existing Node.js `>= 24.12` runtime or downloads an isolated checksum-verified Node 24 runtime automatically (no `nvm` juggling required).
- Installs `@ai-pier/cli`, auto-detects and registers local Agent runtimes (`codex`, `claude`, `agy-app`, `agy`, `gemini`, `opencode`, falling back safely to `codex claude agy-app` if none are detected yet).
- Installs the recommended official plugins (`matters`, `terminal`, `preview`) and syncs the bundled `ai-pier` Agent Skill (skip with `--minimal` or `--no-plugins`).
- Starts or reloads the SSH-safe background daemon (`pier connect --restart`) and prints a 10-minute one-time browser login URL.
- **Auto-detects remote SSH devboxes** (`SSH_CONNECTION` / `SSH_CLIENT` / `SSH_TTY`): switches to headless mode automatically, computes the exact copy-ready `ssh -N -L 4477:127.0.0.1:4477 <realUser>@<realHost>` command (zero `<user>@<host>` placeholders), and notes when VS Code / Cursor / Antigravity Remote-SSH auto-forwards port `4477`.
- Supports `--json` and `--dry-run` so coding agents can execute and report results cleanly in one step.

## Quick Start (Online via npm)

```sh
# 1. Recommended: paste to your coding agent (Claude Code / Codex / Antigravity)
#    "Run `npx -y @ai-pier/setup --json` and send me the loginUrl (plus sshForwardCommand if isSsh is true)."

# 2. Or run one command directly in your terminal (local Mac/Linux or SSH devbox)
npx -y @ai-pier/setup

# 3. Pair a fresh machine directly with an existing Hub (root domain or reverse-proxy path prefix)
npx -y @ai-pier/setup --hub https://hub.example.com --pair ABCD-1234
npx -y @ai-pier/setup --hub https://hub.example.com/pier-hub --pair ABCD-1234

# 4. Minimal core setup (skip recommended plugins) or customize runtimes / plugins
npx -y @ai-pier/setup --minimal --runtimes codex,claude
npx -y @ai-pier/setup --plugins matters,terminal --no-auto-runtimes

# 5. Preview detected environment, SSH forward command & planned actions without modifying anything
npx -y @ai-pier/setup --dry-run --json

# 6. Custom npm registry or Node.js binary mirror
npx -y @ai-pier/setup --registry https://registry.npmmirror.com --hub https://hub.example.com --pair ABCD-1234
```

## Windows

Run in Windows PowerShell 5.1 or later on x64 or arm64. Use the first command for a standalone workspace. To join a Hub, run the second example with a fresh pairing code instead.

```powershell
irm https://raw.githubusercontent.com/ai-pier/pier/main/packages/setup/install.ps1 | iex

$install = irm https://raw.githubusercontent.com/ai-pier/pier/main/packages/setup/install.ps1
& ([scriptblock]::Create($install)) --hub https://hub.example.com --pair ABCD-1234 --name "Office PC"
```

You can also save and inspect `install.ps1`, then run `.\install.ps1 --upgrade --registry https://registry.npmjs.org` or `npx.cmd -y @ai-pier/setup --upgrade`. Use `--install-only` with the script to install the CLI without starting the daemon.

Setup reuses a matching Node.js 24.12+ with npm. Otherwise it validates the portable Node 24 ZIP against the release checksums and installs it in `%LOCALAPPDATA%\ai-pier\node`. The `bin\pier.cmd` wrapper uses that selected Node. Only `%LOCALAPPDATA%\ai-pier\bin` is appended to the user PATH. Open a new terminal and run `pier status`. The system Node installation stays untouched.

## CLI Options

| Flag                  | Description                                                                         |
| --------------------- | ----------------------------------------------------------------------------------- |
| `--hub <origin>`      | Hub origin URL to pair with (e.g. `https://hub.example.com`)                        |
| `--pair <code>`       | One-time pairing code issued by the Hub (requires `--hub`)                          |
| `--invitation <link>` | Full `pier://pair` invitation link                                                  |
| `--token <token>`     | Host auth Bearer token for direct enrollment (requires `--hub`)                     |
| `--name <name>`       | Custom display name for this device                                                 |
| `--pin <sha256>`      | Optional HTTPS certificate SHA-256 fingerprint                                      |
| `--runtimes <csv>`    | Override auto-detected runtimes (e.g. `codex,claude,agy-app,gemini,opencode`)       |
| `--no-auto-runtimes`  | Skip automatic local runtime detection & registration                               |
| `--plugins <csv>`     | Override default official plugins (default: `matters,terminal,preview`)             |
| `--no-plugins`        | Skip installing recommended official plugins                                        |
| `--minimal`           | Minimal core setup (equivalent to `--no-plugins`)                                   |
| `--no-skill`          | Skip syncing the bundled `ai-pier` Agent Skill                                      |
| `--registry <url>`    | Custom npm registry URL (default: `https://registry.npmjs.org`)                     |
| `--node-mirror <url>` | Custom Node.js binary mirror (default: `https://nodejs.org/dist`)                   |
| `--cli-version <ver>` | `@ai-pier/cli` version or dist-tag to install                                       |
| `--upgrade`           | Refresh the CLI and selected runtimes and plugins                                   |
| `--no-open`           | Do not open a browser when starting standalone (enabled automatically over SSH)     |
| `--json`              | Emit a single machine-readable JSON summary to stdout                               |
| `--dry-run`           | Preview detected environment, runtimes, plugins, and SSH access info without writes |

## Offline / Local Tarball Mode

```sh
# 1. Build tarballs in the source repository
pnpm install --frozen-lockfile
PIER_PACKAGE_VERSION=0.9.4 pnpm pack:distribution

# 2. Copy dist/packages/ai-pier-cli-0.9.4.tgz, packages/setup/install.sh,
#    and any desired zero-option ai-pier-runtime-*.tgz tarballs (codex/claude/agy/agy-app) into one directory on the target host
#    (for offline ACP, register the tarball separately after setup:
#     `pier runtime add /abs/path/ai-pier-runtime-acp-<ver>.tgz --options '{"preset":"gemini"}'`)

# 3. Run the installer (SSH automatically implies --no-open; pass --hub/--pair to pair immediately)
bash install.sh --no-open
```

---

## 中文说明

支持 x64 和 arm64 的 macOS、Linux 与 Windows。在 Windows PowerShell 5.1 及以上版本运行[安装或配对命令](#windows)，也可下载脚本后执行 `.\install.ps1 --hub https://hub.example.com --pair ABCD-1234 --name "办公电脑"`。脚本将 `%LOCALAPPDATA%\ai-pier\bin` 加入当前用户的 PATH，保留已有 Node。入口脚本兼容 **Node.js 18/20/22/24**，一行命令即可完成全部初始化：

- 自动复用本机 Node.js `>= 24.12` 或下载经过 SHA-256 校验的隔离 Node 24 运行环境（无需先装/切换 `nvm`）；
- 安装 `@ai-pier/cli`，自动探测并注册本机已安装的 Agent 运行时（`codex` / `claude` / `agy-app` / `agy` / `gemini` / `opencode`，未探测到时安全回退注册 `codex claude agy-app`，单运行时失败不阻断整体）；
- 默认安装推荐官方插件（`matters`、`terminal`、`preview`）并同步内置 `ai-pier` Agent Skill（可用 `--minimal` 或 `--no-plugins` 跳过，或用 `--plugins` 自定义）；
- 自动启动或无损重载后台守护进程（`pier connect --restart`），独立模式下自动打印 10 分钟一次性登录链接；
- **自动感知 SSH 远程开发机**：自动切入无头模式（不再远端弹浏览器），自动获取真实用户名与主机名/服务端 IP，拼出可直接复制执行的 `ssh -N -L 4477:127.0.0.1:4477 <真实用户>@<真实主机>` 命令，并提示 VS Code / Cursor / Antigravity Remote-SSH 通常会自动转发 4477 端口；
- 支持 `--json` 与 `--dry-run`，非常适合直接发给 Agent 一键执行并把登录链接发回给你。

```sh
# 1. 本机或 SSH 远程开发机 1 行开箱
npx -y @ai-pier/setup

# 2. 发给 Agent 调用（输出干净单对象 JSON，含真实 SSH 转发命令与一次性登录链接）
npx -y @ai-pier/setup --json

# 3. 新机器零前置环境一键配对接入汇总中心（支持 Tailscale、根域名或反代路径前缀）
npx -y @ai-pier/setup --hub https://hub.example.com --pair ABCD-1234
npx -y @ai-pier/setup --hub https://hub.example.com/pier-hub --pair ABCD-1234

# 4. 精简核心模式 / 自定义运行时与插件 / 演练预览
npx -y @ai-pier/setup --minimal --runtimes codex,claude
npx -y @ai-pier/setup --dry-run --json

# 5. 指定镜像源
npx -y @ai-pier/setup --registry https://registry.npmmirror.com --node-mirror https://cdn.npmmirror.com/binaries/node --hub https://hub.example.com --pair ABCD-1234
```

离线模式：在源码仓库执行 `pnpm install --frozen-lockfile && PIER_PACKAGE_VERSION=0.9.4 pnpm pack:distribution`，将 `ai-pier-cli-*.tgz`、`install.sh` 及所需零配置运行时包（`codex`/`claude`/`agy`/`agy-app`）放到同一目录后执行 `bash install.sh`（支持 `PIER_EXTRA_RUNTIME_SCOPES=@my-org` 自动注册自定义 scope 扩展；离线环境如需接入 `ai-pier-runtime-acp-*.tgz`，请在安装后执行 `pier runtime add /abs/path/ai-pier-runtime-acp-<ver>.tgz --options '{"preset":"gemini"}'` 或在 `runtimes.json` 中显式配置，安装完成后或可联网环境也可直接使用 `gemini` / `opencode` 简称）。
