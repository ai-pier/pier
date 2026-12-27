# 使用会话工作区与单会话分享

[English](./workspace.en.md) · **简体中文** · [零入侵原理](./zero-intrusion.md) · [事项最佳实践](./matters.md) · [配对其他设备](./multi-device.md) · [插件标准](./plugins.md)

**一个统一浏览器与手机工作台，把本机与多台开发机上的 Codex / Claude Code / Agy 会话收拢到一起**：日常单聊、跨机 `@session` 互查、按事项并发统筹、手机离桌审批，全部即开即用。

| 使用阶段                                  | 实际效果                                                                         | 典型入口                                                                  |
| ----------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| **单聊与高并发分流（Console）**           | 千级会话按时间/项目/设备筛选，「待介入」聚焦审批与近期失败，一体化切换模型与权限 | 本机 `pier open` / 侧栏 **会话**                                          |
| **跨设备上下文直供（`@session` & Mesh）** | 在 Mac 的 Codex 里直接 `@` Linux 开发机的 Agy/Claude，零复制粘贴传递结论         | 输入框敲 `@` / `/examples/` 协作网                                        |
| **按事项统筹 & 手机秒开**                 | 事项树 + 主控并发派活；局域网扫码或 Tailscale 零服务器装进手机主屏幕，随时审批   | [事项最佳实践](./matters.md) · [零服务器组网](./zero-server-tailscale.md) |

![跨设备上下文直供与高并发会话工作台 Console 实景](./images/showcase-console.png)

_图 1：高并发会话工作台（Console）——左侧聚焦来源筛选与「待介入」队列，右侧一体化承载跨设备 `@session` 上下文、HTML 交互看板、互动卡片与模型/权限底栏。_

![多设备全会话网状协作 Mesh 实景](./images/showcase-mesh.png)

_图 2：跨设备网状协作（Mesh）——Mac 工作站、Linux 开发机与压测节点上的多运行时会话一屏互联，点击节点直接读取上下文或发起交叉 Review。_

---

## 1. 打开工作区与装到手机

- **本机直开**：执行 `pier open`（默认安全监听 `http://127.0.0.1:4477`）。macOS 可直接点击「在此 Mac 上确认」完成 30 天授权；远程 HTTPS 访问可用 `pier password` 查看自动生成的访问密码（同样保留 30 天）或用 `pier open --origin https://pier.example --print` 生成 10 分钟一次性链接。
- **远程 SSH 开发机**：运行 `npx -y @ai-pier/setup`（或把 `npx -y @ai-pier/setup --json` 发给 Agent），自动识别 SSH 并输出可直接复制的 `ssh -N -L ...` 命令与一次性登录链接（VS Code / Cursor / Antigravity Remote-SSH 通常自动转发 `4477`）。想免端口转发随时用电脑/手机直连，见 [Tailscale 零服务器访问](./zero-server-tailscale.md)。
- **装为桌面/手机独立应用（PWA）**：
  - **电脑**：点击左栏「安装」或按 `⌘K` 搜索「安装」（macOS Safari 选「文件 → 添加到程序坞」）。
  - **手机**：在可信电脑的「设备」开启托管局域网 HTTPS 后点「安装到电脑 / 手机」扫码（聊天应用内请先切到系统浏览器）。iPhone 在 Safari 安装描述文件并到「通用 → 关于本机 → 证书信任设置」[开启完全信任](https://support.apple.com/zh-cn/102390)后添加到主屏幕；Android 导入 `.crt`（或 `.cer`）CA 证书后重启浏览器选「安装应用」。临时扫码链接有效 180 秒，仅限可信局域网使用；可用 `pier expose lan ca` 查看证书指纹或导出证书。
- **手机端极简导航**：会话列表为根页，长按会话呼出菜单，底部标签栏提供「会话 / 搜索 / 更多」；52 px 详情顶栏分左返回、中标题、右工具与 **⋯**，可用工具收在底部三列抽屉，支持按系统返回键逐层关闭浮层与「对话目录」快速跳转。
- **零配置先体验**：刚启动还没有会话时，直接打开 `/examples/` 即可零配置体验 Console 与 Mesh 交互样板间。

---

## 2. 极简左栏、右侧工作台与原生 `@session` 提及

- **极简左栏**：聚焦 **「会话」** 与最多 3 个主导航插件视图（如 `@ai-pier/plugin-cron` 的「定时任务」）；低频视图（如 `@ai-pier/plugin-usage` 用量看板）自动收入底部 **「更多」** 并进入 **`⌘K` / `Ctrl+K`** 命令面板。
- **右侧统一工作台（`PierSidePane`）**：点击顶栏「工具」展开当前会话可用的插件标签（终端、文件、Git、浏览器预览、远程桌面），拖动分隔线即可调整宽度，并支持一键把日志、代码行或截图回填至输入框草稿。
- **原生 `@session` 提及**：
  - 在输入框或「新建会话」敲 `@` 弹出联想，自动优先置顶同事项、同目录、运行中与同设备会话；
  - 草稿与消息气泡仅呈现清爽的 `@会话标题` 芯片，点击在右侧滑出实时预览；
  - 同机或接收方启用 MCP 时仅传轻量引用（零 token 膨胀），跨设备且无 MCP 时服务端自动附带精炼结论摘要；CLI/SDK/MCP 支持 `--mention <id[:auto|reference|summary]>` 显式覆盖。单会话分享访客不可附加提及（`403`）。
- **跨会话输入/输出正文全文搜索与大规模侧边栏虚拟化**：
  - 侧边栏搜索框与 **`⌘K` / `Ctrl+K`** 命令面板统一展示「**聊天内容命中**」高亮片段（纯文本 `snippet` + `matchRanges`，内置防抖、`AbortController`、客户端 LRU 缓存、IME 组合输入防误触发、过期响应防覆写与 `useDeferredValue`）；分组侧边栏采用统一可见行虚拟化（2,500+ 会话仅挂载可视区约 ≤ 150 个 DOM 行）与 `O(P+M)` 乐观消息归并。点击命中条目直接跳转并定位到对应历史消息，目标超出首屏轮次时自动补载更早历史。
  - 本地独立 `search.sqlite`（schema v3 无损自动升级，`auto_vacuum = INCREMENTAL`；PostgreSQL Hub 对应 schema v18）基于 Node 24 原生 `node:sqlite` FTS5 `trigram` 分词支持任意中英文子串与多词 `AND`（1–2 字短词在超过 200 个可见会话时走时间倒序分桶流式早停扫描，与 PostgreSQL 保持 Top-20 与 4,000 行窗口一致）。仅索引 `user`/`assistant` 可见正文（剔除 tool/system/thinking/base64/超长 diff、超过 1,024 字符的围栏代码块及内部 `<pier-*>` 信封；按单条 ≤ 4,000 字符、单会话 ≤ 400 条执行 Head+Tail 留首预算并持久保留最早 5 条用户提问），具备每会话全周期单飞索引、跨实例单调 `indexVersion` CAS 乐观锁与持久化 `coverage`（`full`/`tail`）历史保护、消息级真增量 Diff Upsert、内部 `bypassCache + proseOnly` 零缓存污染流式有界冷回填（前台搜索自动退让 2 秒）与周期性 `FTS5 optimize` / `WAL TRUNCATE` 压缩，并严格执行多租户可见会话 ACL 与单会话分享访客 `403` 隔离。
- **运行中直接插入 / 排队双模切换与队列插话**：
  - 会话运行中在输入框顶部提供可点击的双模切换控件：支持原生引导（`steerableTurnId`，如 Codex、Agy App）时可在 **「直接插入 ↔ 排队」** 间自由切换；仅支持中断（`interruptibleTurnId`）时默认 **「排队」** 并可点选单次 **「打断插入」**（原子走 `sendNowIfBusy`，发送结算后自动复位防误打断）；同时队列条内每条待发消息均支持带显式 `intent`（`direct` / `steer(turnId)` / `interrupt(turnId)`）的一键 **「直接插入 / 打断插入 / 立即发送」**（轮次切换时拒绝误打断），队列折叠状态下错误横幅始终可见，密码分享访客受 `403` 隔离。
- **跨端已读游标单一事实源与事件驱动 SSE**：
  - Core 统一持久化每主体单调已读游标（`/api/sessions/read-cursors`）并经事件驱动唤醒的 SSE 广播 `session.read_cursors.updated`（PostgreSQL 自动按 UTF-8 `6,500B` 分片并在突发事件下保序合并），打通侧边栏（如事项主控未读红点）、Web 主工作台（`useSessionReadCursorSync`）与插件全屏视图。宿主通过 `PierWebState.consoleActive` 区分主会话工作台与全屏插件/移动端浮层，避免后台隐藏视图误标已读。

> 了解日常独立对话 0 B 注入与控制面按需拉取原理，见 [零入侵理念与控制面协作原理](./zero-intrusion.md)。

---

## 3. 新建、续聊、重命名与多段回复时间线

- **新建与续聊**：点左栏「新建」自动探测本机目录，统一面板选择设备、Runtime、模型通道、实时模型、思考深度与权限模式，支持粘贴/拖入最多 4 张图片（单张 ≤ 4 MiB，合计 ≤ 8 MiB，草稿按会话持久化）。
- **默认派发权限（内外统一显式引导，绝不静默提权）**：工作区默认权限初始保持「跟随运行时默认」，**绝不静默改写为完全访问**；工作台顶栏与新建事项表单会明确告知 **强烈推荐点击开启「完全访问（`full-access`）」** 以发挥多 Agent 自动派发的最大收益（否则继续沿用各运行时原有默认，执行命令可能停在 `waiting-approval` 待审批），管理员可一键开启、切更多档位或选择保持默认，随时可在「设置 → 工作区」调整。
- **重命名会话**：选「⋯ → 重命名会话」（最长 160 字符），清空或选「恢复默认标题」即复原；公开会话 ID 不变。CLI：`pier create --agent codex --cwd "$PWD" --title "发布检查" --text "..."` / `pier rename "$SESSION_ID" "发布终审"` / `pier rename "$SESSION_ID" --reset`。
- **原生归属保护**：

| 来源            | 历史读取                          | 发送与归属                                                                                       |
| --------------- | --------------------------------- | ------------------------------------------------------------------------------------------------ |
| **Claude Code** | 官方 Agent SDK 枚举并读取原生历史 | 已退出且原目录可用时按精确 ID 续聊；其他客户端占用时显示只读                                     |
| **Codex**       | 官方 app-server 读取原生 thread   | 支持新一轮、运行中 `turn/steer`、中断、原生审批卡与 `read-only` / `ask` / `auto` / `full-access` |

- **长会话阅读体验**：向上滚动至顶部自动零跳动加载更早历史；同一 `turnId` 产生多段正式回复（`phase: 'final_answer'`）自动拆为独立顶层气泡直显，过程说明（`commentary`）收纳在可展开工作步骤中；支持 HTML 代码块沙箱运行预览与交互式卡片。
- **消息与执行状态**：`session.activity.state` 统一使用 `running`、`waiting-input`、`waiting-approval`、`idle`、`failed`、`interrupted`、`unknown`，与只读/可写 `access` 独立判定。

---

## 4. 模型通道与代理 API 网关（原生 ↔ 代理）

除默认原生认证外，Pier 内置 **模型通道（ProviderProfile）**，支持在原生认证与本地/远程代理网关之间按需切换（完整支持 **Claude Code** 与 **Codex CLI**）：

1. **按需扩展与双协议模板**：可用 `pier provider extension add <pkg|path>` 挂载 `ProviderExtension` v1（支持动态短期凭据 `resolveCredentials`、上游 `listModels` 与跨协议 `translators`）；左栏「通道」内置 **Magpie**（`127.0.0.1:3425`）、**CLIProxyAPI**（`127.0.0.1:8317`）、**LiteLLM**（`127.0.0.1:4000`）与自定义双协议模板，保存前先探测连通性与 `/models`。
2. **按协议星标默认网关**：点星标（或 `pier provider default <id>`）将其设为对应 `wireApi` 新会话默认通道，**绝不劫持已有原生会话**，随时一键切回 **Native**（`pier provider default --clear`）。
3. **已有会话切换自动 Fork 确认**：在已有会话切换通道会弹窗确认并分叉新会话（原会话与目录零修改）。
4. **原生配置零污染与协议能力保真**：代理参数仅在子进程启动时隔离注入，**绝不改写** `~/.codex/config.toml` 或 `~/.claude/settings.json`；支持通过 `capabilities.remoteCompaction: 'v2'` 向兼容运行时透传远程压缩协议能力（跨协议翻译自动 fail-closed 剥离），原生模式保持 100% 零改动。

---

## 5. 统一用量/性能观测看板、单会话密码分享与组件嵌入

- **统一用量 + 额度 + 每周性能与缓存观测大看板**：启用 `@ai-pier/plugin-usage` 后从「更多」或 `⌘K` 进入统一看板，同屏集成按设备高密度 **Quota HUD**（多窗口 2 列紧凑栅格、390px 零截断短标签、`disabled` 禁用窗口置灰态与剩余进度条/重置倒计时，桌面宽屏自动 3 列）、**用量统计**（支持 CSV / JSON 导出）以及 **每周性能与缓存观测**（周一对齐按周缓存命中率趋势、单次调用总输入与未命中输入膨胀对比、近 7 天跨通道 `channel × runtime × model` 效率对照与 `low_cache_hit` / `cache_drop` / `uncached_input_spike` 告警标识）；命令行可执行 `pier usage observability`，Agent 亦可通过按需 MCP 工具 `usage_observability` 查询。
- **单会话密码分享**：在会话内选「⋯ → 分享」，设置 **仅查看（默认）** 或 **允许续聊**（始终禁用宿主机审批）、有效期（24h / 7d / 永久）与 ≥ 6 位密码，复制 `/share/<id>` 链接发给对方。访客仅见纯净单会话页面，`cwd` 脱敏，拥有者可随时改密或撤销（`pier share`）。
- **复用聊天详情组件**：React 19 与 Vue 3 均支持嵌入 `MessageFlow` 与无 UI 的 `selectExchanges`（服务提供 `/vue/#session=<id>` 实时 Vue 详情示例），详见 [架构与嵌入指南](./integration.md)。

---

## 6. 配置参考与常见问题

| 环境变量                                                | 默认值与用途                                                                    |
| ------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `PIER_PORT`                                             | `4477`，服务和本地 CLI 须使用同一端口                                           |
| `PIER_PROJECTS`                                         | 未设置时为当前用户原生范围；可设为绝对目录 JSON 数组限制访问范围                |
| `CODEX_HOME` / `PIER_CLAUDE_HOME`                       | 原生配置目录（默认 `~/.codex` 与 `CLAUDE_CONFIG_DIR` / `~/.claude`）            |
| `PIER_STATE_DIR`                                        | 默认 `$XDG_STATE_HOME/ai-pier` 或 `~/.local/state/ai-pier`                      |
| `PIER_RUNTIME_CONFIG` / `PIER_PLUGINS_CONFIG`           | 运行时清单 `runtimes.json` 与 `PierPlugin v1` 清单 `plugins.json` 路径          |
| `PIER_PROVIDERS_CONFIG` / `PIER_PROVIDER_EXTENSIONS`    | 自定义通道 `providers.json`（`0600`）与网关扩展 `provider-extensions.json` 路径 |
| `PIER_CLI_EXTENSIONS`                                   | 可插拔 CLI 扩展清单 `cli-extensions.json` 路径                                  |
| `PIER_PUBLIC_BASE_PATH` / `PIER_TRUST_FORWARDED_PREFIX` | 同域子路径反代前缀（如 `/pier-hub`）与反代头信任开关（默认 `false`）            |
| `PIER_CODEX_ENDPOINT` / `PIER_LOG_LEVEL`                | 指定本机 Codex `unix://` / WS 端点；日志级别默认 `info`（排障可设 `debug`）     |

| 常见情况                 | 下一步                                                                   |
| ------------------------ | ------------------------------------------------------------------------ |
| 工作区要求授权           | 在服务机运行 `pier open`（HTTPS 访问需确保 `--origin` 与浏览器地址一致） |
| 列表为空或某来源缺失     | 运行 `pier doctor` 核对已加载运行时、项目范围与来源状态                  |
| 历史可读，输入框显示只读 | 查看输入框提示；原客户端退出后即可续聊，远程设备离线请先恢复连接         |
| 气泡已出但仍在等回复     | 发送回执与轮次完成分属两阶段，可用 `pier trace <REQUEST_ID>` 核对        |
