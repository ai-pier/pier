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

export const executionPresetLimit = 24;
export const executionPresetFieldLimits = {
  selection: {
    agentLabel: 160,
    providerLabel: 160,
    model: 512,
    modelLabel: 160,
    effort: 128,
    permissionMode: 128,
  },
  label: 160,
} as const;

const textLimits = executionPresetFieldLimits.selection;
const textFields = Object.keys(textLimits) as (keyof typeof textLimits)[];

/** Normalize the Web draft before projecting it into the optimistic list. */
export function normalizeRecordExecutionPreset(
  input: RecordExecutionPreset,
): RecordExecutionPreset | undefined {
  const { agent, providerId, requestId, pin, ...text } = input;
  if (typeof agent !== 'string' || !agentIdPattern.test(agent)) return;
  if (
    providerId !== undefined &&
    (typeof providerId !== 'string' || !providerIdPattern.test(providerId))
  )
    return;
  if (requestId !== undefined && typeof requestId !== 'string') return;
  if (pin !== undefined && pin !== true) return;
  if (Object.keys(text).some((key) => !Object.hasOwn(textLimits, key))) return;

  const normalized: RecordExecutionPreset = {
    agent,
    ...(providerId !== undefined && { providerId }),
    ...(requestId !== undefined && { requestId }),
    ...(pin && { pin }),
  };
  for (const key of textFields) {
    const value = text[key];
    if (value === undefined) continue;
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > textLimits[key]) return;
    normalized[key] = trimmed;
  }
  return normalized;
}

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
