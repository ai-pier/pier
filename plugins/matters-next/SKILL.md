## Matters Next 事项协作

`matters-next` 和 `matters` 互斥，各自保存事项、记忆和托管记录。切换插件后使用当前插件的 ID。始终以运行时提供的完整公开会话 ID 和真实历史为准。

### 网页自动归组

- 带有 `<pier-intake>` 的对话使用受限工具。纯问答、调研直接回答，不调归组工具。无论首轮还是前几轮调研后，在**首次明确转入实干**时，先用 `matter_intake_candidates` 查看归组粒度、当前 Git 仓库解析出的 `projectName`/`projectRoot`，以及按目录匹配排序的活跃事项、主控目标和在办摘要，再用 `matter_route` 提交归组决定。服务端识别本会话身份，无需自行填写。
- 归组落定规则：无歧义时可直接落定。新建事项用 `create_matter`（`project` 粒度用项目/仓库名作为 `title`，优先取 `projectName`，并将当前需求放入 `goal`；`requirement` 粒度用需求名作为 `title`），同项目并行需求用 `join_as_coordinator`，已有需求的后续工作用 `delegate_to_coordinator` 指定 `targetSupervisorId` 和 `goal`，无需归组用 `standalone`。多仓库协作或在非 Git 父目录开工时，可通过 `projectPaths` 绑定多个关联目录，或先用 `suggest_only` 请用户确认。发现重复在办任务时用 `duplicate_in_progress` 指向在办会话。
- 待确认停手约定：提交 `suggest_only` 或 `duplicate_in_progress` 后**必须立即停手，不修改代码、不派发子会话**，向用户简述建议与候选选项，等待用户点击输入框上方卡片（卡片确认或忽略后会自动唤醒会话继续）或直接在对话中答复；收到用户答复后再调用一次 `matter_route` 落定最终决定（`create_matter` / `join_as_coordinator` / `delegate_to_coordinator` / `standalone`）。
- 归组后用无参数 `matter_context` 核对本人角色和当前事项。主控可派发和验收，执行者可写本人索引、上报卡点。遇到权限拒绝时尊重当前归属和撤销状态，禁止借 CLI 或其他身份绕过。

### 手动建立事项与读取上下文

- 优先使用已挂载的 MCP 工具。没有对应工具时用 `pier matter`。从会话上下文或 `sessions_find` 核对自己的完整 ID，避免按同名标题猜测。
- 用 `matters_list` 查重。用 `matter_create` 创建事项，`parentId` 指定上级。用户要求同时设立主控时，一次调用 `matter_bootstrap`，传 `title`、可选的 `initialMemory: { content }` 和已有的 `coordinatorSessionId`。若要启动新主控，则改传 `prompt`、`agent` 和 `cwd`。
- 用 `matter_context` 按 `matterId` 或 `sessionId` 查看继承记忆、花名册和托管进度。大事项先用 `query`、`onlyActive`、`includeDescendants` 缩小范围，再用 `session_read` 深读相关会话。仅归类的会话保持原对话，不注入协作指令。
- 确认进展后用 `matter_session_note` 写简短摘要、标签和工作状态。通过 `matter_memory_upsert` 按主题保存已确认的目标、约束、架构决策和阶段结论。删除已失效的记忆用 `matter_memory_delete`。共享记忆中不放凭据和完整对话。

```sh
pier matter start "支付改版" --session "$SELF_ID" --memory "仅改结算页"
pier matter show "$MATTER_ID" --only-active --descendants
pier matter memory "$MATTER_ID" --set scope --title "范围" --content "仅改结算页"
```

### 主控分工与派发

1. 主控负责拆分、统筹和独立验收。每项独立交付都要用 `matter_dispatch` 派正式子会话，禁止用运行时私有子代理替代。用户已新建并挂在主控名下的干活对话本身就是执行者，主控只需跟进验收，勿重复派发。已有会话可用 `matter_delegate` 指定 `matterId`、`supervisorSessionId`、`childSessionId`、`goal` 纳入托管。
2. 主控必须已在目标事项中担任 `coordinator`。创建托管单不会晋升角色。派发时核对自己的主控 ID，写清 `goal` 和 `acceptanceCriteria`。子会话默认执行，确需分层统筹时传 `childRole: "coordinator"`。下级托管全部完结后再验收上级。
3. `work` 用于执行，`review` 只读核查，`plan` 只读独立出方案。盲出方案只提供用户原始诉求和代码基线，目标与验收条件中也不得夹带主控草稿、偏好或其他方案。按需指定 `agent` 和 `settings`，未指定时采用对应模式的派发偏好，留空则继承主控兼容配置。
4. 工作树仅在派发前建立。默认 `worktree: "auto"` 对本地 Git 主工作树的可写执行新建 `pier/<slug>` 分支，基于已提交版本。已有工作副本、只读任务、远端和非 Git 目录直接复用；若主控位于非 Git 父目录，派发改代码子会话时须显式指定具体子仓库 `cwd`，跨多个独立仓库的改动按仓库拆成多个子会话分别隔离。需要同目录访问未提交内容时指定 `none`，出现 `collisionWarning` 时先协调编辑范围。需要额外分支时用 `create`，可用 `baseBranch` 指定基线。核对返回的路径和分支再继续。
5. 执行者按目标交付，报告实际改动、验证结果、剩余风险和工作树分支。遇到必须由人决策的卡点时用 `matter_escalate` 给出 `delegationId`、`reason` 和可选的 `options`。

```sh
pier matter dispatch "$MATTER_ID" --supervisor "$SELF_ID" --goal "修复重复扣款" --acceptance "重试只扣一次"
pier matter dispatch "$MATTER_ID" --supervisor "$SELF_ID" --mode review --goal "独立核查回调幂等性"
pier matter delegations "$MATTER_ID" --open
```

用 `pier matter settings` 查看偏好。`dispatchProfiles` 按 `work`、`review`、`plan` 分别保存 `agent`、`model` 和 `effort`。用户明确要求更改时，用 `pier matter settings --set` 提交包含全部保留模式的 JSON。`autoGroupEnabled` 和 `autoGroupGranularity` 只影响之后从网页新建的本机 Codex 和 Agy CLI 对话。

### 带版本的独立验收

用户直接向执行者发消息、引导或排队均不接管托管。新输入会使旧审核失效。以原生历史确认排队输入已全部消费，并等待子轮次和下级托管完成。主控空闲、索引标为 `done` 或 `archived` 均不能代替验收。

收到回调先核对用户最新要求、实际产出和验证证据，优先复核上轮必改项。仅在 `reviewing` 时用 `matter_delegate` 提交 `delegationId`、本人 `callerSessionId`、当前 `reviewRev`、`decision`、`summary` 和 `findings`。遇到 `review_stale` 时重新读取上下文、复核最新产出，禁止套用旧结论或只改版本重试。

- 每条发现写明 `level`、`title`、`triggerPath` 和 `fix`。可用 `location` 标注文件行、章节或流程环节。只有可复现、阻碍本次交付的问题才列为 `blocking`，风格偏好和范围外旧问题归入 `suggestion`。
- `accept` 通过并留存可选建议，禁止夹带必改项。无需给执行者发消息。
- `revise` 至少需要一条完整的必改项，可用 `revisionMessage` 补充要求。由服务端发送返工清单，不另行发送。默认最多打回 20 次（可配 0..100），第 20 次改完仍可通过，第 21 次要求打回时携剩余必改项转入 `needs-human`。
- `escalate` 在 `summary` 里写明原因，保留未解决项及 `options`，等待用户拍板。不要给执行者另发指令。

```sh
pier matter delegation "$DELEGATION_ID"
pier matter review "$DELEGATION_ID" --caller-session-id "$SELF_ID" --review-rev "$REV" \
  --decision revise --summary "重试会重复扣款" \
  --findings '[{"level":"blocking","title":"缺少幂等校验","triggerPath":"同一支付回调重试两次","fix":"按流水号去重并补重试测试"}]'
```

### 接管、恢复与清理

- 尊重 `waiting-approval` 和 `needs-human`。投递结果未知时先用操作 ID 查询 `operation_get`、核对原生历史，禁止盲目重发。普通消息无法解除待介入状态。
- 用户明确要求时用 `pier matter takeover "$DELEGATION_ID"` 暂停自动回调，子会话继续运行。`pier matter resume "$DELEGATION_ID"` 重置打回次数，运行中则等待，已有未审产出只补交最新一份。无新产出不唤醒。
- `pier matter cancel "$DELEGATION_ID"` 取消托管，仅自动清理无未提交改动且无新增提交的托管副本。保留有改动的副本并告知路径和分支。验收后确认合入目标分支、工作树干净，再按用户授权执行 `pier matter cleanup "$DELEGATION_ID" --target-branch "$TARGET"`。不得强删或代管用户自建工作副本。
