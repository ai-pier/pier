# AI Pier 包命名与扩展边界

[English Home](../README.md) · [中文首页](../README.zh-CN.md) · [文档中心](./README.md)

AI Pier 是可组合 AI 能力的上层品牌，npm scope 为 `@ai-pier`。Pier 是其中的原生 Agent 会话底座与样板间。新的记忆、工具或其他能力应有自己的契约和状态 owner，不应被限定为 Pier 插件，也不应仅为统一品牌而复制已有实现。

## 当前包名

| 用途                      | npm 包名                                                |
| ------------------------- | ------------------------------------------------------- |
| Pier 主程序、CLI 和网页   | `@ai-pier/cli`                                          |
| Pier 会话与运行时契约     | `@ai-pier/core`                                         |
| Pier 客户端与生命周期     | `@ai-pier/sdk`                                          |
| Pier 可嵌入服务端 Hub     | `@ai-pier/hub`                                          |
| Pier React / Vue 组件     | `@ai-pier/react` / `@ai-pier/vue`                       |
| 通用运行时扩展            | `@ai-pier/runtime-codex` / `claude` / `agy` / `agy-app` |
| 原生 Codex 启动与协议工具 | `@ai-pier/codex-runtime`                                |

`daemon`、`web`、`setup` 是私有工作区包，源码适配器包也不等于已发布的运行时扩展。未来的通用能力包不应借用 `@ai-pier/core` 的名字来假装已经完成通用化。

外部提供者或企业团队可以使用自己的 npm scope（例如 `@my-org/runtime-*`）实现能力契约，不必把其实现或数据迁入 AI Pier。具体能力保持各自语义，统一接入不意味着必须经由同一中心存储或执行。

## 安装产物与发布边界

`npm pack` 的文件名由完整包名决定，例如：

- `@ai-pier/cli` → `ai-pier-cli-0.1.0.tgz`
- `@ai-pier/sdk` → `ai-pier-sdk-0.1.0.tgz`
- `@ai-pier/runtime-codex` → `ai-pier-runtime-codex-0.1.0.tgz`

离线安装器默认自动扫描并注册 `@ai-pier/runtime-*`（也可通过 `PIER_EXTRA_RUNTIME_SCOPES=@my-org` 追加自定义私有 scope），核对安装包数量，并拒绝同一个运行时在多个 scope 重复登记。每次启动直接读取持久化清单，不依赖旧实例在内存中的初始化。

## 稳定契约身份

以下标识属于长期稳定的运行与协议契约：

- `pier` 终端命令、`Pier*` 客户端 API 和 HTTP/SSE 接口。
- `PIER_*` 环境变量、`ai-pier` 安装及状态目录（`~/.local/state/ai-pier`）。
- 原生 runtime ID、profile 路径、设备配对、会话 ID 和来源存储身份。
- MCP 服务名、诊断 channel、浏览器持久化 key 和查询 key。
