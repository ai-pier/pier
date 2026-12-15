# 跨设备上下文直供示例（在 Mac 的 Codex 中 `@` 开发机的 Agy 会话）

[English](./README.md) · **简体中文** · [返回示例合集](../README.zh-CN.md)

这是 **AI Pier** 最经典、每天都会用到的真实工作流：你在 **Linux 开发机的 Agy App / Claude Code** 里排查完一个线上报错或接口根因，回到 **Mac 的 Codex** 准备改代码（或反过来）——不用手动复制大段日志和结论，直接通过 `@` 提及对方会话即可跨设备传递上下文。

## 方式一：一行 CLI 命令（`pier send --mention`）

```sh
# 1. 查看跨设备在线会话 ID
pier find --limit 10

# 2. 把开发机上 Agy 会话的上下文直接传递给 Mac 上的 Codex 会话
pier send "$MAC_CODEX_SESSION" \
  --mention "$DEVBOX_AGY_SESSION" \
  --text "按开发机上刚定位的根因修一下流式输出超时，并补一个回归测试。"
```

在 Web 控制台里更简单：在 Mac 的 Codex 输入框直接敲 **`@`**（或点工具栏 `@` 按钮），选择 Linux 开发机上的 Agy / Claude 会话即可；发出去后会渲染成干净的可点击芯片，点一下右侧就能穿透预览原会话。

## 方式二：直接运行 `@ai-pier/sdk` 脚本

```sh
# 1. 列出在线设备与最近跨设备会话
node examples/cross-device-context/handoff-context.ts --list

# 2. 将源会话上下文传递给目标会话，并通过 SSE 实时订阅进度
node examples/cross-device-context/handoff-context.ts \
  --from "<devbox-agy-session-id>" \
  --to "<mac-codex-session-id>" \
  --prompt "按开发机上刚定位的根因修一下流式输出超时，并补一个回归测试。"
```

## 底层智能省 Token 机制

默认 `mode: 'auto'` 下，Pier 会自动判断目标会话与源会话的关系：

- **同设备或已开启协作 MCP**：只注入极轻量的结构化会话引用，目标 Agent 按需通过 `session_read` 拉取上下文，不浪费 Token；
- **跨设备且未开启协作 MCP**：自动从源设备提取精炼结论摘要附入 `<pier-mentions>`，目标 Agent 无需人工搬运即可直接动手修改。
