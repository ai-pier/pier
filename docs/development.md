# 开发、测试与免密发布

[English](./development.en.md) · **简体中文** · [1 分钟开箱](../examples/README.zh-CN.md) · [架构与扩展](integration.md) · [API 参考](api.md)

**面向源码贡献者与离线部署团队：Node.js `>= 24.12` + pnpm，串行测试防 OOM，OIDC 免密发包。**

| 常用任务             | 一行命令                                                                   | 说明                                                       |
| -------------------- | -------------------------------------------------------------------------- | ---------------------------------------------------------- |
| **本地启动开发**     | `pnpm install --frozen-lockfile && pnpm build && pnpm start`               | 另开终端执行 `pnpm open` 或访问 `/examples/`               |
| **串行验证门禁**     | `pnpm format:check && pnpm build && pnpm test`                             | 单测自动带 `--test-concurrency=1`，每次只跑 1 条测试命令   |
| **构建分发与文档站** | `PIER_PACKAGE_VERSION=0.16.36 pnpm pack:distribution` / `pnpm build:pages` | 输出全部 17 个 `@ai-pier/*` 分发包或静态 GitHub Pages 站点 |

## 启动开发环境

使用 Node.js 24.12 或更高版本，pnpm 版本以根目录 `package.json` 的 `packageManager` 为准。

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm start
```

在另一个终端执行 `pnpm open` 打开工作区。启动命令会保持运行，按 `Ctrl+C` 停止。在只验证界面和文档示例时，可访问 `http://127.0.0.1:4477/examples/` 使用示例数据。

## 构建安装包

```sh
# 一次性打包全部 17 个分发压缩包到 dist/packages/（发版与公共包门禁校验）
PIER_PACKAGE_VERSION=0.11.0 pnpm pack:distribution

# 仅打包本机部署所需的 cli + 10 个官方插件到 dist/local-packages/（跳过外部库包与 .d.ts，CI 中禁止使用）
PIER_PACKAGE_VERSION=0.11.0-local.1 pnpm pack:local

# 如已跑过 pnpm build，可跳过重复 tsc 进一步提速
PIER_PACKAGE_VERSION=0.11.0-local.1 PIER_PACK_SKIP_TYPECHECK=1 pnpm pack:local

# 如需单独构建便携 Vue 组件包到 packages/vue/dist/
pnpm --filter @ai-pier/vue pack:portable
```

`pnpm pack:distribution` 会统一输出全部 17 个 `@ai-pier/*` 分发包（`core`、`sdk`、`hub`、`react`、`vue`、`cli`、`setup`、`plugin-matters`、`plugin-terminal`、`plugin-preview`、`plugin-usage`、`plugin-files`、`plugin-git`、`plugin-screen`、`plugin-cron`、`plugin-notify`、`plugin-sync`）到 `dist/packages/`，生成的 `package.json` 自动写入 Sigstore Provenance 所需的 `repository`、`homepage` 与 `bugs` 元数据。CLI 包可配合[安装脚本](../packages/setup/README.md)复制到另一台机器。

`pnpm pack:local` 仅面向本机自用部署：始终先构建全部插件前端产物，再将 `cli`（内联 `core/sdk/react/vue` 源码与最新 Web 前端）及全部 10 个官方插件打包到独立目录 `dist/local-packages/`（每次打包前自动清理旧 `.tgz` 残留），跳过对外库包（`core/sdk/hub/react/vue/setup`）与 `.d.ts` 类型声明生成。由于该模式会跳过 React/Vue 导出与 `external` 门禁，它在 `CI=true` / `GITHUB_ACTIONS=true` 下会被显式拒绝；改动公共包导出或发版前仍需执行完整 `pnpm pack:distribution`。

`matters` 插件提供领航模式、分工预设和角色提示词。领航模式和自动代码副本隔离分别开关，默认均关闭。开启自动隔离后，本机可写托管任务默认使用 Git Worktree。

如需构建可部署到 GitHub Pages 的纯静态样板间与文档站（在仓库 Settings → Pages 选择 GitHub Actions 后由 `.github/workflows/pages.yml` 自动发布）：

```sh
pnpm build:pages
```

如需在不 Fork 仓库的前提下叠加团队自定义章节、首页快捷 Tab、徽标与配图，可通过 `--docs-overlay` 指定包含 `overlay.json` 的目录或单个 JSON 文件路径：

```sh
node apps/web/build.mjs dist/team-docs --showcase --base / --no-sourcemaps --docs-overlay ./team-overlay
```

`overlay.json` 支持 `siteBadge`、`extraGroups`（`position: "start" | "end"`）、`extraDocs`（相对路径 Markdown 与可选 `sourceUrl`）、`extraQuickStartTabs`、`hiddenQuickStartTabIds`（隐藏指定的内置首页 Tab）、`replaceQuickStartTabs`（设为 `true` 且提供 `extraQuickStartTabs` 时仅展示 Overlay Tab）与 `extraImagesDir`，构建时会自动合并写入 `docs-bundle.json`、`docs-overlay.json` 与 `images/` 且不泄露本机绝对路径。

## 免密发布与协作者自助发包

主仓 `ai-pier/pier` 与运行时扩展仓 `ai-pier/runtime-extensions` 均已接入 npmjs **GitHub Actions OIDC Trusted Publishing**（启用 `id-token: write` 与 `npm publish --provenance` Sigstore 溯源签名），彻底脱离个人 npm 账号绑定：

- **协作者自助发布**：**任何拥有目标仓库 `write` 权限的协作者**，在改动合入 `main` 分支后，均可直接通过**推送 Git Tag** 或 **GitHub Actions 手动触发（`workflow_dispatch`）**完成发包——**无需 `npm login`、无需个人 npm Token、无需 2FA**。
- **自动 dist-tag 分流**：正式语义化版本（如 `v0.10.1` / `0.10.1`）自动发布到 `latest`；包含 `-` 的预发布版本（如 `v0.10.1-rc.1` / `0.10.1-beta.1`）自动发布到 `next`。
- **幂等跳过与全套门禁**：发布前 workflow 会自动校验 `npm >= 11.5.1` 并执行完整构建与测试门禁（主仓运行 `format:check`、`build`、`build:pages`、Playwright 浏览器安装、`pnpm test`、`pack:distribution`；扩展仓自动检出主仓最新 `main` 执行全量编译与 `scripts/verify.mjs` 联调）。逐包发布前通过 `npm view` 检查目标版本是否已存在，已发布的版本自动幂等跳过，可安全重跑。

### 分发包与版本策略一览

| 仓库                                                                          | Workflow 文件                   | 版本策略             | 发布包清单                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------------------------------------------------------------- | ------------------------------- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`ai-pier/pier`](https://github.com/ai-pier/pier)                             | `.github/workflows/release.yml` | 17 个包统一版本号    | `@ai-pier/core`、`@ai-pier/sdk`、`@ai-pier/hub`、`@ai-pier/react`、`@ai-pier/vue`、`@ai-pier/cli`、`@ai-pier/setup`、`@ai-pier/plugin-matters`、`@ai-pier/plugin-terminal`、`@ai-pier/plugin-preview`、`@ai-pier/plugin-usage`、`@ai-pier/plugin-files`、`@ai-pier/plugin-git`、`@ai-pier/plugin-screen`、`@ai-pier/plugin-cron`、`@ai-pier/plugin-notify`、`@ai-pier/plugin-sync` |
| [`ai-pier/runtime-extensions`](https://github.com/ai-pier/runtime-extensions) | `.github/workflows/release.yml` | 5 个包各自独立版本号 | `@ai-pier/runtime-codex`、`@ai-pier/runtime-claude`、`@ai-pier/runtime-agy`、`@ai-pier/runtime-agy-app`、`@ai-pier/runtime-acp`                                                                                                                                                                                                                                                    |

### 方式一：推送 Git Tag 自动发布（推荐）

#### 主仓 `ai-pier/pier`（统一版本号发布全部 17 个包）

```sh
git checkout main
git pull --ff-only
git tag v<semver>
git push origin v<semver>
```

例如正式版推送 `v0.10.1`（发布至 `latest`），预发布版推送 `v0.10.1-rc.1`（发布至 `next`）。

#### 扩展仓 `ai-pier/runtime-extensions`（单包独立发布或全量发布）

扩展仓 5 个运行时包各自维护独立版本号，推荐仅推送有变更的对应单包 tag（也支持 `v<semver>` 一次性以相同版本号发布全部 5 个包）：

| 触发 Tag 格式       | 发布目标包                                  |
| ------------------- | ------------------------------------------- |
| `codex-v<semver>`   | `@ai-pier/runtime-codex`                    |
| `claude-v<semver>`  | `@ai-pier/runtime-claude`                   |
| `agy-v<semver>`     | `@ai-pier/runtime-agy`                      |
| `agy-app-v<semver>` | `@ai-pier/runtime-agy-app`                  |
| `acp-v<semver>`     | `@ai-pier/runtime-acp`                      |
| `v<semver>`         | 同时以 `<semver>` 发布全部 5 个运行时扩展包 |

```sh
git checkout main
git pull --ff-only
git tag codex-v<semver>
git push origin codex-v<semver>
```

### 方式二：GitHub Actions 页面 / `gh workflow run` 手动触发（支持 `dry_run` 演练）

在 GitHub 仓库的 **Actions → Release Packages to npm**（扩展仓为 **Release Runtime Packages to npm**）点击 **Run workflow**，或使用 GitHub CLI 直接触发。注意 `version` 参数**不带前缀 `v`**；建议涉及打包脚本或新包改动时先用 `dry_run=true` 完整演练校验、构建、打包与 `npm publish --dry-run`。

#### 主仓 `ai-pier/pier`

```sh
# 1. 先演练全套门禁与 npm publish --dry-run（不会真正发布）
gh workflow run release.yml -R ai-pier/pier -f version=<semver> -f dry_run=true

# 2. 正式发布全部 17 个包
gh workflow run release.yml -R ai-pier/pier -f version=<semver> -f dry_run=false
```

#### 扩展仓 `ai-pier/runtime-extensions`

`target` 可选值为 `all`、`codex`、`claude`、`agy`、`agy-app`、`acp`：

```sh
# 1. 先演练单包或全量 dry-run
gh workflow run release.yml -R ai-pier/runtime-extensions -f target=codex -f version=<semver> -f dry_run=true

# 2. 正式发布指定运行时包（或 target=all 全量发布）
gh workflow run release.yml -R ai-pier/runtime-extensions -f target=<all|codex|claude|agy|agy-app|acp> -f version=<semver> -f dry_run=false
```

### 发布关键注意事项

#### 1. 双仓联动发布顺序（先主仓，后扩展仓）

当本次改动涉及 `@ai-pier/core` 契约、共享类型或协议字段变更时，**必须先将主仓 `ai-pier/pier` 合入 `main` 并完成发布**，再触发扩展仓 `ai-pier/runtime-extensions` 的发布。扩展仓的 `release.yml` 会在 CI 中自动检出 `ai-pier/pier` 最新 `main` 到 `../pier`（`PIER_CORE_DIR=../pier`），并据此执行 TypeScript 编译与 `node scripts/verify.mjs` 联调测试。

#### 2. 扩展仓并发队列与 GitHub 单次推多 Tag 限制

- GitHub 平台对单次 `git push` 超过 **3 个 tag** 会直接抑制 Actions workflow 触发。
- 同时 `release.yml` 配置了串行 `concurrency` 队列（`cancel-in-progress: false`），同一组最多保留 **1 个运行中 + 1 个排队中** 的任务；若同时连续触发第 3 个及以上任务，GitHub 会自动取消中间排队的任务。
- **操作建议**：需要以各自独立版本号发布多个运行时扩展包时，请**逐个或每次最多 2 个**推送 tag / 触发 workflow，等待上一批运行完成后再触发下一批（若所有运行时扩展包恰好统一升级到同一版本号，可直接推一个 `v<semver>` 或使用 `target=all`）。

#### 3. 全新包名首次发布（Bootstrap）与 Trusted Publisher 绑定

只有当仓库新增一个**从未在 npmjs 上存在过的全新包名**时，才需要由 npm 组织管理员执行一次首次建包与 Trusted Publisher 绑定：

1. **首次建包**：由 npm 组织管理员先在 npmjs 创建该包的首个版本（可临时在仓库配置 `NPM_TOKEN` Secret 跑通首次发布，或本地首次发布后立即删除临时 Token；`release.yml` 仅在检测到 `secrets.NPM_TOKEN` 非空时才使用 Token，未配置时默认走原生 OIDC）。
2. **绑定 Trusted Publisher**：进入 npmjs 该包的 **Settings → Publishing access / Trusted Publisher** 页面，新增 GitHub Actions 信任发布器，按如下填写：Organization 填 `ai-pier`，Repository 填 `pier`（或扩展仓填 `runtime-extensions`），Workflow filename 填 `release.yml`，Environment 留空，并同时勾选 `Allow npm publish` 与 `Allow npm dist-tag`。
3. **核对包元数据避免 HTTP 422**：确保打包脚本（主仓 `scripts/build-distributions.mjs` / `packages/vue/build-package.mjs`，扩展仓 `scripts/build-runtime.mjs`）生成的 `package.json` 包含与 GitHub 仓库一致的 `repository`、`homepage` 与 `bugs` 字段，否则 `npm publish --provenance` 会因仓库元信息校验失败返回 **HTTP 422**。

完成这一次绑定后，后续该包的全部版本均由 GitHub Actions OIDC 永久免密发布，所有拥有仓库 `write` 权限的协作者皆可自助触发。

## 仓库结构与运行事实

| 路径               | 职责                                                              |
| ------------------ | ----------------------------------------------------------------- |
| `packages/core`    | 会话、消息和适配器类型，定义稳定的来源身份与授权范围              |
| 独立运行时扩展仓库 | 原生发现、历史映射、当前可用操作和具体投递                        |
| `packages/sdk`     | Web、主会话、CLI 共用的薄 HTTP 客户端                             |
| `packages/hub`     | 可嵌入宿主后端的多用户 Hub 服务端与多租户鉴权/事件扩展            |
| `apps/daemon`      | Fastify 鉴权/参数校验、SQLite 操作记录、CLI、MCP 服务、静态资源   |
| `packages/react`   | 独立 React 展示预设、可定制渲染、图片与 HTML 预览                 |
| `packages/vue`     | Vue 3 会话组件、作用域插槽、图片和 HTML 预览                      |
| `packages/setup`   | 面向 macOS 与 Linux 的便携一键安装脚本                            |
| `plugins/*`        | 官方 `PierPlugin` v1 能力插件（`matters`、`terminal`、`preview`） |
| `apps/web`         | 用 React 和 TanStack Query 组合目录、草稿、续聊、文档站与公共预设 |

原生 Agent 持有对话和执行状态。服务每次按稳定 ID 定位源会话，新的进程可以直接读取或发送。SQLite 保存本地操作、原生回执、访问凭据、消息指纹及可回放的事件元数据。原生历史是正文的权威来源。服务在私有状态目录中暂存原生流式片段，读到同一原生消息后移除，未能核对的片段保留为待确认输出。不同会话可独立推进。同一状态目录中的并发服务利用 SQLite 操作记录与每会话写锁进行互斥，进程退出时由操作系统释放锁。写锁释放时，如果原操作还没有回执，服务将其标为 `unknown`。原请求 ID 仍保留，核对结果时以原生会话记录为准。

会话发现与主动加入各自独立，发送按原生会话身份和写入者确认目标。Claude 历史解析交给官方 SDK，JSON-RPC 和 WebSocket 使用成熟库，项目只实现厂商能力与统一契约之间的映射。

## 调试与验证

```sh
pnpm pier doctor
pnpm pier list
pnpm pier show '<会话 ID>'
printf '%s' '继续查看刚才的结果' | pnpm pier send '<会话 ID>'
pnpm pier trace '<CLI 输出的 operationId>'
```

从 doctor 看已加载的运行时、来源条数和错误，再用 show 看具体会话的实际能力。服务端的结构化日志按 reqId 串起 HTTP 调用，发送日志额外记录 operationId 和目标会话。常规日志不记录提示词、完整回复或访问 token。

```sh
pnpm format:check
pnpm build
pnpm exec playwright install chromium
pnpm test tests/service.test.ts
# 全量回归可以单独运行 pnpm test。
```

GitHub Actions 使用 Ubuntu 24.04 运行测试，与目前锁定的 Playwright 版本兼容。在支持的 Linux 环境中，可用 `pnpm exec playwright install --with-deps chromium` 一起安装浏览器及系统依赖。

需要验证已安装的原生 CLI 时，可在同一串行运行器启用对应测试。它们使用隔离的临时配置目录和本机模型桩。

```sh
PIER_NATIVE_TEST=1 PIER_NATIVE_CODEX=1 PIER_CODEX_APPROVAL=1 \
  PIER_CODEX_INTERRUPT=1 PIER_NATIVE_IMAGES=1 PIER_NATIVE_WEB=1 pnpm test
```

测试脚本打印传给 Node 的实际文件列表，并显式使用 `--test-concurrency=1`。浏览器测试使用真实 Web、HTTP 与 SQLite。原生客户端、适配器和安装包一起验证时，从通用扩展仓库运行 `scripts/verify.mjs`。它在临时工作区组合所选仓库，使用隔离的原生 profile、本地模型服务和真实浏览器。

浏览器已预装在其他路径时可设置 `PLAYWRIGHT_CHROMIUM_EXECUTABLE`。
