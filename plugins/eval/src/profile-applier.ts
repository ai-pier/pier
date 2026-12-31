import { randomUUID } from 'node:crypto';
import { PierError } from '@ai-pier/core';
import type { AppliedProfileRecord, DispatchSettingsTarget } from './model.ts';
import type { EvalRunReport } from './report.ts';

export async function applyRecommendedProfilesToTarget(options: {
  ownerId: string;
  report: EvalRunReport;
  tier: 'cost_efficient' | 'high_performance';
  confirm: boolean;
  preserveExisting: boolean;
  target?: DispatchSettingsTarget;
  now: () => Date;
}): Promise<AppliedProfileRecord> {
  if (options.confirm !== true) {
    throw new PierError(
      'confirmation_required',
      'Explicit confirmation is required to apply profiles, enable role assignments and activate saved Pilot Mode settings.',
      400,
    );
  }
  const { profiles } =
    options.tier === 'cost_efficient'
      ? options.report.recommendations.costEfficient
      : options.report.recommendations.highPerformance;
  const record: AppliedProfileRecord = {
    id: `apply_${randomUUID().slice(0, 12)}`,
    ownerId: options.ownerId,
    runId: options.report.runId,
    tier: options.tier,
    applyMode: 'unchanged',
    preserveExisting: options.preserveExisting,
    appliedProfiles: {},
    skippedRoles: [],
    appliedAt: options.now().toISOString(),
  };
  if (!Object.keys(profiles).length) return record;
  if (!options.target) {
    return { ...record, applyMode: 'exported_only', exportedProfiles: profiles };
  }

  const input = { profiles, preserveExisting: options.preserveExisting };
  const preview = await options.target.preview(input);
  if (preview.status !== 'ready') {
    const reasons = new Set(preview.issues.map((issue) => issue.message));
    throw new PierError(
      'preset_unavailable',
      [...reasons].join('\n') || 'Dispatch preset unavailable.',
      409,
    );
  }
  if (!Object.keys(preview.profiles).length || preview.changes?.length === 0) {
    return { ...record, skippedRoles: preview.skippedRoles };
  }
  if (!preview.token?.trim()) {
    throw new PierError('invalid_preview', 'Invalid Matters dispatch preset preview.', 502);
  }

  // The token binds the original input, including roles protected by Matters.
  const result = await options.target.apply({ ...input, token: preview.token, confirm: true });
  if (result.applied === false) {
    return { ...record, skippedRoles: result.skippedRoles };
  }
  if (result.applied !== true || !Object.keys(result.profiles).length) {
    throw new PierError('invalid_apply_result', 'Invalid Matters dispatch preset result.', 502);
  }
  return {
    ...record,
    applyMode: 'applied_live',
    appliedProfiles: result.profiles,
    skippedRoles: result.skippedRoles,
  };
}
