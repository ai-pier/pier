# Mesh Cross-Model Review (`sessions_find → session_read → session_send`)

[All Examples](../README.md) · [中文总览](../README.zh-CN.md)

This example demonstrates **All-to-All Mesh Collaboration**: find a source session across any paired device, read its compact recent context (`readWorkspaceConversation` with revision-aware caching), and forward a cross-model review request to another peer session via `callAgentTool('session_send', ...)`.

本示例演示**全会话网状协作（Mesh）**：跨设备检索源会话、读取紧凑上下文摘要（支持 `revision` 复核），并通过 `session_send` 将上下文发往另一台设备或另一模型运行时的会话发起交叉 Review。

## Usage / 运行方式

```sh
# Dry run: search and preview source context without sending
node examples/mesh-review/cross-review.ts --query "gateway"

# Dispatch cross-review to a reviewer session on any device
node examples/mesh-review/cross-review.ts \
  --query "gateway" \
  --reviewer "<REVIEWER_SESSION_ID>"
```

See [cross-review.ts](./cross-review.ts) for the complete source.
