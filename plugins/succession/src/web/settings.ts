import {
  DEFAULT_SUCCESSION_PROFILES,
  MAX_GROUP_OVERRIDES,
  isGroupOverrideKey,
  type SuccessionGroupSummary,
  type SuccessionPolicy,
  type SuccessionPolicyPatch,
} from '../model.ts';
import { resolveSuccessionProfile } from '../strategy.ts';

export const MB = 1024 * 1024;

export function charUnit(isEn: boolean) {
  return isEn ? { scale: 1000, unit: 'k chars' } : { scale: 10000, unit: '万字' };
}

export function toStoredUnits(value: number, scale: number) {
  return Math.round(value * scale);
}

export function editablePolicy(policy: SuccessionPolicy): SuccessionPolicy {
  const disabled = Object.fromEntries(
    policy.exemptGroupIds.map((id) => [
      id,
      { ...policy.groupOverrides[id], preset: 'disabled' as const },
    ]),
  );
  return {
    ...policy,
    exemptGroupIds: [],
    groupOverrides: { ...policy.groupOverrides, ...disabled },
  };
}

export function policyPatch(
  original: SuccessionPolicy,
  draft: SuccessionPolicy,
): SuccessionPolicyPatch {
  // Built-in profiles historically pin the same three defaults as the global controls.
  // Let edited controls take effect without replacing custom per-profile settings.
  const profiles = draft.profiles.map((profile) => {
    const defaults = DEFAULT_SUCCESSION_PROFILES.find((p) => p.id === profile.id);
    const next = { ...profile };
    for (const key of ['graceMinutes', 'quietWindowMinutes', 'distillBeforeCutover'] as const) {
      if (original[key] !== draft[key] && defaults && profile[key] === defaults[key])
        delete next[key];
    }
    return next;
  });
  // Legacy exemptions have their own capacity and can contain keys the store rejects.
  // Keep only those that cannot migrate, never storing an ID in both lists.
  const groupOverrides = { ...draft.groupOverrides };
  const exemptGroupIds: string[] = [];
  let count = Object.keys(groupOverrides).length;
  for (const [id, override] of Object.entries(groupOverrides).reverse()) {
    if (
      !isGroupOverrideKey(id) ||
      (count > MAX_GROUP_OVERRIDES &&
        override.preset === 'disabled' &&
        Object.keys(override).length === 1)
    ) {
      exemptGroupIds.push(id);
      delete groupOverrides[id];
      count--;
    }
  }
  return {
    autoEnabled: draft.autoEnabled,
    graceMinutes: draft.graceMinutes,
    quietWindowMinutes: draft.quietWindowMinutes,
    distillBeforeCutover: draft.distillBeforeCutover,
    exemptGroupIds,
    groupOverrides,
    thresholds: draft.thresholds,
    profiles,
  };
}

export function groupStatus(
  policy: SuccessionPolicy,
  groupId: string,
  group?: SuccessionGroupSummary,
) {
  const resolved = resolveSuccessionProfile(policy, {
    agent: group?.agent,
    model: group?.model,
    groupId,
  });
  const mode = !policy.autoEnabled && resolved.mode === 'auto' ? 'remind_only' : resolved.mode;
  const limited =
    policy.autoEnabled && resolved.mode === 'remind_only' && resolved.preset !== 'remind_only';
  return { mode, limited, daily: resolved.dailyRollover };
}

export function hourLabel(hour: number) {
  return String(hour).padStart(2, '0') + ':00';
}

export function runtimeLabel(group?: SuccessionGroupSummary) {
  const agent = group?.agent;
  const labels: Record<string, string> = {
    agy: 'Agy CLI',
    'agy-app': 'Agy App',
    codex: 'Codex',
    claude: 'Claude Code',
    relay: 'Relay',
  };
  return [agent && (labels[agent] ?? agent), group?.model].filter(Boolean).join(' · ');
}
