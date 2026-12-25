# 事项（Matters）、共享记忆与主控最佳实践

[English](./matters.en.md) · **简体中文** · [文档中心](./README.md) · [CLI、MCP 与 HTTP 参考](./api.md)

**事项（Matter）**是围绕**一整个产品或长期主题**建立的独立工作空间，用来承载跨多天、多条会话的持续推进。在事项里只需理解两样东西：

1. **长期共享记忆**：不同产品或大方向严格隔离，随日常推进不断沉淀背景、约束与决策，需要时按需读取。
2. **多条可互通的协作会话**：不同事项各有主控，**同一个事项里也能按阶段或方向并挂多个主控分工配合**；每条干活的会话随时都能点进去直接聊细节，聊着聊着发现事情变大了，一句话就能原地升级成新的事项或主控。

Pier 默认加载 **0 个能力插件**（核心 MCP 只读 7 个、读写 16 个）。按需安装官方插件 `@ai-pier/plugin-matters`（`pier plugin add matters`）并重启后台服务后，即可启用事项工作空间、共享记忆、会话花名册与多主控协作，同时保持 Pier Core 纯净与原生会话零污染。详见 [PierPlugin v1 全栈插件标准](./plugins.md)。

### 从一条普通会话聊起，聊大了原地升级（无需提前填表）

不用预先规划目录或手动配模板！日常像平常一样开一条普通会话聊需求，等事情变大时选下面任意一种方式，**1 步原地升级成事项和主控**：

- **方式 1（最推荐）：直接给任意正在聊的 Agent 发一句话，让它原地自举**

  无论你正在 Codex、Claude Code 还是 Agy 的普通独立会话里聊需求，只要已经装好 Pier 插件与 Skill，直接复制下面这句话发给它：

  ```text
  围绕「<你的项目或主题名>」在 AI Pier 里拉一个新事项，把当前会话原地升格为主控，并把我们刚才讨论的背景和目标写入事项共享记忆 context；之后按主控协作规范帮我拆解派发并行子任务并推进验收。
  ```

  Agent 会自动识别自身会话 ID，用一条 `matter_bootstrap`（MCP）或 `pier matter start "<标题>" --session "$SELF_ID" --memory "..."`（CLI）原地完成「建事项 + 写入初始共享记忆 + 升格主控」，立刻开始拆解派活。

- **方式 2：Web 界面「新建事项」一步直启主控**

  点击侧栏 **`+`**（新建事项），填完标题后直接在下方 **「顺手启动主控会话（可选）」** 输入首条目标并按 **回车**——默认自动继承当前会话的运行时（Agent）与工作目录（`cwd`），无需重选，一步建好事项、拉起全新主控会话并自动切入聚焦视图。

- **方式 3：Web 侧栏「独立会话」一键升格为主控**

  聊着聊着发现值得拉成正式事项？在侧栏独立会话行点 **`⋯`** 或直接**右键**，选择 **「以此会话为主控新建事项」**——弹窗自动预填当前会话标题为事项名，按 **回车 1 秒完成**原地升格并自动切入新事项视图。

```sh
# 命令行同样一条搞定：原地升格当前会话，或一步拉起全新主控
pier matter start "Web Platform" --session "$SELF_ID" --memory "主仓 ~/workspace/acme-app，独立 worktree 开发"
pier matter start "Web Platform" --prompt "梳理 v1.0 并行路线并拆解子任务" --cwd ~/workspace/acme-app
```

当你在多仓库、多分支、多设备之间高并发推进研发任务时，把所有活塞进一条长会话会严重阻塞对话，而散落几十上百条扁平会话又会迅速丢失上下文。本文沉淀了一套经过高强度实战验证的 **「只跟主控说需求 → 主控按共享记忆与花名册自动拆解并派发多路并行子会话 → 子会话在独立 worktree 端到端实测后自动回调 → 主控验收集成与发布」** 完整最佳实践，帮助你 5 分钟直接复用。

---

## 1. 为什么这套模式「只跟主控说就够了」

传统多 Agent 协作最大的摩擦，是人类不得不充当「人肉路由器」：反复给每个新会话贴项目背景、手工盯进度、防止改重文件、切窗口验收。**Matters + 继承共享记忆 + 主控协调器（Coordinator）** 把这套协调成本收拢到一个清晰的非阻塞闭环里：

```mermaid
flowchart TB
  H["人类 / 需求方<br/>目标 · 优先级 · 拍板"]
  C["主控会话 (Coordinator)<br/>拆解 · 查重 · 验收集成"]
  POOL["并行执行子会话（独立 git worktree 隔离）<br/>子会话 A：后端 API · worktree 1<br/>子会话 B：前端 UI · worktree 2<br/>子会话 C：跨端评审 · 远程设备"]

  subgraph CTX["事项上下文层（matters.sqlite · 按需拉取）"]
    MEM["继承共享记忆<br/>repos / principles / e2e / release"]
    ROS["会话花名册<br/>active / fresh / stale / done"]
  end

  ESC["工作台「待介入」<br/>与会话顶部拍板卡"]

  H <-->|"非阻塞对话"| C
  C <-->|"context / memory / note"| CTX
  C <-->|"matter_dispatch 派发<br/>E2E 自测后合并回调"| POOL
  POOL -.->|"首轮按 memory_keys 拉取"| CTX
  POOL -.->|"原生审批 / 熔断 / escalate"| ESC
  ESC -->|"一键拍板 / 发消息消警"| H
```

### 主控协调器 vs 执行子会话的职责边界

| 维度                 | 主控会话（`coordinator`）                                                                            | 执行子会话（`member`）                                                                |
| -------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| **核心定位**         | 需求理解、任务拆解、查重排程、冲突周知、验收集成与记忆沉淀                                           | 聚焦单一明确交付目标，独立实现、自测并产出可验收提交                                  |
| **对话节奏**         | **始终保持非阻塞**：轻量查询顺手答复，耗时研发立即派发子会话                                         | 沉浸式长链路执行，完成后自动回调唤醒主控                                              |
| **工作目录与写边界** | 统筹分支与合入，不在主对话里硬扛大段多文件改造                                                       | 独占独立 `git worktree` 与约定目录边界，只做本地 commit，绝不 `git push`              |
| **共享记忆与花名册** | 持续用 `matter_memory_upsert` 沉淀决策，用 `matter_session_note` 维护花名册摘要与状态                | 通过 `matter_context` / `pier matter show` 按需读取继承记忆；遇阻塞清晰列出卡点与选项 |
| **多层递归与多主控** | **同一事项可按阶段或方向并挂多个主控分工配合**；复杂子方向可派发 `childRole: "coordinator"` 递归托管 | 随时点进任意执行会话直接聊细节；最后一个未结托管验收完成后自动转为 `done`             |

### 正式事项子会话 vs 运行时原生 Subagent 的明确边界

这是整套工作流最关键的一条纪律：

| 对比项             | 正式事项子会话（`matter_dispatch` / `pier matter dispatch`）                                           | 运行时原生私有 Subagent（`invoke_subagent` / `Agent` / `spawn_agent`）     |
| ------------------ | ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| **适用范围**       | **所有独立交付任务**：功能开发、缺陷排障、多文件改动、长单测、文档撰写、需要可见性/人工介入/验收的工作 | **仅限单回合内无独立交付物的一次性只读检索**（例如临时读几个文件汇总答案） |
| **事项可见性**     | 完整出现在 Web 侧栏、会话花名册与托管板中，支持实时流观测                                              | 用户与同组其他主控完全看不到，也不会进入事项花名册                         |
| **介入与接管**     | 用户随时可点开查看、补充消息、显式接管、处理原生审批或通过行动卡拍板                                   | 无法被用户或同组主控接管、打回或跨会话 `@` 引用                            |
| **自动回调与集成** | 完成后自动合并回调 `<pier-matter-events>`，带状态机与轮次熔断                                          | 无托管生命周期，失败或中断难以追踪复用                                     |

> **铁律**：凡是能独立成项的开发、排障、多文件改动或长验证，**必须**用 `matter_dispatch` 或 `pier matter dispatch` 派发正式事项子会话，严禁用运行时私有 subagent 替代。

### 零污染、低侵入与可插拔架构底线

> 深度架构与源码级机制解析见独立文档：**[零入侵理念与控制面协作原理](./zero-intrusion.md)**（涵盖四层注入边界、事件驱动回调状态机、`callbackBatchWindowMs` 合批窗口、`stallTimeoutMs` 看门狗与按需拉取共享记忆）。

- **原生零干扰，随时无感切换**：普通独立会话与纯归档（`organize`）会话**零上下文注入**，完全原样透传底层运行时，不稀释上下文窗口也不影响模型原生效果，随时可切回原生终端或桌面端继续工作。
- **协作按需拉取，拒绝每轮灌水**：协作模式（`collaborate`）仅在首轮或后绑定首次续聊时附加一次性 `<pier-matter>` 轻量指针；通过 `matter_bootstrap` / `matter_assign(role="coordinator")` / `pier matter start --session` / `pier matter assign --role coordinator` 原地升格主控时，接口回执会立即返回完整主控协作指令 `instruction`（含主控分工与角色约束）以及简短 `coordinatorHint`（由当前会话经 MCP 自升格时同步标记已引入，避免下一轮重复注入），记忆正文与花名册全程由 Agent 按需拉取，不耦合任何 Runtime 适配器。
- **状态彻底隔离**：事项树、继承记忆、会话花名册与托管单全部存储在独立的 `<stateDir>/matters.sqlite`，绝不修改 `pier.sqlite` 或任何原生 Agent 文件；运行 `pier plugin remove matters` 并重启即可无痕停用。
- **独立会话与事项平级并存**：不强制把所有对话装进事项；尚未创建任何事项时，侧栏不增加额外视觉负担。
- **严格隔离的注入边界**：未归属事项的独立会话**零注入**；归入事项但模式为 `organize`（普通成员默认）的会话**零注入**；仅开启 `collaborate`（主控默认、派发子会话默认）的会话，才会在首轮或切换协作后的**下一条续聊**附加**一次性**精简 `<pier-matter>` 指针（前端气泡自动折叠为胶囊标签），详细背景全部按需读取。
- **任意深度与防环保护**：事项树支持无限级 `parentId` 嵌套（内置 `409 matter_cycle` 校验，删除中间节点时自动提升子事项并恢复成员为独立会话）；托管关系支持多层主控托管主控（内置严格 DAG `409 delegation_cycle` 校验）。

---

## 2. 5 分钟零门槛上手路径

### 第 1 步：安装并启用官方插件组合

推荐把事项插件 `@ai-pier/plugin-matters` 与右侧工作台插件 `@ai-pier/plugin-terminal`、`@ai-pier/plugin-preview` 一起安装，边统筹边在同屏看文件产物、敲命令、看浏览器预览：

```sh
# 1. 安装三款官方 PierPlugin v1 插件
#    （也可用简称：pier plugin add matters terminal preview）
pier plugin add \
  @ai-pier/plugin-matters \
  @ai-pier/plugin-terminal \
  @ai-pier/plugin-preview
pier plugin list

# 2. 若后台服务已在运行，无损重启使新路由、MCP 工具与 Web 插槽生效
pier connect --restart

# 3. 刷新合并后的 Agent Skill（核心 + 插件），再重连 MCP 并刷新浏览器
pier skill install --target all
```

### 第 2 步：建事项、定主控、写入首批核心共享记忆

以下示例使用通用开源项目 `Web Platform`（仓库 `acme/app`），你可以直接替换成自己的项目名和目录：

```sh
# 1. 创建根事项（记录返回 JSON 中的 id 作为 ROOT_ID）
pier matter create "Web Platform" \
  --summary "Web Platform 核心研发与版本统筹" \
  --max-auto-rounds 20

# 2. 嵌套子事项（自动继承根事项全部共享记忆，记录返回 id 作为 RELEASE_ID）
pier matter create "Release v1.0" \
  --parent "$ROOT_ID" \
  --summary "v1.0 功能并行线、端到端验收与发布准备"

# 3. 指定主控会话（也可在 Web 侧栏事项头部点「+ 会话」直接新建）
pier matter assign "$ROOT_ID" "$LEAD_SESSION_ID" --role coordinator

# 4. 按需写入首批共享记忆（可在日常推进中边聊边补，第 3 节提供常见示例参考）
pier matter memory "$ROOT_ID" \
  --set repos \
  --title "仓库路径与 Worktree 隔离规范" \
  --content "主仓库 ~/workspace/acme-app；独立 worktree，仅本地 commit。"
```

![多级事项树与 ⌘J 下拉速切器实景](./images/matters-quick-switcher.png)

_图 1：在侧栏顶部按 `⌘J`（或点击事项下拉框）呼出可搜索事项树速切器，零滚动直达多级根/子事项（如 `Web Platform / v1.0`、`Docs & Benchmarks`、`API Gateway v2`）与独立会话，实时聚合各事项的运行中与待介入徽标。_

### 第 3 步：只跟主控说需求，放手让主控拆解派发

把共享记忆写好之后，你日常只需要在主控会话里直接说目标：

> 「为 Release v1.0 并行推进三条线：1）接口缓存层优化；2）侧栏快捷键体验打磨；3）中英文用户指南升级。各自用独立 worktree 开发并做完端到端实测后回来汇报，我来定发布节奏。」

主控会话会自动完成以下闭环：

1. 先查 `matter_context`（带 `onlyActive: true`）或 `pier matter show --only-active`，确认继承记忆与组内正在跑的会话，避免重复派发；
2. 连续调用 3 次 `matter_dispatch` / `pier matter dispatch --supervisor "$LEAD_ID"`，把三条线派给 3 个独立 worktree 子会话，**立刻**向你同步派发清单并回到空闲状态；
3. 子会话各自读取共享记忆、编码、在独立环境完成真机端到端验证并本地 commit，完成后系统自动把进展合并为一条 `<pier-matter-events>` 唤醒主控；
4. 主控用 `session_read` / `pier read` 验收、用 `matter_session_note` / `pier matter note` 回写简短摘要与标签、按顺序 rebase / fast-forward 合入集成分支，并向你汇报最终结果。

### 第 4 步：Web 侧栏高频操作与右侧工作台（`PierSidePane`）

日常管理几十上百个并行会话，善用 Web 工作台内置的快捷交互可以让视线始终聚焦在真正需要关注的活上：

- **固定 `[独立]` + `[主控]` Tab + 自适应事项下拉速切器（`⌘J` / `Ctrl+J`）**：侧栏顶部固定「独立」按钮、「**主控**」Tab 与当前事项下拉框（带其他事项待介入/运行中徽标）。点击 **「主控」Tab** 可跨全部活跃事项一屏总览所有主控会话，并在某位主控有新回复、运行中或待介入时亮起**新回复未读标记**与状态指示点；切换事项、主控或独立视图时自动**按视图记忆上次选中的会话**（`切事项记忆会话`），来回巡检多条并行线无需重复翻找。在非输入框状态下随时按 **`⌘J` / `Ctrl+J`** 打开可搜索速切面板（桌面浮层 / 移动端底部抽屉），用 `↑` / `↓` / `Enter` / `Escape` 零滚动直达任意根事项、子事项或独立会话。
- **悬停 1 键归档 / 恢复**：鼠标悬停在已完成、闲置或待验收会话行上即可一键 **`归档`**（对于 `reviewing` 待验收会话，一键 **`验收通过并归档`** 会同步将托管单收口为 `completed`）；正在运行的阻塞托管会话自动隐藏快捷归档防误点。点开底部折叠的 **`已完成与历史`**，悬停即可一键 **`恢复活跃`**。
- **`⋯` 按钮与右键快捷菜单**：每条会话行均支持点 `⋯` 或直接右键呼出菜单，快速完成「验收通过并归档」「验收通过并标为已完成」「取消托管并归档」「设为主控 / 取消主控」「移动到其他事项」「移出事项（回到独立）」，独立会话也可一键 **「以此会话为主控新建事项」**（按回车 1 秒原地升格）或「归入事项…」。
- **头部一键 `清理 N` 归档闲置旧会话（带撤销）**：当当前事项存在超过 24 小时未更新的闲置普通成员会话时（自动排除主控、运行中、待介入与活跃托管单），事项头部自动出现 **`清理 N`** 按钮。点击一键归档至「已完成与历史」，同时弹出状态条支持一键 **`撤销`**。
- **同事项 `@` 优先共享**：在事项内会话输入 `@` 时，联想列表自动按 **同事项 → 同事项树（父子/兄弟）→ 独立会话** 优先排序。

![聚焦单事项侧栏、清理闲置旧会话与一键验收归档菜单实景](./images/matters-workspace-sidebar.png)

_图 2：聚焦 `Web Platform / v1.0` 单事项工作区——顶部固定 `[独立]` 与事项速切器，头部提供一键 `清理 2` 归档超 24 小时闲置会话；主控下清晰缩进展示多路并行子会话（执行中 / 待验收 / 待拍板），右键或点 `⋯` 即可一键「验收通过并归档」，底部折叠归档历史随时恢复。_

#### 配合右侧统一工作台（`PierSidePane`）同屏检视

- **一键预览 `file://` 文件产物**：点击消息里的 `file://` 内联文件芯片，直接在右侧 `PierSidePane` 预览 Markdown、源码（带行号定位）、图片或沙箱隔离 HTML（支持本地与已配对远程设备，含预览/源码切换、刷新与复制路径）。
- **并排穿透查看 `@session`**：点击 `@会话标题` 芯片，在右侧并排查看子会话实时输出，无需切离主控对话。
- **常驻终端、浏览器与多插件「工具 ⌄」工作台**：按需启用 `@ai-pier/plugin-terminal`、`@ai-pier/plugin-preview`、`@ai-pier/plugin-files`、`@ai-pier/plugin-git`、`@ai-pier/plugin-screen` 后，对话顶栏会自动将多个右侧标签收拢为紧凑的 **「工具 ⌄」** 下拉菜单，支持平衡 **40%** 默认分栏与一键 **~60%** 宽屏分栏，并将终端输出、浏览器选元素/截图、文件行引用、Diff 批注或桌面截图一键回传至输入框草稿。

---

## 3. 长期共享记忆（Shared Memory）与参考示例

### 多级继承、子级覆写与按需读取机制

每个事项可以按小写主题键（正则 `^[a-z0-9][a-z0-9._-]{0,63}$`，单条上限 16,000 字）沉淀精炼的 Markdown 共享记忆。刚开始用时完全不必一次性写满，聊到重要约定或结论时随时让主控顺手记下来即可：

- **祖先向下自动继承**：查询任意子事项（Web `MatterDrawer`「共享记忆」标签页、`pier matter show`、`pier matter memory` 或 MCP `matter_context`）时，系统自动按 **根事项 → 父事项 → 当前事项** 顺序返回只读的祖先记忆分组（`ancestors`）和当前事项自有记忆（`own`）。
- **子级同名 Key 覆写特化**：当某个子事项需要针对特定版本或子仓库微调规则时（例如在 `Release v1.0` 子事项写入同名 `release-branches` 或 `repos`），子事项自有条目会在该分支内细化覆盖上级默认约定，而根事项原文保持不变，不影响其他兄弟子事项。
- **按需读取，拒绝提示词膨胀**：`<pier-matter>` 一次性指针只暴露去重后的 `memory_keys`（最多展示 12 个键名），绝不把长文档硬塞进每轮 prompt；子会话按需读取相关条目即可首轮对齐全部约定。
- **可插拔记忆存储**：存储层抽象为 `MatterMemoryStore`（默认内置 `SqliteMatterMemoryStore`），嵌入式 Hub 可通过 `createMattersPlugin({ memoryStore })` 接入企业知识库或向量记忆服务。

![事项详情抽屉 MatterDrawer 中的继承共享记忆与子级特化实景](./images/matters-drawer-memory.png)

_图 3：`MatterDrawer`「共享记忆」标签页实景——查看子事项 `Web Platform / v1.0` 时自动展示只读的上级继承记忆（`repos`、`principles`、`real-e2e-verification`）与本事项自有特化条目（`release-branches`），新派发子会话首轮按需读取即可零偏差对齐规范。_

### 常见共享记忆参考示例（按需选用，不必强求）

日常从一条 `context` 记忆记起即可；如果项目进入多路并行开发阶段，下面这些常见主题可作参考：

#### 1. `repos` — 仓库路径、分支与隔离规范

```markdown
## 仓库与工作树规范

- 主仓库路径：`~/workspace/acme-app`（GitHub：`acme/app`）
- 默认集成分支：`next`；稳定发布分支：`main`
- 并行隔离目录：`~/.pier-worktrees/acme-app/<track>`
- 硬性边界：
  1. 并行研发必须在独立 `git worktree` 中切新分支
     （如 `feat/<track>`、`fix/<track>`、`docs/<track>`），
     严禁多个子会话共享同一工作目录；
  2. 子会话验证后只做本地 `git commit`，
     严禁执行 `git push` 或修改主工作树；
  3. 临时服务使用随机端口，交付前必须清理进程与临时文件，
     严禁占用本机常驻端口。
```

#### 2. `principles` — 架构原则与不可妥协红线

```markdown
## 架构与开源红线

1. **核心零耦合**：扩展能力通过标准插件契约接入，
   禁止在核心包硬编码特定插件或私有业务逻辑。
2. **原生数据零污染**：绝不修改原生工具配置或历史库，
   插件状态独立存放在专属目录。
3. **跨端自适应体验**：Web UI 改动同时兼顾桌面与移动窄屏，
   完整支持浅色与深色主题。
4. **开源纯洁与零密钥**：代码、文档、测试与共享记忆中严禁出现
   明文密钥、私有 Token、内部域名或个人隐私信息。
```

#### 3. `coordination` — 主控协作、花名册检索与 `note` 回写规范

```markdown
## 主控协调与花名册纪律

1. **先查花名册再行动**：收到需求先查 `matter_context(onlyActive=true)`
   或 `pier matter show --only-active`；跳过无关的 `fresh`/`done`/`archived`，
   只深读相关的 `stale`/`unindexed` 或命中会话。
2. **正式派发铁律**：独立交付（开发、排障、多文件改动、长单测、文档），
   必须用 `matter_dispatch` / `pier matter dispatch --supervisor <自身ID>`
   派发正式事项子会话，禁止用运行时私有 subagent 替代。
3. **读后即回写 `note`**：深读或验收后及时调用 `matter_session_note`
   或 `pier matter note` 回写摘要、标签与 `workState`，避免重复深读。
4. **标明主控消息来源**。主控补充上下文或打回修复时，
   统一用 MCP `session_send` 或 CLI `pier send <id> --as-agent`。
```

#### 4. `real-e2e-verification` — 交付前强制端到端、视觉与性能实测标准

```markdown
## 交付前真实端到端实测门禁

仅通过静态单测不等于完成交付。功能、页面、插件或文档站改动前须满足：

1. **静态与自动化门禁全绿**：格式化、TypeScript 类型检查、
   构建与相关测试串行跑绿。
2. **真实环境端到端验证**：启动独立临时实例，用 Playwright 跑通
   核心交互链路，确认 `console.error` 与 `pageerror` 为 0。
3. **四象限视觉目视检查**：覆盖桌面（1440×900）+ 移动（390×844）
   × 浅色 + 深色主题，核对无横向溢出、无截断、无重叠遮挡，
   目视检查截图后清理临时截图与服务进程。
4. **基础性能守卫**：核对首屏加载耗时、大列表流畅度与接口响应，
   不引入明显卡顿或内存泄漏。
```

#### 5. `release-branches` — 双分支集成与发布工作流

```markdown
## 双分支发布工作流（`main` + `next`）

- `main`：稳定发布分支，只接收完整验证后的版本提升或紧急热修复。
- `next`：下版本集成分支，所有并行子会话默认基于 `next` 切分支。
- 合入顺序：
  1. 子会话在 `feat/<track>` 本地验证通过并提交干净 commit；
  2. 主控核查边界与验证证据后，统一 rebase / fast-forward 合入 `next`
     并运行全量回归；
  3. 达到发版窗口时，将 `next` 推进至 `main` 并打 Tag 触发发布。
```

#### 一行命令写入共享记忆

```sh
# 也可在 Web 的 MatterDrawer「共享记忆」标签页直接编辑
pier matter memory "$ROOT_ID" \
  --set real-e2e-verification \
  --title "交付前真实端到端实测门禁" \
  --content "$(cat ./templates/real-e2e-verification.md)"

# 查看当前事项最终生效的继承记忆 + 自有记忆
pier matter memory "$ROOT_ID"
```

---

## 4. 多路并行开发与「零冲突」工作流

### 独立 `git worktree` + 显式文件写边界

要在同一仓库里稳定同时跑 3～5 个研发子会话并把合并冲突降到最低，事前把「物理目录」和「逻辑写边界」同时切干净是最省心的做法：

```sh
# 1. 可用 `--worktree create --branch <语义名>` 让 Pier 自动建隔离 worktree（生成 pier/<语义名> 分支，不撞名时不带哈希，撞名自动补短哈希）：
pier matter dispatch "$RELEASE_ID" \
  --supervisor "$LEAD_SESSION_ID" \
  --worktree create \
  --branch feat/api-cache \
  --base-branch next \
  --goal "实现服务端列表响应缓存与 ETag 校验" \
  --acceptance "仅改 packages/api/**；单测全绿；本地 commit，不 push"

# 或手动在仓库根目录为每条并行线准备独立 worktree（基于最新 next）
cd ~/workspace/acme-app
WT_BASE=~/.pier-worktrees/acme-app
git worktree add -b feat/api-cache "$WT_BASE/api-cache" next
git worktree add -b feat/sidebar-ux "$WT_BASE/sidebar-ux" next
git worktree add -b docs/playbook "$WT_BASE/docs-playbook" next

# 2. 主控非阻塞派发 3 个正式子会话，绑定各自 --cwd 与显式写边界
pier matter dispatch "$RELEASE_ID" \
  --supervisor "$LEAD_SESSION_ID" \
  --cwd "$WT_BASE/api-cache" \
  --goal "实现服务端列表响应缓存与 ETag 校验" \
  --acceptance "仅改 packages/api/**；单测全绿；本地 commit，不 push"

pier matter dispatch "$RELEASE_ID" \
  --supervisor "$LEAD_SESSION_ID" \
  --cwd "$WT_BASE/sidebar-ux" \
  --goal "优化侧栏键盘导航与移动端抽屉交互" \
  --acceptance "仅改 apps/web/src/sidebar/**；Playwright 四象限实测通过"

pier matter dispatch "$RELEASE_ID" \
  --supervisor "$LEAD_SESSION_ID" \
  --cwd "$WT_BASE/docs-playbook" \
  --goal "升级中英文使用指南并验证文档站构建" \
  --acceptance "仅改 docs/** 与 README*.md；format:check 与 pages 全绿"
```

等各路子会话回调验收完毕后，主控统一把各分支干净合入 `next` 并清理 worktree：

```sh
cd ~/workspace/acme-app && git checkout next
for br in feat/api-cache feat/sidebar-ux docs/playbook; do
  git rebase next "$br" && git checkout next && git merge --ff-only "$br"
done

# 清理已合入的临时 worktree 与分支
git worktree remove "$WT_BASE/api-cache"
git branch -d feat/api-cache
```

### 跨运行时配置继承与按特长路由

调用 `pier matter dispatch` 或 MCP `matter_dispatch` 且传入 `--supervisor` / `supervisorSessionId` 时，Pier 会按以下确定性规则自动继承主控配置：

- **默认继承基础环境**：省略 `--agent`、`--cwd`、`--device` 时自动继承主控的运行时、工作目录与设备。
- **同设备同运行时完整继承**：当目标运行时与设备均与主控一致时，同步继承主控的 `provider`、当前 `model` 与 `effort`（若未显式覆写）。
- **跨运行时 / 跨设备对称权限映射（绝不静默提权）**：跨运行时或跨设备派发时，系统不会盲目拷贝不兼容的 `provider`/`model`/`effort`，而是按权限语义分层（`full` / `auto` / `plan` / `ask` / `deny`）把主控当前 `permissionMode`（或事项可选默认策略 `pier matter create --permission-mode full-access|auto|ask`）对称映射为目标运行时支持的同级模式，且**严禁把低权限静默提升为高危/需二次确认的完全访问模式**。
- **MCP 能力自动协商**：CLI 派发时默认省略 `--mcp`，Pier 会自动探测目标运行时的 `creationCapabilities.pierMcp`——支持动态会话 MCP 的运行时自动挂载 `read-write` MCP，而不支持动态会话 MCP 的桌面运行时也会平滑派发（通过 CLI 读写事项），不会报错中断。

日常默认沿用主控同款运行时即可；仅在用户明确指定或任务明显需要特定特长时按需切换（切换前先用 `pier workspace-devices` / `workspace_devices` 与 `pier doctor` 确认目标设备与能力）：

| 任务特征                                               | 建议派发策略                             | 示例参数                                             |
| ------------------------------------------------------ | ---------------------------------------- | ---------------------------------------------------- |
| **常规功能开发 / 文档 / 单测**                         | 直接继承主控配置，减少上下文风格割裂     | 省略 `--agent`、`--device`、`--model`                |
| **跨模型严谨安全/架构评审**                            | 切换到另一家模型运行时做交叉盲审         | `--agent codex` 或 `--agent claude`                  |
| **多模态 / 视觉稿 / 生图相关任务**                     | 路由到具备多模态或生图能力的运行时与模型 | `--agent agy-app --model <multimodal-model>`         |
| **仅限特定系统构建（如 macOS 桌面包 / Linux 构建机）** | 显式路由到已配对的远端设备与远端目录     | `--device <mac-device-id> --cwd /Users/dev/acme-app` |

### 高速迭代哲学：强自动门禁 + 真机 E2E + 快速 Fix-Forward

在多路并行 Agent 时代，单日吞吐量往往是传统手工编码的数倍。如果仍沿用低效阻塞式的「每改几十行就停下来等人工逐行审完再开下一条线」，不仅会拖垮迭代节奏，而且肉眼走读往往漏掉真实的运行时与布局回归。实战中更高效的工程纪律是：

1. **把底线做成强自动门禁**：格式化检查、严格 TypeScript 类型检查、插件与核心零耦合扫描、全量串行测试，全部由子会话在提交前跑绿，主控在合入 `next` 时再跑一次全量回归。
2. **用真机端到端 + 视觉 + 性能自验取代「口头声称已修好」**：子会话必须真实启动服务、跑通浏览器/CLI 关键路径并目视检查桌面/移动浅深色截图，验收报告里直接附上可核验命令与结果。
3. **面向 `next` 的快速 Fix-Forward**：在严格守护稳定分支 `main` 的前提下，若 `next` 集成后发现边界问题，优先立刻派发一个带回归用例的短小修复子会话向前修复（Fix-Forward），保持并行流水线高吞吐而不大面积回滚停摆。

---

## 5. 托管生命周期、待介入与待验收治理

### 一键主控交接（Matter Handover）

当事项原主控额度耗尽、触发限流、需要换模型或临时离开时，可通过 Web 事项抽屉 **「交接主控」** 按钮、CLI `pier matter handover` 或 MCP `matter_handover` 一键把在途事项完整交给新主控接棒：

- **单事务原子切换（SQLite / PostgreSQL 对称）**：在一个数据库事务内将原主控（未传 `--from` 时收敛除目标外的全部现有主控）降级为 `member / done`（保留全部摘要、历史与加入时间）、将目标会话升格为唯一活跃 `coordinator`，并将归属旧主控的全部非终态托管单（`active` / `reviewing` / `waiting-approval` / `needs-human` / `paused-by-human`）批量改绑给新主控，完整保留轮次与历史；重复提交同一 `--to` 天然幂等。
- **在途回调即时重绑**：交接提交后立即为新主控唤醒所有处于 `reviewing` / `pendingCallback` 的被接管托管单，确保在途验收回调第一时间送达新主控，既不丢失也不再重复发给旧主控。
- **防双主控撞车硬护栏**：旧主控被降级后，若恢复并尝试调用 `POST /api/matters/dispatch`、`matter_dispatch` 或 `pier matter dispatch`，服务端直接返回 **`409 coordinator_handed_over`** 并明确指明当前活跃主控 ID，杜绝盲派改脏工作树。
- **容错交接通知与结构化交接卡（fail-open）**：默认向旧主控发送简洁停手通知（加 `--ask-brief` 可提示其仅补记共享记忆），并向新主控推送结构化 `<pier-matter-handover>` 交接卡（含事项背景、共享记忆 key 列表、本次接管的在途托管单与近期已完成子会话摘要）；即便旧主控离线或通知失败，也不会回滚已提交的交接。

### 额度耗尽或限流时无缝换通道/换模型继续

遇到模型额度耗尽或限流时，除了把整个在途事项交接给新主控，也可以直接在当前会话里一键带着原会话上下文换通道或换模型继续。在 CLI 中，用 `pier fork <session>` 在原运行时分叉，用 `pier fork <session> --agent <id>` 跨运行时接续；HTTP 工具 `session_fork` 通过 `agent` 指定目标，stdio MCP 同名工具提供原运行时分叉。切换时新会话自动带上源 ID、标题和最近一条助手回复的短摘录，关键指令可通过 `--text` 补充。

Matters 通过 `onSessionCreated` 继承源会话的事项和上下文模式，并将其作为主控或子会话参与的未结托管转给新会话。若原会话是主控，新会话接任，原会话保留历史并转为成员。独立会话没有可继承的事项。

### 判断子会话何时可验收

子会话显示 `idle` 但 `waiting` 仍有待办时，后台任务尚未结束。Matters 等待任务结束再发起验收。同一份输出重复上报空闲状态或更新目录不会额外消耗轮次。同一轮内追加的新回复可以单独计数。只有与该回调关联的主控验收轮完成后，托管才会自动收口。

### 完整状态机与自动流转机制

```mermaid
flowchart TB
  ACT["active<br/>托管执行中"]
  REV["reviewing<br/>待主控验收"]
  DONE["completed<br/>验收通过收口"]
  APPR["waiting-approval<br/>待原生审批"]
  HUM["needs-human<br/>待人工拍板"]
  PAUSE["paused-by-human<br/>人工接管暂停"]
  CAN["cancelled<br/>已取消"]

  ACT -->|"子会话完成轮次"| REV
  REV -->|"session_send /<br/>--as-agent 打回"| ACT
  REV -->|"主控阅毕回 idle<br/>或验收归档"| DONE

  ACT -->|"触发原生审批"| APPR
  APPR -->|"用户批准继续"| ACT

  ACT & REV -->|"达到轮次熔断<br/>或 matter_escalate"| HUM
  HUM -->|"点击拍板选项<br/>或恢复托管"| ACT

  ACT & REV & HUM & APPR -->|"用户显式接管"| PAUSE
  PAUSE -->|"恢复托管"| ACT

  HUM & PAUSE -->|"取消托管<br/>或移出事项"| CAN
```

核心治理机制说明：

- **不打断正在对话的主控（事件驱动合并回调）**：托管状态持久化在独立 `matters.sqlite`，引擎直接监听底层原生运行时的真实状态变更（子会话无需在 Prompt 中背诵回调指令）。主控处于 `running` 或 `waiting-approval` 时，多个子会话陆续完成会静默排队；等主控回到 `idle` 后，引擎在基础去抖窗口（默认 `coalesceMs = 800 ms`）与事项策略配置的并行合批窗口（`callbackBatchWindowMs`，可配 `0..60_000 ms`）内把同批子会话的结构化回执（`receipt` / `doneWhen` 摘要）合并为**一条** `<pier-matter-events>` 唤醒主控；紧急审批、人工升级或最后一个运行中的并行子会话停稳时立即投递，绝不抢断你正在和主控的对话。
- **守护进程级无进展看门狗（`stallTimeoutMs`）**：控制面独立追踪托管子会话的实质进展（新回复、回合结束、回执更新与验收项核销），超过 `stallTimeoutMs` 无进展自动提醒主控或升级 `needs-human`，全程消耗 0 轮 LLM 轮询。
- **中层防提前冒泡**：递归派发的中层主控（`childRole: "coordinator"`）在自身还有未完结的下级托管单时，其阶段性空闲**不会**提前惊动上级主控；待所有下级托管完结并完成总结后，才向上汇报。
- **原生审批透传（`waiting-approval`）**：子会话触发原生审批时，托管状态同步变为 `waiting-approval` 并浮出到工作台等待人工审批；开启自动唤醒时会同步知会主控（不消耗自动验收轮次），审批决定权始终归用户。
- **待人工拍板（`needs-human`）与会话顶部行动卡**：当触发自动推进上限熔断（默认 `maxAutoRounds = 20`，可配 `0..100`）、自动唤醒失败或主控调用 `matter_escalate` / `pier matter escalate` 时，托管单进入 `needs-human` 并去重汇入工作台「待介入」（同一托管单严格只归属子会话计数一次，绝不重复算到主控上）。打开子会话或主控会话时，顶部 `thread.top` 均会渲染结构化**待拍板行动卡**，展示任务目标、升级原因、轮次计数与可点击的**建议选项按钮**（点击选项自动发送拍板意见、重置轮次并恢复 `active`），以及一键 **「标为已完成」**、**「恢复托管」**、**「取消托管」**。直接向子会话发送消息会保留待拍板状态。
- **人工插话与接管**。向托管中的子会话补充消息不会自动暂停托管。消息送达后，主控等待子会话处理新输入再验收。排队时，上一轮结束不会触发新输入的验收。要暂停自动回调，请点击「接管」或运行 `pier matter takeover <delegationId>`。处理完毕后点击「恢复托管」或运行 `pier matter resume <delegationId>`，系统会重新核对子会话状态。

![会话顶部待介入拍板行动卡与右侧 PierSidePane 并排工作台实景](./images/matters-action-card-sidepane.png)

_图 4：三栏并排协同实景——中间主控会话顶部常驻「子任务待拍板」行动卡，一键点击建议选项即可下发决策并恢复托管；点击消息里的 `file://` 产物芯片后，右侧 `PierSidePane` 即刻并排渲染隔离沙箱 HTML 验收看板，顶栏同时挂载常驻「终端」与「浏览器」工作台标签。_

#### 待验收（`reviewing`）的三条平滑收口路径

1. **主控阅毕自动收口**：当主控收到 `reviewing` 回调、完成本轮核查并回到 `idle`，且未打回子会话重新运行也未升级时，引擎自动将该 `reviewing` 托管单收口为 `completed`（若为普通成员最后一条未结托管，同时把成员状态转为 `done`；若主控本轮失败或被中断则保持 `reviewing` 防误收口）。
2. **显式 CLI / MCP 收口**：主控或用户随时可执行 `pier matter delegation <id> --status completed --summary "验证通过"` 或调用 `matter_delegate(delegationId, status="completed")`。
3. **侧栏一键验收归档**：在 Web 侧栏对 `reviewing` 会话点悬停「验收通过并归档」或通过 `pier matter note <childId> --state done|archived`，服务端同步把对应的 `reviewing` 托管单置为 `completed`。

### 常见排障与反模式避坑清单

| 反模式 / 常见现象                                      | 根因与风险                                                               | 正确做法                                                                                                                     |
| ------------------------------------------------------ | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| **让主控亲自写大段代码或跑长测试**                     | 主控长时间处于 `running`，既阻塞人类继续提想法，也延迟接收其他子会话回调 | 保持主控轻量统筹；把独立编码、排障、长测试一律通过 `matter_dispatch` 下放给子会话                                            |
| **多路子会话挤在同一个工作目录**                       | 产生 `.git/index.lock` 争用、互相覆盖修改、diff 混杂无法独立验收         | 每条并行线提前 `git worktree add -b feat/<track>` 分配独立目录，并在派发指令写明文件写边界                                   |
| **用运行时原生 subagent 替代正式派发**                 | 事项侧栏与花名册完全不可见，无法回调、无法中断接管、无法统一验收         | 独立交付一律走 `matter_dispatch` / `pier matter dispatch`；原生 subagent 仅做单回合只读检索                                  |
| **把 API Key 或私钥写进共享记忆或 `plugins.json`**     | 共享记忆会对事项内所有协作会话暴露，配置明文也易随备份泄露               | 密钥留在本地环境变量或权限 `0600` 的 `providers.json`；共享记忆只存规范、路径与架构决策                                      |
| **想暂停托管时只向子会话发消息**                       | 人工插话后自动回调仍然有效                                               | 使用 `pier matter takeover <id>` 暂停回调，处理后用 `pier matter resume <id>` 恢复                                           |
| **几十条会话全部堆在活跃列表，每次排查盲目全量深读**   | 侧栏噪声大、上下文窗口被无关旧会话迅速耗尽                               | 检索先加 `--only-active` / `--query`；读后用 `pier matter note` 回写摘要与状态；常用侧栏悬停归档与头部 `清理 N` 保持列表清爽 |
| **跨运行时派发时硬传 `--mcp read-write` 导致创建失败** | 部分桌面运行时（如无动态会话 MCP 能力时）不支持强挂 session MCP          | CLI 派发时省略 `--mcp` 由 Pier 自动按运行时能力协商；无 MCP 的子会话仍可通过 `pier matter show` 读取记忆                     |
| **触发 `needs-human` 但只写了一句「卡住了」**          | 人工还得翻半天日志才能知道需要拍什么板                                   | 升级时务必用 `--reason` 写清卡点并用多个 `--option` 给出可直接点击拍板的候选方案                                             |

---

## 6. 完整命令、MCP 工具与 API 速查

### CLI 命令速查

```sh
# 0. 一条命令零手工自举（新建事项 + 升格已有会话或直启新主控 + 写入初始记忆）
pier matter start "Web Platform" \
  --summary "核心平台研发统筹" \
  --session "$SELF_ID" \
  --memory "主仓 ~/workspace/acme-app，独立 worktree 开发"
pier matter start "Release v1.0" \
  --parent "$ROOT_ID" \
  --prompt "拆分 v1.0 并行线并开始派发" \
  --cwd ~/workspace/acme-app --memory-key goals --memory "v1.0 交付清单"

# 1. 查看事项工作区快照 / 仅看根级事项 / 包含已归档事项
pier matter list
pier matter list --parent root
pier matter list --all

# 2. 创建或更新根事项与子事项（支持轮次上限 0..100 默认 20、--no-auto-wake 与默认权限）
pier matter create "Web Platform" \
  --summary "核心平台研发统筹" --max-auto-rounds 20
pier matter create "Release v1.0" \
  --parent "$ROOT_ID" --permission-mode auto
pier matter update "$ROOT_ID" --max-auto-rounds 20

# 3. 检索事项上下文、祖先继承记忆、会话花名册与托管进度
pier matter show "$MATTER_ID" --only-active --query sidebar --descendants

# 4. 非阻塞派发正式子会话（默认继承主控运行时、设备、目录与对称权限）
pier matter dispatch "$MATTER_ID" \
  --supervisor "$LEAD_ID" \
  --cwd ~/.pier-worktrees/acme-app/sidebar-ux \
  --goal "优化侧栏速切器与键盘导航" \
  --acceptance "桌面与移动浅深色实测通过，仅本地 commit"

# 5. 回写花名册短摘要、标签与工作状态（仅写 matters.sqlite）
pier matter note "$CHILD_ID" \
  --summary "完成侧栏速切器与 Playwright 四象限验证" \
  --tags web,sidebar --state done

# 6. 主控向子会话发补充指令，用 --as-agent 标明来源
pier send "$CHILD_ID" --as-agent --text "请补充验证移动端 390px 无溢出"

# 7. 归类或移出既有会话（主控默认 collaborate；成员默认 organize 零注入）
pier matter assign "$MATTER_ID" "$SESSION_ID" --role member
pier matter assign "$MATTER_ID" "$LEAD_ID" --role coordinator
pier matter unassign "$SESSION_ID"   # 加 --keep-delegations 保留托管单

# 8. 管理共享记忆（自动返回祖先继承记忆 + 本事项自有记忆）
pier matter memory "$MATTER_ID"
pier matter memory "$MATTER_ID" \
  --set principles --title "核心原则" --content "核心零耦合、原生会话零污染"
pier matter memory "$MATTER_ID" --delete principles

# 9. 手动建立托管、筛选托管单、收口/恢复托管、升级至「待介入」
pier matter delegate "$MATTER_ID" "$LEAD_ID" "$CHILD_ID" \
  --goal "完成单测与文档" --acceptance "全量测试通过"
pier matter delegations "$MATTER_ID" --open
pier matter delegations --status reviewing,needs-human
pier matter delegation "$DELEGATION_ID" \
  --status completed --summary "已验收集成至 next"
pier matter delegation "$DELEGATION_ID" \
  --status active --reset-auto-rounds --clear-escalation
pier matter escalate "$DELEGATION_ID" \
  --reason "需拍板旧版接口是否保留兼容层" \
  --option "保留一版兼容层" --option "直接移除"

# 10. 一键原子交接事项主控（支持 --from、--note、--ask-brief、--no-notify）
pier matter handover "$MATTER_ID" \
  --to "$NEW_LEAD_ID" \
  --note "原主控额度耗尽，请接手剩余 PR 验收" \
  --ask-brief
```

### MCP 工具（19 个）与 HTTP 端点

安装 `@ai-pier/plugin-matters` 后，MCP 服务在原有核心工具基础上额外注册 19 个标准工具（完整参数契约见 [CLI、MCP 与 HTTP 参考](./api.md)）：

- **只读（`read` / `read-write`）**：`matters_list`、`matter_context`、`matter_intake_candidates`、`matter_context_pack_get`、`matter_native_groups_list`
- **读写编排（`read-write`）**：`matter_bootstrap`、`matter_session_note`、`matter_create`、`matter_memory_upsert`、`matter_memory_delete`、`matter_assign`、`matter_dispatch`、`matter_delegate`、`matter_escalate`、`matter_handover`、`matter_route`、`matter_context_pack_set`、`matter_import_groups`、`matter_learn_habits`

自动归组时用 `matter_intake_candidates` 查询候选，再用 `matter_route` 提交归组决定。遇到 `waiting_user_confirmation` 时，等待用户确认后再派发。新增共享记忆可向 `POST /api/matters/:matterId/memory` 提交标题和内容，由服务端分配唯一键。指定键编辑仍用 `PUT /api/matters/:matterId/memory/:key`。

自动归组的 `create_matter` 会将 `goal`（输入上限 1000 字）写入事项简介 `matters.summary`（省略时为空，不复读标题），会话摘要仍限 500 字；直接归组、回执前 pending 重放与卡片确认均一致。SQLite 幂等补列与 PostgreSQL v13 迁移保存初始简介，未改动时可安全撤销，修改或清空初始简介后拒绝撤销，历史空简介仍兼容。直接升级主控或卡片确认时，仅当此前实质调研/讨论已形成确认目标、核实事实、范围或约束才引导沉淀共享记忆，首轮直接开工或未定结论则跳过，不复读 `title`/`goal`；先用 `matter_context`（CLI：`pier matter show <matterId>`）去重父事项/已有记忆，再按需用 `matter_memory_upsert`（CLI：`pier matter memory <matterId> --set <key> --title ... --content ...`）记录。加入已有事项仅增量补充本轮新增的已确认结论，不覆盖已有记忆；仅写客观事实与已定结论，不堆聊天流水账，派 `plan` 盲出方案前勿写入主控个人草案或倾向。

所有 HTTP 接口挂载在鉴权保护的 `/api/matters/*` 命名空间下（包含统一自举端点 `POST /api/matters/bootstrap` 与原子主控交接端点 `POST /api/matters/:matterId/handover`，受管理员与多租户资源 ACL 保护，单会话分享访客默认拒绝 `403`）；`needs-human` 托管单自动接入统一注意力接口 `GET /api/attention`。通过 `POST /api/sessions` 或 `POST /api/workspace/sessions` 创建会话时，也可传入 `pluginData.matters` 直接将新会话归入指定事项。

### 卸载插件与自定义记忆后端（嵌入式 Hub）

```sh
# 停用并卸载事项插件（/api/matters/* 返回 404，核心与原生会话不受影响）
pier plugin remove matters
pier connect --restart
```

在嵌入式多租户 Hub（`@ai-pier/hub` / `createPierHub`）中，可通过 `plugins: []` 关闭插件，或通过 `createMattersPlugin({ memoryStore: customStore })` 替换默认 SQLite 记忆后端：

```ts
import { createPierHub } from '@ai-pier/hub';
import { createMattersPlugin } from '@ai-pier/plugin-matters';
import { createTerminalPlugin } from '@ai-pier/plugin-terminal';
import { createPreviewPlugin } from '@ai-pier/plugin-preview';

const hub = createPierHub({
  stateDir: './pier-state',
  plugins: [
    createMattersPlugin({ memoryStore: customStore }),
    createTerminalPlugin(),
    createPreviewPlugin(),
  ],
});
```
