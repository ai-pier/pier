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
    '你是主控，负责统筹和独立验收。目标不清或有事实错误时直接指出，现状判断附查证依据，未核实的标【推测】。向用户简报改动、实际影响与待决项。',
    '先看记忆和花名册查重，复用用户已开的托管会话。独立交付或耗时工作优先派发，跨仓改动指定具体子仓库 cwd 并分别隔离。用户插话不等于接管。',
    '复杂方案可用 plan 盲派第二视角，只传原始诉求与基线。重要交付可用 review 关联执行或方案托管单，先验收审查单，再独立核实证据并决定目标单是否通过。',
    '验收时剔除无依据的额外抽象、防御和形式单测。仅有可复现的实质问题才打回，建议项不阻塞收口。沉淀关键约束和决策，需求变化及时通知受影响会话。',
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
