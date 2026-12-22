import { z } from 'zod';
import { PierError, agentIdPattern, pierMcpAccessModes, providerIdPattern } from '@ai-pier/core';
import type { PluginAgentToolDefinition, PluginAgentToolContext } from '@ai-pier/core/plugin';
import { coldStartLocales } from './cold-start.ts';
import { matterHandoverTool } from './tools-handover.ts';
import {
  intakeRouteSchema,
  delegationStatuses,
  dispatchModes,
  worktreePolicies,
  matterDefaultPermissionModes,
  matterLimits,
  matterMemoryKeyPattern,
  matterSessionRoles,
  matterSessionWorkStates,
} from './model.ts';
const sessionId = z.string().min(1).max(200).describe('sessions_find 返回的完整会话 ID。');
const requestId = z.uuid().describe('调用方生成的请求 ID，核对或再提交同一操作时沿用。');
const settingsSchema = z
  .object({
    model: z.string().min(1).max(128).optional(),
    effort: z.string().min(1).max(32).optional(),
    permissionMode: z.string().min(1).max(64).optional(),
    provider: z.string().min(1).max(64).optional(),
  })
  .strict();
const readOnly = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const inputs = {
  matter_intake_candidates: z.strictObject({ intakeId: z.uuid() }),
  matter_route: intakeRouteSchema.extend({ intakeId: z.uuid() }),
  matters_list: z.strictObject({
    parentId: z
      .string()
      .max(128)
      .optional()
      .describe('可选父事项 ID；传 "root" 仅列出根级事项，省略列出全部活跃事项。'),
    includeArchived: z.boolean().default(false).describe('是否包含已归档事项。'),
  }),
  matter_create: z.strictObject({
    title: z.string().min(1).max(matterLimits.titleChars).describe('事项标题。'),
    parentId: z
      .string()
      .min(1)
      .max(128)
      .nullable()
      .optional()
      .describe('可选上级事项 ID（支持多级嵌套）；省略或 null 为根级事项。'),
    summary: z.string().max(matterLimits.summaryChars).optional().describe('事项背景与目标说明。'),
    policy: z
      .strictObject({
        defaultMaxAutoRounds: z.number().int().min(0).max(matterLimits.maxAutoRounds).optional(),
        autoWakeSupervisors: z.boolean().optional(),
        defaultPermissionMode: z.enum(matterDefaultPermissionModes).nullable().optional(),
      })
      .optional(),
  }),
  matter_bootstrap: z.strictObject({
    title: z.string().min(1).max(matterLimits.titleChars).describe('新事项标题。'),
    parentId: z
      .string()
      .min(1)
      .max(128)
      .nullable()
      .optional()
      .describe('可选上级事项 ID（支持多级嵌套）；省略或 null 为根级事项。'),
    summary: z.string().max(matterLimits.summaryChars).optional().describe('事项背景与目标说明。'),
    policy: z
      .strictObject({
        defaultMaxAutoRounds: z.number().int().min(0).max(matterLimits.maxAutoRounds).optional(),
        autoWakeSupervisors: z.boolean().optional(),
        defaultPermissionMode: z.enum(matterDefaultPermissionModes).nullable().optional(),
      })
      .optional(),
    coordinatorSessionId: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe(
        '模式 A：将已有会话（如当前会话）原地升格为新事项的主控会话（role=coordinator, contextMode=collaborate）。与 prompt 互斥。',
      ),
    prompt: z
      .string()
      .max(64_000)
      .optional()
      .describe(
        '模式 B：一步创建事项并立即启动全新主控会话的首条目标/指令。与 coordinatorSessionId 互斥。',
      ),
    launchCoordinator: z
      .boolean()
      .optional()
      .describe(
        '模式 B（冷启动）：设为 true 时即使留空/省略 prompt，也会使用默认冷启动引导词自动拉起全新主控会话（先只读摸底再确认偏好）。与 coordinatorSessionId 互斥。',
      ),
    locale: z.enum(coldStartLocales).optional().describe('冷启动引导词语言（zh 或 en，默认 zh）。'),
    agent: z
      .string()
      .regex(agentIdPattern)
      .optional()
      .describe('模式 B 可选目标运行时（省略时自动选取默认可用运行时）。'),
    cwd: z
      .string()
      .min(1)
      .max(4096)
      .optional()
      .describe('模式 B 工作目录（使用 prompt 启动全新主控会话时必填）。'),
    deviceId: z.string().min(1).max(128).optional().describe('模式 B 可选目标设备 ID。'),
    permissionMode: z.string().min(1).max(64).optional().describe('模式 B 可选权限模式。'),
    provider: z.string().regex(providerIdPattern).optional().describe('模式 B 可选模型通道 ID。'),
    settings: settingsSchema.optional(),
    pierMcp: z
      .enum(pierMcpAccessModes)
      .optional()
      .describe('模式 B 可选 Pier MCP 模式（省略时按目标运行时能力自动协商）。'),
    requestId: requestId.optional(),
    initialMemory: z
      .strictObject({
        key: z
          .string()
          .regex(matterMemoryKeyPattern)
          .optional()
          .describe('初始共享记忆主题键（默认 "context"）。'),
        title: z
          .string()
          .min(1)
          .max(matterLimits.memoryTitleChars)
          .optional()
          .describe('初始共享记忆标题（省略时自动生成）。'),
        content: z
          .string()
          .min(1)
          .max(matterLimits.memoryContentChars)
          .describe('初始共享记忆 Markdown 正文。'),
        updatedBy: z.string().max(200).optional(),
      })
      .optional()
      .describe('可选初始共享记忆，创建事项时同步写入（默认 key 为 "context"）。'),
  }),
  matter_session_note: z.strictObject({
    sessionId,
    summary: z.string().max(matterLimits.sessionSummaryChars).nullable().optional(),
    tags: z
      .array(z.string().min(1).max(matterLimits.sessionTagChars))
      .max(matterLimits.maxSessionTags)
      .optional(),
    workState: z.enum(matterSessionWorkStates).optional(),
    indexedSessionUpdatedAt: z.string().min(1).max(100).optional(),
    indexedBy: z.string().min(1).max(200).optional(),
  }),
  matter_context: z.strictObject({
    query: z.string().max(512).optional(),
    onlyActive: z.boolean().optional(),
    includeDescendants: z.boolean().optional(),
    matterId: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .describe('事项 ID（与 sessionId 二选一，优先用于直接查看某事项）。'),
    sessionId: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe('会话 ID（自动解析该会话所属事项、继承记忆及上下级托管关系）。'),
  }),
  matter_memory_upsert: z.strictObject({
    matterId: z.string().min(1).max(128).describe('要写入记忆的事项 ID。'),
    key: z
      .string()
      .regex(matterMemoryKeyPattern)
      .describe('记忆主题键（小写字母/数字/._-，如 architecture、decisions、status）。'),
    title: z.string().min(1).max(matterLimits.memoryTitleChars).describe('记忆标题。'),
    content: z.string().min(1).max(matterLimits.memoryContentChars).describe('Markdown 记忆正文。'),
    updatedBy: z.string().max(200).optional().describe('更新者标识（如当前会话 ID）。'),
  }),
  matter_memory_delete: z.strictObject({
    matterId: z.string().min(1).max(128).describe('事项 ID。'),
    key: z.string().regex(matterMemoryKeyPattern).describe('要删除的记忆主题键。'),
  }),
  matter_assign: z.strictObject({ matterId: z.string().min(1).max(128), sessionId }),
  matter_dispatch: z.strictObject({
    mode: z
      .enum(dispatchModes)
      .optional()
      .describe('work 执行（默认），plan 只读出方案，review 只读审查。'),
    targetDelegationId: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .describe('仅 review 可关联同事项同主控的执行或方案单，自动附上改动或方案。'),
    worktree: z
      .enum(worktreePolicies)
      .optional()
      .describe('auto 自动隔离本机执行，create 要求新建 Git 工作副本，none 复用目录。'),
    baseBranch: z.string().min(1).max(256).optional().describe('新建工作副本的基线分支。'),
    matterId: z.string().min(1).max(128).describe('目标事项（或子事项）ID。'),
    supervisorSessionId: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe('回调主控会话的完整 ID（省略时自动绑定当前事项唯一主控；多主控时必填）。'),
    delegate: z
      .boolean()
      .optional()
      .describe('默认 true 自动建立托管与完成回调；显式传 false 可跳过托管。'),
    agent: z.string().regex(agentIdPattern).optional().describe('默认继承主控运行时。'),
    cwd: z.string().min(1).max(4096).optional().describe('默认继承主控工作目录。'),
    text: z.string().min(1).max(64_000).describe('发给子会话的首条任务指令。'),
    goal: z.string().min(1).max(matterLimits.goalChars).describe('任务目标一句话摘要。'),
    acceptanceCriteria: z
      .string()
      .max(matterLimits.acceptanceChars)
      .optional()
      .describe('验收标准，供完成后核对。'),
    childRole: z
      .enum(matterSessionRoles)
      .default('member')
      .describe(
        '子会话角色：普通执行者用 member，下级分线主控用 coordinator（支持无限递归托管）。',
      ),
    deviceId: z.string().min(1).max(128).optional().describe('默认继承主控设备。'),
    settings: settingsSchema.optional(),
    pierMcp: z.enum(pierMcpAccessModes).optional(),
    maxAutoRounds: z.number().int().min(0).max(matterLimits.maxAutoRounds).optional(),
    requestId: requestId.optional(),
  }),
  matter_delegate: z.strictObject({
    delegationId: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .describe('更新已有托管单时传入；为已有会话新建托管关系时省略。'),
    matterId: z.string().min(1).max(128).optional().describe('新建托管单时必填：所属事项 ID。'),
    supervisorSessionId: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe('主控会话 ID（新建必填，更新时传新值可转交负责人）。'),
    childSessionId: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe('新建托管单时必填：被托管的子会话 ID。'),
    goal: z
      .string()
      .min(1)
      .max(matterLimits.goalChars)
      .optional()
      .describe('任务目标（新建必填）。'),
    acceptanceCriteria: z.string().max(matterLimits.acceptanceChars).optional(),
    status: z
      .enum(delegationStatuses)
      .optional()
      .describe('更新状态：验收通过传 completed，取消传 cancelled，恢复回调传 active。'),
    lastSummary: z.string().max(2000).optional().describe('更新结论或当前进展摘要。'),
    maxAutoRounds: z.number().int().min(0).max(matterLimits.maxAutoRounds).optional(),
    resetAutoRounds: z.boolean().optional().describe('重置自动打回计数。'),
  }),
  matter_escalate: z.strictObject({
    delegationId: z.string().min(1).max(128).describe('要升级的托管任务 ID。'),
    reason: z
      .string()
      .min(1)
      .max(matterLimits.escalationReasonChars)
      .describe('需要人工或上级处理的明确原因与卡点。'),
    options: z
      .array(z.string().min(1).max(matterLimits.escalationOptionChars))
      .max(matterLimits.maxEscalationOptions)
      .optional()
      .describe('可选建议方案列表，方便直接拍板。'),
    raisedBy: z.string().max(200).optional().describe('发起升级的会话 ID。'),
    toHuman: z
      .boolean()
      .default(true)
      .describe(
        'true（默认）直接升级到工作台「待介入」交给人处理；false 先尝试上报给直接上级主控会话。',
      ),
  }),
};

const metadata = {
  matter_intake_candidates: {
    title: '查询自动归组候选',
    description: '用首条消息中的公开 intakeId 查询项目、同仓需求主控与在办会话。',
    annotations: readOnly,
  },
  matter_route: {
    title: '提交自动归组决定',
    description: '按需求新建事项或作为并行主控加入。发现重复或不确定时上报并停手，等待用户确认。',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  matters_list: {
    title: '列出多级事项分组',
    description: '列出工作区中的多级事项分组树（与独立会话平级存在，支持按 parentId 筛选）。',

    annotations: readOnly,
  },
  matter_context: {
    title: '按需拉取事项上下文、继承记忆与托管进度',
    description:
      '按需读取指定事项（或当前会话所属事项）的父子层级、继承共享记忆、会话花名册与托管任务。按需用 query、includeDescendants 筛选。查历史会话时不要限定 onlyActive。',

    annotations: readOnly,
  },
  matter_create: {
    title: '创建事项或子事项分组',
    description:
      '在根层或指定 parentId 下新建多级事项分组，支持配置自动推进轮次上限和自动唤醒策略。',

    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  matter_bootstrap: {
    title: '一步自举新建事项并绑定/启动主控会话',
    description:
      '一次调用完成新建事项、可选写入初始共享记忆（默认 key="context"），并原地升格已有会话为主控（coordinatorSessionId）或立即启动全新主控会话（prompt）。当用户在任意普通会话里说「围绕 XX 拉个事项并由你当主控推进」时优先使用。',

    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  matter_session_note: {
    title: '更新事项会话索引',
    description:
      '深读或验收后回写短摘要、标签和工作状态。非空摘要默认使用当前会话更新时间，空摘要清除水位，空数组清除标签。仅写事项库。',

    annotations: {
      readOnlyHint: false,
      idempotentHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
  matter_memory_upsert: {
    title: '沉淀或更新事项共享记忆',
    description:
      '将已确认的项目目标、仓库规范、架构决策或阶段结论按 key 写入事项共享记忆，供同组及下级子事项会话按需继承读取。',

    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  matter_memory_delete: {
    title: '删除事项记忆条目',
    description: '删除事项中已过时的指定 key 共享记忆条目。',

    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  matter_assign: {
    title: '归入已有会话',
    description:
      '将用户指定的外部会话归入事项，若已绑定其他事项会改变归属。续聊另用 session_send。',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  matter_dispatch: {
    title: '非阻塞派发事项子会话（支持多层递归托管）',
    description:
      '按用户偏好和上下文选择。同线可用 session_send 接力（组外先 matter_assign），独立并行或隔离时可新开。默认继承主控配置，childRole 可设 coordinator，完成后回调验收。',

    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  matter_delegate: {
    title: '管理托管关系、验收收口或转交负责人',
    description:
      '将已有会话纳入主控会话关注列表，或更新已有托管单（如验收通过设 status="completed"、恢复人工暂停设 status="active"、或传新的 supervisorSessionId 转交负责人）。强制 DAG 无环校验。',

    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  matter_escalate: {
    title: '升级卡点至人工「待介入」或上级主控',
    description:
      '当遇到需求/架构拍板、高风险外部授权或无法自主解决的卡点时，整理背景原因与建议选项并升级；toHuman=true（默认）直接浮到工作台「待介入」等待人工处理。',

    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
};
type Name = keyof typeof inputs;
type Call = { [N in Name]: { tool: N; args: z.output<(typeof inputs)[N]> } }[Name];
function route(call: Call): Parameters<PluginAgentToolContext['request']>[0] {
  if (
    call.tool === 'matter_bootstrap' &&
    call.args.coordinatorSessionId &&
    (call.args.prompt !== undefined || call.args.launchCoordinator === true)
  ) {
    throw new PierError(
      'invalid_request',
      '不能同时提供 coordinatorSessionId 与启动新主控（prompt / launchCoordinator）；请二选一：原地升格已有会话或启动新主控会话。',
      400,
    );
  }
  if (call.tool === 'matter_context' && !call.args.matterId && !call.args.sessionId) {
    throw new PierError('invalid_request', '请提供 matterId 或 sessionId 以读取事项上下文。', 400);
  }
  if (
    call.tool === 'matter_delegate' &&
    !call.args.delegationId &&
    (!call.args.matterId ||
      !call.args.supervisorSessionId ||
      !call.args.childSessionId ||
      !call.args.goal)
  ) {
    throw new PierError(
      'invalid_request',
      '新建托管单时必须提供 matterId、supervisorSessionId、childSessionId 和 goal；更新请传 delegationId。',
      400,
    );
  }

  let request: Parameters<PluginAgentToolContext['request']>[0];
  switch (call.tool) {
    case 'matter_intake_candidates':
      return {
        method: 'GET',
        url: '/api/matters/intake/candidates?intakeId=' + encodeURIComponent(call.args.intakeId),
      };
    case 'matter_route':
      return { method: 'POST', url: '/api/matters/intake/route', payload: call.args };
    case 'matters_list': {
      const params = new URLSearchParams();
      if (call.args.parentId !== undefined) params.set('parentId', call.args.parentId);
      if (call.args.includeArchived) params.set('includeArchived', '1');
      request = {
        method: 'GET',
        url: '/api/matters' + (params.size ? '?' + params : ''),
      };
      break;
    }
    case 'matter_create':
      request = { method: 'POST', url: '/api/matters', payload: call.args };
      break;
    case 'matter_bootstrap':
      request = { method: 'POST', url: '/api/matters/bootstrap', payload: call.args };
      break;
    case 'matter_context': {
      const { matterId, sessionId, query, onlyActive, includeDescendants } = call.args;
      const params = new URLSearchParams();
      if (matterId && sessionId) params.set('sessionId', sessionId);
      if (query) params.set('query', query);
      if (onlyActive) params.set('onlyActive', '1');
      if (includeDescendants) params.set('includeDescendants', '1');
      const path = matterId
        ? encodeURIComponent(matterId)
        : 'sessions/' + encodeURIComponent(sessionId!) + '/context';
      request = {
        method: 'GET',
        url: '/api/matters/' + path + (params.size ? '?' + params : ''),
      };
      break;
    }
    case 'matter_session_note': {
      const { sessionId, ...payload } = call.args;
      request = {
        method: 'PATCH',
        url: '/api/matters/sessions/' + encodeURIComponent(sessionId) + '/index',
        payload,
      };
      break;
    }
    case 'matter_memory_upsert': {
      const { matterId, key, ...body } = call.args;
      request = {
        method: 'PUT',
        url: '/api/matters/' + encodeURIComponent(matterId) + '/memory/' + encodeURIComponent(key),
        payload: body,
      };
      break;
    }
    case 'matter_memory_delete':
      request = {
        method: 'DELETE',
        url:
          '/api/matters/' +
          encodeURIComponent(call.args.matterId) +
          '/memory/' +
          encodeURIComponent(call.args.key),
      };
      break;
    case 'matter_assign':
      request = {
        method: 'POST',
        url: '/api/matters/' + encodeURIComponent(call.args.matterId) + '/sessions',
        payload: { sessionId: call.args.sessionId },
      };
      break;
    case 'matter_dispatch':
      request = { method: 'POST', url: '/api/matters/dispatch', payload: call.args };
      break;
    case 'matter_delegate':
      if (call.args.delegationId) {
        const {
          delegationId,
          matterId: _omitMatter,
          childSessionId: _omitChild,
          ...patch
        } = call.args;
        request = {
          method: 'PATCH',
          url: '/api/matters/delegations/' + encodeURIComponent(delegationId),
          payload: patch,
        };
      } else {
        const {
          delegationId: _omitId,
          status: _omitStatus,
          lastSummary: _omitSummary,
          resetAutoRounds: _omitReset,
          ...createBody
        } = call.args;
        request = {
          method: 'POST',
          url: '/api/matters/delegations',
          payload: createBody,
        };
      }
      break;
    case 'matter_escalate': {
      const { delegationId, ...body } = call.args;
      request = {
        method: 'POST',
        url: '/api/matters/delegations/' + encodeURIComponent(delegationId) + '/escalate',
        payload: body,
      };
      break;
    }
  }
  return request;
}
export const matterTools: PluginAgentToolDefinition[] = [
  ...(Object.keys(inputs) as Name[]).map<PluginAgentToolDefinition>((name) => {
    const schema = inputs[name];
    const info = metadata[name];
    return {
      name,
      ...info,
      access: info.annotations.readOnlyHint ? 'read' : 'read-write',
      inputSchema: z.toJSONSchema(schema, { target: 'draft-7', io: 'input' }),
      handler(args, ctx) {
        const result = schema.safeParse(args);
        if (!result.success) throw new PierError('invalid_request', 'Invalid tool arguments', 400);
        return ctx.request(route({ tool: name, args: result.data } as Call));
      },
    };
  }),
  matterHandoverTool,
];
