import { createHash } from 'node:crypto';
import { PierError } from '@ai-pier/core';
import { z } from 'zod';
import { matterSettingsSchema, profileRoles, type MatterSettings } from './model.ts';
import { decodeSettingsJson } from './store-logic.ts';

export type Profiles = MatterSettings['dispatchProfiles'];
const profiles = matterSettingsSchema.shape.dispatchProfiles;
export const presetLibrarySchema = z.strictObject({
  custom: z.array(
    z.strictObject({
      id: z.string(),
      name: z.string(),
      description: z.string().optional(),
      profiles,
    }),
  ),
  /** Only the explicitly applied preset can be active while its role settings still match. */
  lastAppliedId: z.string().optional(),
  undo: z
    .strictObject({ profiles, after: z.string(), lastAppliedId: z.string().optional() })
    .optional()
    .catch(undefined),
});
export type PresetLibrary = z.infer<typeof presetLibrarySchema>;
export interface PresetWrite {
  expected: string;
  library: PresetLibrary;
}

export function parseLibrary(raw?: string): PresetLibrary {
  const saved = raw && presetLibrarySchema.safeParse(decodeSettingsJson(raw)).data;
  return saved || { custom: [] };
}

export function fingerprint(...values: unknown[]) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

export function snapshot(profiles: Profiles): Profiles {
  return Object.fromEntries(profileRoles.map((role) => [role, profiles[role] ?? {}]));
}

export function activeVersion(settings: MatterSettings) {
  return fingerprint(snapshot(settings.dispatchProfiles));
}

export function assertPresetVersion(
  current: MatterSettings,
  raw: string | undefined,
  write: PresetWrite,
) {
  if (fingerprint(current, parseLibrary(raw)) !== write.expected) throw stalePreview();
}

export function stalePreview() {
  return new PierError('preset_changed', '配置或可用通道已变化，请刷新后重新预览。', 409);
}
