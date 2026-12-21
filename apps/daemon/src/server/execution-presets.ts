import { randomUUID } from 'node:crypto';
import {
  executionPresetKey,
  PierError,
  recordExecutionPresetUse,
  sortExecutionPresets,
  type ExecutionPresetsResponse,
} from '@ai-pier/core';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { ServerContext } from '../server.ts';
import {
  executionPresetsSchema,
  patchExecutionPresetSchema,
  recordExecutionPresetSchema,
} from './execution-presets-schema.ts';

const key = 'workspace:execution-presets';
const recentLimit = 128;
const storageSchema = z.strictObject({
  presets: executionPresetsSchema,
  recentRequests: z.array(z.uuid()).max(recentLimit),
});
const decode = (value?: string): z.infer<typeof storageSchema> =>
  value === undefined
    ? { presets: [], recentRequests: [] }
    : storageSchema.parse(JSON.parse(value));

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new PierError('invalid_request', '常用执行配置的格式无效。', 400);
  return result.data;
}

export function registerExecutionPresetRoutes(
  api: FastifyInstance,
  { journal, requireAdmin }: ServerContext,
) {
  const route = '/workspace/execution-presets';
  const response = (value?: string): ExecutionPresetsResponse => ({
    presets: sortExecutionPresets(decode(value).presets),
  });
  const mutate = async (update: (state: z.infer<typeof storageSchema>) => void) =>
    response(
      await journal.updateSetting(key, (value) => {
        const state = decode(value);
        update(state);
        return JSON.stringify(state);
      }),
    );

  api.get(route, async (req) => {
    requireAdmin(req);
    return response(await journal.readSetting(key));
  });
  api.post(route + '/record', { bodyLimit: 4096 }, async (req) => {
    requireAdmin(req);
    const input = parse(recordExecutionPresetSchema, req.body);
    return mutate((state) => {
      if (input.requestId && state.recentRequests.includes(input.requestId)) return;
      state.presets = recordExecutionPresetUse(state.presets, input, randomUUID());
      if (
        input.pin &&
        !state.presets.some((preset) => executionPresetKey(preset) === executionPresetKey(input))
      ) {
        throw new PierError(
          'execution_preset_limit',
          '常用组合已全部置顶，请先取消任一组合的置顶。',
          409,
        );
      }
      if (input.requestId)
        state.recentRequests = [...state.recentRequests, input.requestId].slice(-recentLimit);
    });
  });
  api.patch<{ Params: { id: string } }>(route + '/:id', { bodyLimit: 1024 }, async (req) => {
    requireAdmin(req);
    const id = parse(z.uuid(), req.params.id);
    const patch = parse(patchExecutionPresetSchema, req.body);
    return mutate(({ presets }) => {
      const preset = presets.find((item) => item.id === id);
      if (!preset) throw new PierError('execution_preset_not_found', '找不到该执行组合。', 404);
      if (patch.pinned !== undefined) preset.pinned = patch.pinned;
      if (patch.label === null) delete preset.label;
      else if (patch.label !== undefined) preset.label = patch.label;
    });
  });
  api.delete<{ Params: { id: string } }>(route + '/:id', async (req) => {
    requireAdmin(req);
    const id = parse(z.uuid(), req.params.id);
    return mutate((state) => {
      state.presets = state.presets.filter((preset) => preset.id !== id);
    });
  });
}
