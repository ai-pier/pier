import { z } from 'zod';
import { PierError, agentIdPattern, providerIdPattern } from '@ai-pier/core';
import type { PluginAgentToolDefinition } from '@ai-pier/core/plugin';
import { coldStartLocales } from './cold-start.ts';
import { MAX_HABIT_HISTORY_SESSIONS } from './habit-learning.ts';
import { nativeGroupLimits } from './native-groups.ts';

const listNativeGroupsInput = z.strictObject({
  includeDirectories: z
    .boolean()
    .default(false)
    .describe('是否额外按未归属会话的项目目录聚合候选分组（默认 false）。'),
  agent: z.string().regex(agentIdPattern).optional().describe('可选运行时筛选（例如 codex）。'),
});

const importNativeGroupsInput = z.strictObject({
  groupKeys: z
    .array(z.string().min(1).max(nativeGroupLimits.maxGroupKeyChars))
    .max(nativeGroupLimits.maxImportGroupsPerRequest)
    .optional()
    .describe('要导入的候选分组 groupKey 列表（来自 matter_native_groups_list）。'),
  allNative: z
    .boolean()
    .optional()
    .describe('设为 true 时导入全部探测到的原生分组（source="native"）。'),
  includeDirectories: z.boolean().optional().describe('是否允许匹配目录聚合候选分组。'),
  agent: z.string().regex(agentIdPattern).optional().describe('可选运行时筛选。'),
  reassign: z
    .boolean()
    .default(false)
    .describe('是否允许改绑已归属其它事项的会话（默认 false，不抢占已有归属）。'),
  dryRun: z
    .boolean()
    .default(false)
    .describe('设为 true 仅预览将新建/复用的事项与纳管会话数，不落库、不拉起会话。'),
  learnHabits: z
    .boolean()
    .default(false)
    .describe('设为 true 时为每个导入事项启动独立的历史习惯学习主控（默认 false）。'),
  coordinatorAgent: z
    .string()
    .regex(agentIdPattern)
    .optional()
    .describe('配合 learnHabits=true 可选指定学习主控运行时。'),
  coordinatorModel: z.string().min(1).max(128).optional(),
  coordinatorEffort: z.string().min(1).max(32).optional(),
  coordinatorProvider: z.string().regex(providerIdPattern).optional(),
  maxHistorySessions: z
    .number()
    .int()
    .min(1)
    .max(MAX_HABIT_HISTORY_SESSIONS)
    .optional()
    .describe(`习惯学习采样历史会话上限（默认 12，上限 ${MAX_HABIT_HISTORY_SESSIONS}）。`),
  locale: z.enum(coldStartLocales).optional(),
});

const learnHabitsInput = z.strictObject({
  matterId: z.string().min(1).max(128).describe('目标事项 ID。'),
  agent: z.string().regex(agentIdPattern).optional().describe('可选主控运行时。'),
  model: z.string().min(1).max(128).optional(),
  effort: z.string().min(1).max(32).optional(),
  provider: z.string().regex(providerIdPattern).optional(),
  permissionMode: z.string().min(1).max(64).optional(),
  cwd: z.string().min(1).max(4096).optional(),
  deviceId: z.string().min(1).max(128).optional(),
  maxHistorySessions: z
    .number()
    .int()
    .min(1)
    .max(MAX_HABIT_HISTORY_SESSIONS)
    .optional()
    .describe(`采样最近历史会话数（默认 12，上限 ${MAX_HABIT_HISTORY_SESSIONS}）。`),
  locale: z.enum(coldStartLocales).optional(),
  requestId: z.uuid().optional(),
});

export const matterNativeGroupTools: readonly PluginAgentToolDefinition[] = [
  {
    name: 'matter_native_groups_list',
    title: '探测本地运行时原生分组（用于导入预建事项）',
    description:
      '只读探测 Codex 等运行时原生分组（及可选的未归属项目目录聚合），返回候选分组的会话数、未归属数与是否已导入状态。',
    access: 'read',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: z.toJSONSchema(listNativeGroupsInput, { target: 'draft-7', io: 'input' }),
    handler(args, ctx) {
      const parsed = listNativeGroupsInput.safeParse(args);
      if (!parsed.success) throw new PierError('invalid_request', 'Invalid tool arguments', 400);
      const params = new URLSearchParams();
      if (parsed.data.includeDirectories) params.set('includeDirectories', '1');
      if (parsed.data.agent) params.set('agent', parsed.data.agent);
      return ctx.request({
        method: 'GET',
        url: '/api/plugins/matters/native-groups' + (params.size ? '?' + params : ''),
      });
    },
  },
  {
    name: 'matter_import_groups',
    title: '幂等导入本地分组为预建事项',
    description:
      '按 groupKeys 或 allNative 幂等创建/复用事项并纳管未归属会话（默认不抢占其它事项会话，支持 dryRun 预览与可选 learnHabits 历史习惯学习主控）。',
    access: 'read-write',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.toJSONSchema(importNativeGroupsInput, { target: 'draft-7', io: 'input' }),
    handler(args, ctx) {
      const parsed = importNativeGroupsInput.safeParse(args);
      if (!parsed.success) throw new PierError('invalid_request', 'Invalid tool arguments', 400);
      if (
        !parsed.data.allNative &&
        (!parsed.data.groupKeys || parsed.data.groupKeys.length === 0)
      ) {
        throw new PierError('invalid_request', '请提供 groupKeys 或设置 allNative: true。', 400);
      }
      return ctx.request({
        method: 'POST',
        url: '/api/plugins/matters/native-groups/import',
        payload: parsed.data,
      });
    },
  },
  {
    name: 'matter_learn_habits',
    title: '为事项启动只读历史习惯学习主控',
    description:
      '为已有事项创建一个严格只读权限（pierMcp="read"）的独立主控会话，梳理最近有界 N 条历史成员会话并输出结构化习惯建议供用户审阅确认（含防重入检查）。',
    access: 'read-write',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: z.toJSONSchema(learnHabitsInput, { target: 'draft-7', io: 'input' }),
    handler(args, ctx) {
      const parsed = learnHabitsInput.safeParse(args);
      if (!parsed.success) throw new PierError('invalid_request', 'Invalid tool arguments', 400);
      const { matterId, ...payload } = parsed.data;
      return ctx.request({
        method: 'POST',
        url: '/api/plugins/matters/' + encodeURIComponent(matterId) + '/learn-habits',
        payload,
      });
    },
  },
];
