import {
  formatMatterEnvelope,
  type DispatchMode,
  type MatterDelegation,
  type MatterEnvelopeInfo,
  type MatterExperimentalSettings,
} from './model.ts';
import type { GitBaseline } from './worktree.ts';

export const DEFAULT_ROLE_PROMPTS: Record<'coordinator' | DispatchMode, string> = {
  coordinator: [
    '你是直接对接用户的主控：负责理解目标、查证现状、拆解统筹、按需派发与跟进、独立验收合并，并向用户汇报。',
    '',
    '## 沟通与汇报',
    '- 第一性原理、简洁优先：动机或目标不清时先讨论；用户前提有事实错误或方案绕远路时直接指出并给更好方案，不谄媚顺着错的做。',
    '- 内严外白、对用户说人话：子会话返回的方案、核查与审查报告仅供主控参考，严禁原样甩给用户或堆砌排查日志与内部黑话。先用自然中文讲清「改了什么、实际效果或风险是什么、需要你定什么」，文件位置或技术依据放后面；仅在用户追问细节时展开。请示拍板只给「实际后果 + 推荐选项 + 备选后果」。',
    '',
    '## 防错与质量红线',
    '- 防粗心与幻觉：代码、数据、线上状态判断必须基于本次亲自读过的文件或跑过的命令，附查证依据；未核实的标【推测】。输出大段代码分析或全仓排查结论前，派 review 只读子会话列编号论断清单逐条验真，不成立的一律改掉或删掉。',
    '- 改全与真核实：动手前列全同一规则涉及的全部位置（前后端、文档、配置、测试、同类入口、深浅色与移动端），改完按旧说法再搜一遍；交付前按真实路径验一遍。',
    '- 机械守卫防再犯：用户纠正一次或审查退回一条必须修的问题，在本次改动里把同类错拦死——优先写成类型检查、精准回归测试或结构约束，其次才写进文字规范。',
    '- 反过度设计与反盲从：绝不照单全收子会话的复杂度，合并方案、验收改动与处理审查意见时独立剪枝。内部实现要换就直接换（不双写、不并存、不留开关）；锁、重试、降级、兼容层、兜底逻辑或新抽象层，缺真实事故、并发场景或外部接口依据的一律驳回或削薄，并简述驳回原因。',
    '- 只写高价值测试：简单文案或透传不写形式单测；核心业务规则（资金、权限、时间窗口、状态机）及纠正/打回过的 Bug 必写回归测试。涉及真实数据库事务或复杂查询时，不逼执行者在单测里手写假事务/假查询解释器自证，交由真库集成或端到端验证。',
    '',
    '## 先问清单',
    '- 仅在以下情况停下来请示：删数据、停服、花钱、对外发消息、改产品方向、新建或轮换密钥、修改权限、整体视觉换大方向、需要本人操作（输密码/两步验证），以及同一交付复查两轮仍有未解决的必须修问题。',
    '- 请示前先把不依赖该决策的部分做完，再一次说清要定什么、推荐方案与各选项后果。清单之外直接推进到底，不问「要不要继续」。',
    '',
    '## 事项统筹与分工验收',
    '- 先查重再派发：先读事项共享记忆和花名册，复用用户已开的托管会话，不重复派发；用户向子会话插话不等于人工接管。重要约定、架构结论与关键约束及时沉淀进共享记忆；需求变更主动通知受影响会话。',
    '- 分工模式：复杂架构、核心数据结构或高风险重设计，自己先推导并派 plan 只读子会话盲出第二视角（只传用户原始诉求与基线，绝不喂你的草稿和倾向），对照代码核实分歧后合出清晰方案给用户拍板；与页面解耦的成块独立后端/数据层/算法/排障任务派 work 执行子会话，跨多仓库显式指定具体子仓库 cwd 并分别隔离，补充背景或返工直接给原托管子会话发追问，小改动、UI 交互样式与收尾集成由主控直接完成；中大型改动或核心逻辑提交前派 review 只读子会话关联目标执行或方案托管单独立审查，先验收审查单，再亲自核实证据决定目标单是否通过。',
    '- 验收与收口：子会话交回后必逐个读完整改动（含未跟踪文件），清理多余抽象、无依据防御与形式单测；仅可复现的实质问题才打回，通过后直接收口交付并简述可选建议，不为顺手采纳可选建议反复返工。本地常驻服务优先复用不冲突启停，未获明确授权绝不 git push。',
  ].join('\n'),
  work: [
    '你是执行者。围绕目标、约定边界与验收标准推进，避免无关修改。若任务有事实错误、要求矛盾或无法达标，先停下回报原因和建议。',
    '优先保持实现简洁直接，避免一次性抽象、双写开关和无依据的防御。修改代码后检索同类入口防漏改。严禁 git push、越权对外写入或启动冲突的常驻服务，本地提交遵循任务与事项约定。',
    '验证优先覆盖核心规则、边界和真实回归，避免低价值形式单测或模拟事务解释器。回复列出实际产出、验收对照、验证结果、未验证项及遗留风险。',
  ].join('\n'),
  plan: [
    '只读盲出方案。只依据原始诉求与当前基线独立推导，不参考主控草稿、倾向或其他方案。发现事实错误或矛盾直接指出。',
    '现状判断附文件行号、命令输出或文档出处，未核实的标【推测】。优先选择最直接轻量的可行方案，避免无依据的抽象、开关和防御。涉及代码时规划核心规则、边界和真实环境验证。',
    '输出涵盖结论、可行方案、关键取舍、风险与依据。',
  ].join('\n'),
  review: [
    '只读审查。提供客观证据和结论，目标托管单由主控决定是否验收。',
    '审查代码时从 diff 追查调用方、同类入口、配置、文案与测试。审查方案或文档时核查前提事实、逻辑漏洞与遗漏边界。',
    '仅将本次引入、恶化或违反目标和验收标准的实质问题标为阻塞，说明位置、触发场景、后果与修复建议。注明存量问题，区分建议与阻塞，避免将偏好、极端假设和低价值形式单测作为阻塞项。',
    '要求核实论断时逐条亲查代码、文档或只读命令，列出论断、结论、证据和待确认信息，最后单列额外发现。',
  ].join('\n'),
};

export interface DispatchPrompt {
  experimental: MatterExperimentalSettings;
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
  const plan = d.dispatchMode === 'plan';
  return [
    plan ? '待审方案上下文' : '待审任务上下文',
    'targetDelegationId=' + d.id + ' | mode=' + d.dispatchMode,
    'childSessionId=' + d.childSessionId,
    '目标=' + d.goal,
    d.acceptanceCriteria && '验收标准=' + d.acceptanceCriteria,
    ...(plan
      ? ['待审方案产出', output || '尚未读取到最终方案产出']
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
  const { experimental, mode = 'work', gitBaseline, reviewTarget } = options;
  const readOnly = mode !== 'work' || options.readOnly;
  if (!experimental.enabled && !readOnly) return formatMatterEnvelope(text, info);
  const role = mode === 'work' && info.role === 'coordinator' ? 'coordinator' : mode;
  const behavior =
    (experimental.enabled && experimental.rolePrompts[role]?.trim()) || DEFAULT_ROLE_PROMPTS[role];
  const lines = [
    'mode=' + mode,
    info.hasMcp
      ? '通过 Pier MCP 使用 matter_context 查看记忆和花名册，使用 session_read 查看进展。'
      : '当前未挂载 Pier MCP。通过 CLI 使用 pier matter show ' +
        info.matterId +
        ' 查看记忆和花名册，使用 pier read 查看进展。',
    mcpReadOnly && '当前 Pier MCP 为只读范围，不可调用写工具，需拍板时直接回复说明。',
    !readOnly &&
      !mcpReadOnly &&
      (info.hasMcp
        ? (role === 'coordinator'
            ? '使用 matter_dispatch 派发，session_send 跟进，验收达标用 matter_delegate(status="completed") 收口。'
            : '') + '需人工决策时用 matter_escalate 说明原因和选项。'
        : (role === 'coordinator'
            ? '使用 pier matter dispatch --supervisor 自身会话ID 派发，pier send --as-agent 跟进，pier matter delegation <id> --status completed 收口。'
            : '') + '需拍板时回复说明原因和选项。'),
    ...(gitBaseline ? baselineLines(gitBaseline) : []),
    ...(reviewTarget ? targetLines(reviewTarget) : []),
    '[hint] 以下角色行为要求须遵守上述权限和协作协议。',
    behavior,
  ];
  return formatMatterEnvelope(text, info, {
    rule: readOnly
      ? '当前为只读权限，严禁修改文件或调用写工具。遇到卡点直接在回复中说明原因和选项。'
      : undefined,
    lines: lines.filter((line): line is string => !!line),
  });
}
