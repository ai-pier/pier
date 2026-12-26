import { randomUUID } from 'node:crypto';
import type {
  AppliedProfileRecord,
  DispatchSettingsTarget,
  MattersCompatibleDispatchProfiles,
} from './model.ts';
import type { EvalRunReport } from './report.ts';

const PROFILE_ROLES = ['work', 'plan', 'review'] as const;

function hasConfiguredEntry(entry: MattersCompatibleDispatchProfiles['work']): boolean {
  return Boolean(entry && (entry.agent || entry.provider || entry.model || entry.effort));
}

export async function applyRecommendedProfilesToTarget(options: {
  ownerId: string;
  report: EvalRunReport;
  tier: 'cost_efficient' | 'high_performance';
  confirm: boolean;
  preserveExisting: boolean;
  target?: DispatchSettingsTarget;
  now: () => Date;
}): Promise<AppliedProfileRecord> {
  if (!options.confirm) {
    throw new Error(
      'Explicit user confirmation (confirm: true) is required before applying profiles.',
    );
  }
  const recommendation =
    options.tier === 'cost_efficient'
      ? options.report.recommendations.costEfficient
      : options.report.recommendations.highPerformance;

  let currentProfiles: MattersCompatibleDispatchProfiles = {};
  let targetAvailable = false;

  if (options.target) {
    try {
      const probe = await options.target.readCurrentProfiles();
      if (probe.available) {
        targetAvailable = true;
        currentProfiles = probe.dispatchProfiles ?? {};
      }
    } catch {
      targetAvailable = false;
    }
  }

  const mergedProfiles: MattersCompatibleDispatchProfiles = { ...currentProfiles };
  const appliedProfiles: MattersCompatibleDispatchProfiles = {};
  const skippedRoles: string[] = [];

  for (const role of PROFILE_ROLES) {
    const candidate = recommendation.profiles[role];
    if (!candidate) continue;
    if (options.preserveExisting && hasConfiguredEntry(currentProfiles[role])) {
      skippedRoles.push(role);
      continue;
    }
    appliedProfiles[role] = candidate;
    mergedProfiles[role] = candidate;
  }

  let applyMode: AppliedProfileRecord['applyMode'] = 'exported_only';
  if (targetAvailable && options.target) {
    if (Object.keys(appliedProfiles).length > 0) {
      const patched = await options.target.patchDispatchProfiles(mergedProfiles);
      if (patched.applied) applyMode = 'applied_live';
    } else {
      applyMode = 'applied_live';
    }
  }

  const cliPayload = JSON.stringify({
    enabled: true,
    dispatchProfiles:
      Object.keys(appliedProfiles).length > 0 ? appliedProfiles : recommendation.profiles,
  });

  return {
    id: `apply_${randomUUID().slice(0, 12)}`,
    ownerId: options.ownerId,
    runId: options.report.runId,
    tier: options.tier,
    applyMode,
    preserveExisting: options.preserveExisting,
    appliedProfiles,
    skippedRoles,
    cliCommand: `pier matter settings --set '${cliPayload}'`,
    appliedAt: options.now().toISOString(),
  };
}
