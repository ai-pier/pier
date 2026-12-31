import { z } from 'zod';
import { PierError, agentIdPattern, pierMcpAccessModes, providerIdPattern } from '@ai-pier/core';
import type { PluginAgentToolDefinition, PluginAgentToolContext } from '@ai-pier/core/plugin';
import { coldStartLocales } from './cold-start.ts';
import { contextPacksSchema } from './context-pack.ts';
import { deliveryReceiptSchema } from './delivery-receipt.ts';
import { doneWhenInputArraySchema, doneWhenUpdatesArraySchema } from './done-when.ts';
import { stallWatchdogLimits } from './stall-watchdog.ts';
import { matterContextPackTools } from './tools-context-packs.ts';
import { matterDispatchTool } from './tools-dispatch.ts';
import { matterHandoverTool, matterProgressTools } from './tools-handover.ts';
import { matterNativeGroupTools } from './tools-native-groups.ts';
import { matterDirectoryTools } from './tools-directory.ts';
import { matterManagementTools } from './tools-management.ts';
import { matterGlobalMemoryTools } from './tools-global-memory.ts';
import { listQuery, namedPreview, applyInput, customEdit } from './dispatch-presets.ts';
import { matterTemplatesTool } from './tools-templates.ts';
import { maxBootstrapInitialMemories } from './starter-templates.ts';
import {
  intakeRouteSchema,
  delegationStatuses,
  matterContextModes,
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

const policyInputSchema = z
  .strictObject({
    defaultMaxAutoRounds: z.number().int().min(0).max(matterLimits.maxAutoRounds).optional(),
    autoWakeSupervisors: z.boolean().optional(),
    defaultPermissionMode: z.enum(matterDefaultPermissionModes).nullable().optional(),
    callbackBatchWindowMs: z
      .number()
      .int()
      .min(0)
      .max(matterLimits.maxCallbackBatchWindowMs)
      .nullable()
      .optional()
      .describe('并行回调短窗合批毫秒数（0-60000，默认 0 不等待）。'),
    defaultStallTimeoutMs: z
      .number()
      .int()
      .min(0)
      .max(stallWatchdogLimits.maxTimeoutMs)
      .nullable()
      .optional()
      .describe('事项默认子任务无进展卡死巡检超时（毫秒，0 或 null 表示关闭）。'),
    stallEscalationAlerts: z
      .number()
      .int()
      .min(0)
      .max(stallWatchdogLimits.maxEscalationAlerts)
      .nullable()
      .optional()
      .describe('无进展巡检连续告警多少次后自动升入人工待介入（默认 2，0 表示仅提醒不自动升级）。'),
  })
  .optional();

const inputs = {
  matter_intake_candidates: z.strictObject({
    guide: z.boolean().optional().describe('传 true 只读取派发、验收和异常处理流程。'),
    intakeId: z.uuid().optional(),
    projectPaths: intakeRouteSchema.shape.projectPaths,
  }),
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
    policy: policyInputSchema,
    contextPacks: contextPacksSchema
      .optional()
      .describe('可选事项级公共派发约束包（按 role 或 default 索引）。'),
  }),
  matter_bootstrap: z.strictObject({
    title: z.string().min(1).max(matterLimits.titleChars).describe('新事项标题。'),
    templateId: z
      .string()
      .min(1)
      .max(64)
      .optional()
      .describe(
        '可选起手模板 ID（先调 matter_templates 获取可用列表）；传入后自动预填记忆骨架、策略与首条 Prompt，显式字段始终覆盖模板默认。',
      ),
    parentId: z
      .string()
      .min(1)
      .max(128)
      .nullable()
      .optional()
      .describe('可选上级事项 ID（支持多级嵌套）；省略或 null 为根级事项。'),
    summary: z.string().max(matterLimits.summaryChars).optional().describe('事项背景与目标说明。'),
    policy: policyInputSchema,
    contextPacks: contextPacksSchema
      .optional()
      .describe('可选事项级公共派发约束包（按 role 或 default 索引）。'),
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
      .describe('模式 B 可选目标运行时，省略时优先使用已启用的主控预设，再自动选择运行时。'),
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
    initialMemories: z
      .array(
        z.strictObject({
          key: z.string().regex(matterMemoryKeyPattern).describe('共享记忆主题键。'),
          title: z.string().min(1).max(matterLimits.memoryTitleChars).describe('共享记忆标题。'),
          content: z
            .string()
            .min(1)
            .max(matterLimits.memoryContentChars)
            .describe('共享记忆 Markdown 正文。'),
          updatedBy: z.string().max(200).optional(),
        }),
      )
      .max(maxBootstrapInitialMemories)
      .optional()
      .describe(
        `可选批量初始共享记忆（最多 ${maxBootstrapInitialMemories} 条）；显式传入时以传入集合为准（覆盖模板默认骨架）。`,
      ),
  }),
  matter_session_note: z.strictObject({
    sessionId,
    summary: z.string().max(matterLimits.sessionSummaryChars).nullable().optional(),
    tags: z
      .array(z.string().min(1).max(matterLimits.sessionTagChars))
      .max(matterLimits.maxSessionTags)
      .optional(),
    workState: z.enum(matterSessionWorkStates).optional(),
    receipt: deliveryReceiptSchema
      .nullable()
      .optional()
      .describe(
        '可选结构化交付回执（outcome/commitSha/branch/testStatus/findings/artifacts/nextAction）；传 null 清除。',
      ),
    delegationId: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .describe('可选目标托管单 ID：写入 receipt 时精准绑定该未终态托管单。'),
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
  matter_assign: z.strictObject({
    matterId: z.string().min(1).max(128).describe('目标事项（或子事项）ID。'),
    sessionId,
    role: z
      .enum(matterSessionRoles)
      .optional()
      .describe(
        '可选角色：member（普通成员，未归组会话默认）或 coordinator（主控会话，默认开启 collaborate）。不传时同事项保留原角色；跨事项移动已有主控时必须显式传入 role（保留主控传 coordinator，降级传 member）。',
      ),
    contextMode: z
      .enum(matterContextModes)
      .optional()
      .describe(
        '可选协作模式：organize（仅归类、零注入，member 默认）或 collaborate（参与协作、按需拉取共享记忆，coordinator 默认）。',
      ),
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
    doneWhen: doneWhenInputArraySchema
      .nullable()
      .optional()
      .describe(
        '可选结构化验收清单（字符串数组或带 id/status/evidence 的条目数组；传 null 清空）。',
      ),
    doneWhenUpdates: doneWhenUpdatesArraySchema
      .optional()
      .describe(
        '按条目 ID 局部核销 doneWhen 清单（status: pending/passed/failed/skipped 及可选 evidence）。',
      ),
    stallTimeoutMs: z
      .number()
      .int()
      .min(0)
      .max(stallWatchdogLimits.maxTimeoutMs)
      .nullable()
      .optional()
      .describe(
        '可选覆盖单条托管单无进展巡检超时（毫秒；0 显式关闭，更新时传 null 恢复继承事项默认）。',
      ),
    status: z
      .enum(delegationStatuses)
      .optional()
      .describe('更新状态：验收通过传 completed，取消传 cancelled，恢复回调传 active。'),
    lastSummary: z.string().max(2000).optional().describe('更新结论或当前进展摘要。'),
    receipt: deliveryReceiptSchema
      .nullable()
      .optional()
      .describe('可选结构化交付回执，传 null 清除。'),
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
    description:
      '领航模式已开启时，按当前主控或指引中的入口 ID 查项目、在途工作和待确认项。使用返回的 intakeId 办理本次需求。',
    annotations: readOnly,
  },
  matter_route: {
    title: '提交自动归组决定',
    description:
      '按需求新建事项或作为并行主控加入。多个独立目标分别传 itemKey。仅暂停待确认目标。临时操作用 skip_task。',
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
      '在根层或指定 parentId 下新建多级事项分组，支持配置自动推进轮次上限和自动唤醒策略。若新建后需立即由已有会话或新会话担任主控，优先使用 matter_bootstrap。',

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
      '一次调用完成新建事项、可选按 templateId 套用起手模板、批量写入初始共享记忆（initialMemories 或 initialMemory），并原地升格已有会话为主控（coordinatorSessionId）或立即启动全新主控会话（prompt / launchCoordinator）。当用户按场景一键建事项或说「围绕 XX 拉个事项并由你当主控推进」时优先使用。',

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
      '深读或验收后回写短摘要、标签和工作状态。非空摘要默认使用当前会话更新时间，空摘要清除水位，空数组清除标签。workState="done" 仅用于已完结的成员子会话，不可用于主控会话。仅写事项库。',

    annotations: {
      readOnlyHint: false,
      idempotentHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
  matter_assign: {
    title: '归入已有会话或切换事项角色',
    description:
      '将已有会话归入目标事项，或在已有事项内设为主控（role="coordinator"）/切换角色与协作模式。未归组会话不传 role 默认 member / organize（零注入）；跨事项移动已有主控须显式传 role 防静默降级；新建事项并切过去当主控优先用 matter_bootstrap。续聊另用 session_send。',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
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
    case 'matter_intake_candidates': {
      if (call.args.guide) return { method: 'GET', url: '/api/matters/intake/guidance' };
      const query = new URLSearchParams();
      if (call.args.intakeId) query.set('intakeId', call.args.intakeId);
      for (const path of call.args.projectPaths ?? []) query.append('projectPaths', path);
      return { method: 'GET', url: '/api/matters/intake/candidates?' + query };
    }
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
    case 'matter_assign':
      request = {
        method: 'POST',
        url: '/api/matters/' + encodeURIComponent(call.args.matterId) + '/sessions',
        payload: {
          sessionId: call.args.sessionId,
          ...(call.args.role !== undefined && { role: call.args.role }),
          ...(call.args.contextMode !== undefined && { contextMode: call.args.contextMode }),
        },
      };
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
          doneWhenUpdates: _omitDoneWhenUpdates,
          doneWhen,
          stallTimeoutMs,
          ...createBody
        } = call.args;
        request = {
          method: 'POST',
          url: '/api/matters/delegations',
          payload: {
            ...createBody,
            ...(doneWhen !== null && doneWhen !== undefined && { doneWhen }),
            ...(stallTimeoutMs !== null && stallTimeoutMs !== undefined && { stallTimeoutMs }),
          },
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
const eagerMatterToolNames: ReadonlySet<Name> = new Set([
  'matters_list',
  'matter_context',
  'matter_session_note',
  'matter_assign',
  'matter_delegate',
  'matter_escalate',
]);
export const matterTools: PluginAgentToolDefinition[] = [
  ...(Object.keys(inputs) as Name[]).map<PluginAgentToolDefinition>((name) => {
    const schema = inputs[name];
    const info = metadata[name];
    return {
      name,
      ...info,
      access: info.annotations.readOnlyHint ? 'read' : 'read-write',
      ...(eagerMatterToolNames.has(name) && { exposure: 'eager' as const }),
      inputSchema: z.toJSONSchema(schema, { target: 'draft-7', io: 'input' }),
      handler(args, ctx) {
        const result = schema.safeParse(args);
        if (!result.success) throw new PierError('invalid_request', 'Invalid tool arguments', 400);
        return ctx.request(route({ tool: name, args: result.data } as Call));
      },
    };
  }),
  ...matterManagementTools,
  matterDispatchTool,
  matterHandoverTool,
  ...matterProgressTools,
  matterTemplatesTool,
  ...(
    [
      ['list', listQuery, '列出工作区协作搭配、设备可用性、预览令牌及自定义搭配版本。'],
      [
        'preview',
        namedPreview,
        '预览搭配 id（undo 撤销），可用 providers 按运行时指定官方搭配的通道。',
      ],
      [
        'apply',
        applyInput,
        '管理员确认预览后原样传回 id 或 profiles、providers、设备及 token。会开启岗位分工，已保存的领航模式也会生效。',
      ],
      [
        'custom',
        customEdit,
        '用 list 的 version 和 name 新建（save），或按 id 编辑（update）、重命名（rename）、删除（delete）。新建和编辑可传 description（最多 200 字）和完整 profiles（缺省岗位自动选择）。省略 profiles 时新建保存当前设置，编辑保留原配置。',
      ],
    ] as const
  ).map<PluginAgentToolDefinition>(([action, schema, description]) => {
    const read = action === 'list' || action === 'preview';
    return {
      name: 'matter_preset_' + action,
      title: description,
      description,
      access: read ? 'read' : 'read-write',
      annotations: {
        readOnlyHint: read,
        destructiveHint: !read,
        idempotentHint: read,
        openWorldHint: false,
      },
      inputSchema: z.toJSONSchema(schema, { target: 'draft-7', io: 'input' }),
      handler(args, ctx) {
        const parsed = schema.safeParse(args);
        if (!parsed.success) throw new PierError('invalid_request', '搭配参数无效。', 400);
        const base = '/api/matters/dispatch-presets';
        if (action === 'list') {
          const { deviceId } = listQuery.parse(parsed.data);
          return ctx.request({
            method: 'GET',
            url: base + (deviceId ? '?deviceId=' + encodeURIComponent(deviceId) : ''),
          });
        }
        if (action === 'preview') {
          const { deviceId, id, providers, preserveExisting } = namedPreview.parse(parsed.data);
          const query = new URLSearchParams({ id });
          if (deviceId) query.set('deviceId', deviceId);
          if (providers) query.set('providers', JSON.stringify(providers));
          if (preserveExisting) query.set('preserveExisting', 'true');
          return ctx.request({ method: 'GET', url: base + '/preview?' + query });
        }
        return ctx.request({ method: 'POST', url: base + '/' + action, payload: parsed.data });
      },
    };
  }),
  ...matterContextPackTools,
  ...matterNativeGroupTools,
  ...matterDirectoryTools,
  ...matterGlobalMemoryTools,
];
