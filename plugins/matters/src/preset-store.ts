import { createHash } from 'node:crypto';
import { PierError } from '@ai-pier/core';
import { profileRoles, type MatterExperimentalSettings } from './model.ts';

export type Profiles = MatterExperimentalSettings['dispatchProfiles'];
export interface PresetLibrary {
  custom: { id: string; name: string; description?: string; profiles: Profiles }[];
  /** Only the explicitly applied preset can be active while its role settings still match. */
  lastAppliedId?: string;
  undo?: { enabled: boolean; profiles: Profiles; after: string; lastAppliedId?: string };
}
export interface PresetWrite {
  expected: string;
  library: PresetLibrary;
}

export function parseLibrary(raw?: string): PresetLibrary {
  return raw ? JSON.parse(raw) : { custom: [] };
}

export function fingerprint(...values: unknown[]) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

export function snapshot(profiles: Profiles): Profiles {
  return Object.fromEntries(profileRoles.map((role) => [role, profiles[role] ?? {}]));
}

export function activeVersion(settings: MatterExperimentalSettings) {
  return fingerprint(settings.enabled, snapshot(settings.dispatchProfiles));
}

export function assertPresetVersion(
  current: MatterExperimentalSettings,
  raw: string | undefined,
  write: PresetWrite,
) {
  if (fingerprint(current, parseLibrary(raw)) !== write.expected) throw stalePreview();
}

export function stalePreview() {
  return new PierError('preset_changed', '配置或可用通道已变化，请刷新后重新预览。', 409);
}
