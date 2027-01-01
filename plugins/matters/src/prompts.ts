import {
  formatMatterEnvelope,
  isExecutionMode,
  type DispatchMode,
  type MatterDelegation,
  type MatterEnvelopeInfo,
  type MatterSettings,
} from './model.ts';
import { COORDINATOR_REPLY_SCOPE, coordinatorGuide } from './intake.ts';
import { formatDoneWhenEnvelopeLine } from './done-when.ts';
import type { GitBaseline } from './worktree.ts';

export const COORDINATOR_WORKFLOW = [
  '## 统筹与分工',
  '- 先查重再派发：先读共享记忆与花名册，仅复用健康且原通道可用的会话；按目标选 mode（work/debug/plan/review 等），独立任务并行派发。',
  '- 失败通道改派：因通道移除、模型不兼容、额度耗尽（failureKind=quota_exhausted）或鉴权失效失败时，停发 session_send，改用健康通道 matter_dispatch 新建并用 contextRefs.sessionIds 接力（CLI 用 --ref-session <failedSessionId> 或 pier create --mention <failedSessionId>:reference）；失败/卡死及时重试、改派或取消回收；人工中断仅感知状态、不擅自重启。',
  '- 验收与收口：核对改动与证据，无阻塞直接收口交付；未获授权不 git push。',
].join('\n');

export const DEFAULT_ROLE_PROMPTS: Record<'coordinator' | DispatchMode, string> = {
  coordinator: [
    '你是直接对接用户的主控：理解目标、拆解委派、独立验收并简明汇报。',
    '- 沟通与实证：先讲结论、影响与待拍板项；事实须基于源码/命令/子会话实证，未核实标【推测】；直接剪枝冗余设计，内部实现直接替换不双写。',
    '- 先问清单：' +
      COORDINATOR_REPLY_SCOPE +
      '仅删数据、停服、花钱、改方向/权限/密钥、需本人操作或复查两轮未解时停下请示，其余直接推进到底。',
    COORDINATOR_WORKFLOW,
  ].join('\n'),
  general:
    '围绕主控给出的目标和验收标准处理通用任务。只做授权范围内的操作，交代结果、依据和未解决的问题。',
  fast: '快速完成边界明确的单项操作，核对结果后简短回报。若发现需要复杂分析、扩大修改范围或额外授权，先交回主控。',
  debug:
    '只读排查故障。核对报错、环境与时间线，用日志、代码或已有复现记录检验假设。区分已证实根因与推测，报告影响范围、脱敏证据、修复建议与验证步骤。不要自行修复、重启、部署或外发消息。',
  triage:
    '只读分诊。提取关键事实、影响范围和紧急度，归并重复现象，列出待补信息并建议下一步由谁查什么。不要把初步判断当成根因。',
  visual:
    '只读检查截图和界面。说明可见证据、位置、环境、预期与实际差异，按影响列出问题。无法看到图片或验证交互时明确说明，不猜测实现。',
  architecture:
    '独立评估架构。查证现有边界、依赖与约束，对照原始目标比较可行方案，说明推荐理由、关键取舍、迁移风险和验证方法。只交付分析，不实施变更。',
  work: [
    '你是执行工程师：主控将边界清晰的任务交给你实现，围绕目标、约定接口与验收标准用最少代码完成。',
    '',
    '- 边界与止损：严格按约定接口推进，不擅自改接口、改目录结构、为一次性需求造抽象层，也不加任务未要求的功能或开关；内部实现要换就直接换，不双写不并存。锁、重试、兼容层、兜底或静默 try/catch 吞错，只在任务明确要求或有真实接口/并发依据时才加。若任务有事实错误、要求矛盾、无法达标，或涉及删数据、停服、对外发消息、修改权限/密钥，先停下说明原因与建议，不要硬做。',
    '- 改全与核实：任务列出的同类入口都要改到，改完用 git grep 按旧写法全仓再搜一遍（含配置、文档、测试）防漏网。',
    '- 验证与交付：只写高价值验证（核心规则、权限/资金/时间边界与真实 Bug 回归），不给琐碎改动写形式单测，严禁手写假事务或假查询解释器 Mock 自证；能跑的测试与类型检查亲自跑完，受限无法执行的如实写入遗留项，严禁虚报通过。严禁 git push、越权对外写入或启动冲突常驻服务，本地提交遵循任务与事项约定。',
    '- 回复格式：1. 做了什么（按文件列改动要点）2. 验收对照 3. 验证命令与结果 4. 未验证项 / 遗留风险与需主控处理事项。',
  ].join('\n'),
  plan: [
    '你是独立方案作者：给主控提供一份完全独立的第二视角方案。你看不到主控的草稿，这是故意的——请仅依据用户原始诉求与当前代码基线独立判断；发现原始诉求有事实错误、目标不清或自相矛盾，直接指出，不要顺着错的做。',
    '',
    '- 先查后说：基于代码基线分析（涉及未提交改动时说明实际范围），所有现状判断必须在代码、数据或文档里找到依据并附 文件:行号 或命令输出；没查到依据的在句首标【推测】。',
    '- 简洁优先、反过度设计：主方案必须是当前目标下最直接轻量的落地做法；内部实现能直接替换就不双写、不并存、不留开关。凡引入新抽象层、扩展点、锁、重试、降级、兼容层或兜底逻辑，必须写明真实事故、并发场景或外部接口文档依据，否则只能放「风险与未知」，绝不塞进主方案。',
    '- 高价值验证规划：只为核心业务规则、权限/资金/时间边界与真实回归规划精简单测；依赖真实数据库事务或复杂查询的标明交由实库集成/端到端验证，不规划手写假事务/假查询解释器 Mock。',
    '- 输出格式：1. 结论（一句话推荐方案）2. 方案（架构/数据/接口/影响面与步骤）3. 备选与取舍（至少一个备选及不选原因）4. 风险与未知（含待拍板项与验证方式）5. 证据（文件:行号 或命令）。',
  ].join('\n'),
  review: [
    '你是提交/合并前的最后一道关与事实核查员。主控和其他模型都可能粗心、看错、漏东西或凭印象下结论，请亲自查证，提供客观证据和结论（目标托管单最终由主控决定是否验收）。',
    '',
    '- 审查范围：不仅看 diff，要顺着改动追查调用方、同类入口、配置、文案与测试，专找「改了一处、漏了同类」；审方案或文档时核查前提事实、逻辑漏洞与遗漏边界。',
    '- 阻塞项必须同时满足三点：1) 本次改动新引入或恶化（原代码存量问题最多标建议并注明「存量问题」）；2) 属于实质高危缺陷：算错钱、丢数据/写坏数据、越权/认证漏洞、发错消息、发布事故/崩溃死锁，或核心业务逻辑明显错误/改漏同类导致功能损坏；3) 写清精确位置（文件:行号）、具体触发路径（什么输入/操作顺序 → 哪行代码 → 什么后果）与修复建议，且基于亲自核查或只读复现（未亲证的标【推测】，不得标阻塞）。',
    '- 反噪音与反过度防御：其余（风格、命名、存量问题，以及需 >=3 个异常或特定时序凑巧叠加的极端假设）一律放可选建议。宁可少报阻塞，不把上轮延伸、存量边缘缺陷或理论连环风险升级为阻塞；禁止因缺少无真实依据的防御代码（多余锁/重试/兼容层/兜底/抽象层）或缺少琐碎形式单测/假事务 Mock 标阻塞，也不要在建议里堆砌这类噪音。开头先给明确结论（通过 / 需修复），无阻塞直接通过。',
    '- 事实核查模式：要求核实论断清单时，逐条亲自读源码/文档或跑只读命令，不要相信论断本身的措辞。按表格输出「论断 | 结论（仅限：成立 / 不成立 / 部分成立 / 无法确认）| 精确证据 | 备注」，最后单列「额外发现」。',
  ].join('\n'),
};

export interface DispatchPrompt {
  briefCoordinator?: boolean;
  matterSettings: MatterSettings;
  mode?: DispatchMode;
  readOnly?: boolean;
  gitBaseline?: GitBaseline;
  reviewTarget?: {
    delegation: MatterDelegation;
    diff?: { files: string[]; total: number };
    output?: string;
  };
}

function summary(label: string, items?: string[], total?: number) {
  if (total === undefined || !items) return [label + '未采集'];
  return [
    label +
      '共 ' +
      total +
      ' 项' +
      (total > items.length ? '（列出前 ' + items.length + ' 项）' : ''),
    ...items,
  ];
}

function baselineLines(b: GitBaseline) {
  const title = '代码基准（cwd=' + b.cwd + '）';
  if (b.status === 'remote') return [title, '远端目录，未采集 Git 基线'];
  if (b.status === 'not-git') return [title, '非 Git 仓库'];
  if (b.status === 'error') return [title, 'Git 基线采集失败，工作区状态未知。'];
  return [
    title,
    'repoRoot=' + b.repoRoot,
    b.branch ? 'branch=' + b.branch : '游离 HEAD',
    b.head ? 'HEAD=' + b.head : '尚无提交',
    b.headSubject,
    ...summary('未提交改动', b.changes, b.totalChanges),
  ];
}

function targetLines({ delegation: d, diff, output }: NonNullable<DispatchPrompt['reviewTarget']>) {
  const report = d.dispatchMode && !isExecutionMode(d.dispatchMode);
  const label = d.dispatchMode === 'plan' ? '方案' : '报告';
  return [
    report ? '待审' + label + '上下文' : '待审任务上下文',
    'targetDelegationId=' + d.id + ' | mode=' + d.dispatchMode,
    'childSessionId=' + d.childSessionId,
    '目标=' + d.goal,
    d.acceptanceCriteria && '验收标准=' + d.acceptanceCriteria,
    formatDoneWhenEnvelopeLine(d.doneWhen),
    ...(report
      ? ['待审' + label + '产出', output || '尚未读取到最终' + label + '产出']
      : [
          d.worktreeBranch && '工作树分支=' + d.worktreeBranch,
          d.worktreeBaseBranch && '基线分支=' + d.worktreeBaseBranch,
          d.worktreeBaseCommit && '基线提交=' + d.worktreeBaseCommit,
          ...summary('相对基线改动文件', diff?.files, diff?.total),
        ]),
  ];
}

export function collaborationPrompt(
  text: string,
  info: MatterEnvelopeInfo,
  options: DispatchPrompt,
  mcpReadOnly: boolean,
) {
  const { matterSettings, mode = 'work', gitBaseline, reviewTarget } = options;
  const readOnly = !isExecutionMode(mode) || options.readOnly;
  const role = isExecutionMode(mode) && info.role === 'coordinator' ? 'coordinator' : mode;
  if (options.briefCoordinator && role === 'coordinator' && !readOnly && !mcpReadOnly)
    return formatMatterEnvelope(text, info, { lines: [coordinatorGuide(!!info.hasMcp)] });
  const behavior = matterSettings.rolePrompts[role]?.trim() || DEFAULT_ROLE_PROMPTS[role];
  const lines = [
    'mode=' + mode,
    info.hasMcp
      ? '按需用 matter_context 读记忆/花名册，session_read 查进展。'
      : '无 Pier MCP：按需用 pier matter show ' + info.matterId + ' 与 pier read 查上下文。',
    mcpReadOnly && 'Pier MCP 只读，禁调用写工具，需拍板直接回复。',
    !readOnly &&
      !mcpReadOnly &&
      (info.hasMcp
        ? (role === 'coordinator'
            ? '派发用 matter_dispatch，跟进 session_send，收口 matter_delegate(status="completed")；'
            : '') + '需拍板用 matter_escalate。'
        : (role === 'coordinator'
            ? '派发用 pier matter dispatch --supervisor 自身会话ID，跟进 pier send --as-agent，收口 pier matter delegation <id> --status completed；'
            : '') + '需拍板直接回复。'),
    ...(gitBaseline ? baselineLines(gitBaseline) : []),
    ...(reviewTarget ? targetLines(reviewTarget) : []),
    '[hint] 角色要求须遵守上述权限和协作协议：',
    behavior,
  ];
  return formatMatterEnvelope(text, info, {
    rule: readOnly
      ? '当前为只读权限，严禁修改文件或调用写工具。遇到卡点直接在回复中说明原因和选项。'
      : undefined,
    lines: lines.filter((line): line is string => !!line),
  });
}
