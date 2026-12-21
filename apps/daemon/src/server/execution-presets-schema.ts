import {
  agentIdPattern,
  executionPresetFieldLimits,
  executionPresetLimit,
  providerIdPattern,
  type ExecutionPreset,
  type PatchExecutionPreset,
  type RecordExecutionPreset,
} from '@ai-pier/core';
import { z } from 'zod';

const field = (max: number) => z.string().trim().min(1).max(max);
const { selection, label } = executionPresetFieldLimits;
const selectionFields = {
  agent: z.string().regex(agentIdPattern),
  agentLabel: field(selection.agentLabel).optional(),
  providerId: z.string().regex(providerIdPattern).optional(),
  providerLabel: field(selection.providerLabel).optional(),
  model: field(selection.model).optional(),
  modelLabel: field(selection.modelLabel).optional(),
  effort: field(selection.effort).optional(),
  permissionMode: field(selection.permissionMode).optional(),
};

export const executionPresetSchema: z.ZodType<ExecutionPreset> = z.strictObject({
  ...selectionFields,
  id: z.uuid(),
  useCount: z.number().int().nonnegative(),
  lastUsedAt: z.iso.datetime(),
  pinned: z.boolean().optional(),
  label: field(label).optional(),
});
export const executionPresetsSchema = z.array(executionPresetSchema).max(executionPresetLimit);
export const recordExecutionPresetSchema: z.ZodType<RecordExecutionPreset> = z.strictObject({
  ...selectionFields,
  requestId: z.uuid().optional(),
  pin: z.literal(true).optional(),
});
export const patchExecutionPresetSchema: z.ZodType<PatchExecutionPreset> = z
  .strictObject({ pinned: z.boolean().optional(), label: field(label).nullable().optional() })
  .refine((patch) => patch.pinned !== undefined || patch.label !== undefined);
