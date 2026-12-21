import { z } from 'zod';
import { nativeProviderId, providerIdPattern } from './providers.ts';
import { agentIdPattern } from './agent-id.ts';

export interface ExecutionPresetSelection {
  agent: string;
  agentLabel?: string;
  providerId?: string;
  providerLabel?: string;
  model?: string;
  modelLabel?: string;
  effort?: string;
  permissionMode?: string;
}

export interface ExecutionPreset extends ExecutionPresetSelection {
  id: string;
  useCount: number;
  lastUsedAt: string;
  pinned?: boolean;
  label?: string;
}

export interface RecordExecutionPreset extends ExecutionPresetSelection {
  requestId?: string;
  pin?: true;
}

export interface PatchExecutionPreset {
  pinned?: boolean;
  label?: string | null;
}

export interface ExecutionPresetsResponse {
  presets: ExecutionPreset[];
}

const field = (length: number) => z.string().trim().min(1).max(length);
const selectionFields = {
  agent: z.string().regex(agentIdPattern),
  agentLabel: field(160).optional(),
  providerId: z.string().regex(providerIdPattern).optional(),
  providerLabel: field(160).optional(),
  model: field(512).optional(),
  modelLabel: field(160).optional(),
  effort: field(128).optional(),
  permissionMode: field(128).optional(),
};

export const executionPresetSchema: z.ZodType<ExecutionPreset> = z.strictObject({
  ...selectionFields,
  id: z.uuid(),
  useCount: z.number().int().nonnegative(),
  lastUsedAt: z.iso.datetime(),
  pinned: z.boolean().optional(),
  label: field(160).optional(),
});
export const executionPresetLimit = 24;
export const executionPresetsSchema: z.ZodType<ExecutionPreset[]> = z
  .array(executionPresetSchema)
  .max(executionPresetLimit);
export const recordExecutionPresetSchema: z.ZodType<RecordExecutionPreset> = z.strictObject({
  ...selectionFields,
  requestId: z.uuid().optional(),
  pin: z.literal(true).optional(),
});
export const patchExecutionPresetSchema: z.ZodType<PatchExecutionPreset> = z
  .strictObject({ pinned: z.boolean().optional(), label: field(160).nullable().optional() })
  .refine((patch) => patch.pinned !== undefined || patch.label !== undefined);

export function executionPresetKey(selection: ExecutionPresetSelection): string {
  return JSON.stringify([
    selection.agent,
    selection.providerId || nativeProviderId,
    selection.model || '',
    selection.effort || '',
    selection.permissionMode || '',
  ]);
}

const time = (preset: ExecutionPreset) => Date.parse(preset.lastUsedAt);
const halfLifeMs = 14 * 24 * 60 * 60_000;

export function sortExecutionPresets(presets: readonly ExecutionPreset[], now = Date.now()) {
  const score = (preset: ExecutionPreset) =>
    2 ** (-Math.max(0, now - time(preset)) / halfLifeMs) * Math.log1p(preset.useCount);
  return [...presets].sort(
    (a, b) =>
      Number(!!b.pinned) - Number(!!a.pinned) ||
      score(b) - score(a) ||
      time(b) - time(a) ||
      a.id.localeCompare(b.id),
  );
}

export function recordExecutionPresetUse(
  presets: readonly ExecutionPreset[],
  { pin, requestId: _requestId, ...selection }: RecordExecutionPreset,
  id: string,
  now = Date.now(),
): ExecutionPreset[] {
  const key = executionPresetKey(selection);
  const previous = presets.find((preset) => executionPresetKey(preset) === key);
  const remaining = presets.filter((preset) => preset !== previous);
  const next: ExecutionPreset = {
    ...previous,
    ...selection,
    agentLabel: selection.agentLabel ?? previous?.agentLabel,
    providerLabel: selection.providerLabel ?? previous?.providerLabel,
    modelLabel: selection.modelLabel ?? previous?.modelLabel,
    id: previous?.id ?? id,
    useCount: (previous?.useCount ?? 0) + (pin ? 0 : 1),
    lastUsedAt: pin && previous ? previous.lastUsedAt : new Date(now).toISOString(),
    ...(pin && { pinned: true }),
  };
  if (!previous && remaining.length >= executionPresetLimit) {
    const oldest = remaining
      .filter((preset) => !preset.pinned)
      .sort((a, b) => time(a) - time(b) || a.id.localeCompare(b.id))[0];
    if (!oldest) return sortExecutionPresets(remaining, now);
    remaining.splice(remaining.indexOf(oldest), 1);
  }
  return sortExecutionPresets([...remaining, next], now);
}
