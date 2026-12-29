import {
  DEFAULT_SUCCESSION_PROFILES,
  MAX_GROUP_OVERRIDES,
  isGroupOverrideKey,
  type SuccessionGroupSummary,
  type SuccessionCoordinatorSummary,
  type SuccessionProfileMode,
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

export function effectiveProfiles(original: SuccessionPolicy, draft: SuccessionPolicy) {
  // Built-in profiles historically pin the same three defaults as the global controls.
  // Let edited controls take effect without replacing custom per-profile settings.
  return draft.profiles.map((profile) => {
    const defaults = DEFAULT_SUCCESSION_PROFILES.find((p) => p.id === profile.id);
    const next = { ...profile };
    for (const key of ['graceMinutes', 'quietWindowMinutes', 'distillBeforeCutover'] as const) {
      if (original[key] !== draft[key] && defaults && profile[key] === defaults[key])
        delete next[key];
    }
    return next;
  });
}

export function policyPatch(
  original: SuccessionPolicy,
  draft: SuccessionPolicy,
): SuccessionPolicyPatch {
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
    profiles: effectiveProfiles(original, draft),
  };
}

export function groupStatus(
  policy: SuccessionPolicy,
  groupId: string,
  group?: SuccessionGroupSummary,
) {
  const targets = group?.coordinators?.length ? group.coordinators : [group];
  const coordinators = targets.map((target) => {
    const resolved = resolveSuccessionProfile(policy, {
      agent: target?.agent,
      model: target?.model,
      groupId,
    });
    const mode: SuccessionProfileMode =
      !policy.autoEnabled && resolved.mode === 'auto' ? 'remind_only' : resolved.mode;
    const daily = resolved.dailyRollover;
    return {
      sessionId: target?.sessionId,
      label: runtimeLabel(target),
      mode,
      daily,
      idleMinutes: daily && Math.max(daily.idleMinutes, resolved.quietWindowMinutes),
    };
  });
  const modes = new Set(coordinators.map((c) => c.mode));
  const mode =
    modes.size === 1
      ? coordinators[0].mode
      : modes.has('auto')
        ? ('partial' as const)
        : ('mixed' as const);
  const limited =
    policy.autoEnabled &&
    mode === 'remind_only' &&
    policy.groupOverrides[groupId]?.preset !== 'remind_only';
  return { mode, limited, daily: coordinators[0].daily, coordinators };
}

export function hourLabel(hour: number) {
  return String(hour).padStart(2, '0') + ':00';
}

function runtimeLabel(group?: Partial<SuccessionCoordinatorSummary>) {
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

export function groupPickerOptions(
  groups: SuccessionGroupSummary[],
  query: string,
  selected: string,
) {
  const raw = query.trim();
  const search = raw.toLowerCase();
  const titles = new Map<string, number>();
  const matches = [];
  for (const group of groups) {
    titles.set(group.groupTitle, (titles.get(group.groupTitle) ?? 0) + 1);
    const runtime =
      group.coordinators?.map(runtimeLabel).filter(Boolean).join(' / ') || runtimeLabel(group);
    if (
      [group.groupTitle, group.groupId, runtime].some((value) =>
        value.toLowerCase().includes(search),
      )
    ) {
      matches.push({ ...group, runtime });
    }
  }
  const exactId = matches.some((g) => g.groupId === raw);
  const uniqueTitle =
    titles.get(raw) === 1 ? matches.find((g) => g.groupTitle === raw)?.groupId : undefined;
  const id = selected || (exactId || !matches.length ? raw : uniqueTitle);
  return { matches, titles, id: id && id.length <= 200 && isGroupOverrideKey(id) ? id : undefined };
}
