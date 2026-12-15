# 开发与验证

[English](./development.en.md) · **简体中文** · [返回项目首页](../README.zh-CN.md) · [架构与扩展](integration.md)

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
pnpm pack:distribution
pnpm --filter @ai-pier/vue pack:portable
```

CLI 与 SDK 安装包输出到 `dist/packages/`。Vue 安装包输出到 `packages/vue/dist/`。CLI 包可配合[安装脚本](../packages/setup/README.md)复制到另一台机器。

如需构建可部署到 GitHub Pages 的纯静态样板间站点（仓库转为 Public 并在 Settings → Pages 选择 GitHub Actions 后由 `.github/workflows/pages.yml` 自动发布）：

```sh
pnpm build:pages
```

## 仓库结构与运行事实

| 路径               | 职责                                                      |
| ------------------ | --------------------------------------------------------- |
| packages/core      | 会话、消息和适配器类型，定义稳定的来源身份与授权范围      |
| 独立运行时扩展仓库 | 原生发现、历史映射、当前可用操作和具体投递                |
| packages/sdk       | Web、主会话、CLI 共用的薄 HTTP 客户端                     |
| apps/daemon        | Fastify 鉴权/参数校验、SQLite 操作记录、CLI、静态资源     |
| packages/react     | 独立 React 展示预设、可定制渲染、图片与 HTML 预览         |
| packages/vue       | Vue 3 会话组件、作用域插槽、图片和 HTML 预览              |
| apps/web           | 用 React 和 TanStack Query 组合目录、草稿、续聊与公共预设 |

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
