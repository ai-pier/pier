export const sessionNativeGroupKinds = ['section', 'project', 'folder'] as const;
export type SessionNativeGroupKind = (typeof sessionNativeGroupKinds)[number];

export interface SessionNativeGroup {
  id: string;
  name: string;
  kind: SessionNativeGroupKind;
}

export const NATIVE_GROUPS_MAX = 16;
export const NATIVE_GROUP_ID_MAX_LENGTH = 256;
export const NATIVE_GROUP_NAME_MAX_LENGTH = 160;

const validKinds = new Set<string>(sessionNativeGroupKinds);

/**
 * Normalize and bound runtime-reported native session group metadata.
 * Invalid, blank, or duplicate `(kind, id)` entries are dropped; values are
 * trimmed and clamped to wire-safe bounds. Returns `undefined` when empty.
 */
export function normalizeNativeGroups(
  groups: readonly SessionNativeGroup[] | null | undefined,
): readonly SessionNativeGroup[] | undefined {
  if (!Array.isArray(groups) || groups.length === 0) return undefined;
  const seen = new Set<string>();
  const normalized: SessionNativeGroup[] = [];
  for (const entry of groups) {
    if (!entry || typeof entry !== 'object') continue;
    if (typeof entry.kind !== 'string' || !validKinds.has(entry.kind)) continue;
    if (typeof entry.id !== 'string' || typeof entry.name !== 'string') continue;
    const id = entry.id.trim().slice(0, NATIVE_GROUP_ID_MAX_LENGTH);
    const name = entry.name.trim().slice(0, NATIVE_GROUP_NAME_MAX_LENGTH);
    if (!id || !name) continue;
    const kind = entry.kind as SessionNativeGroupKind;
    const dedupeKey = `${kind}\0${id}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    normalized.push({ id, name, kind });
    if (normalized.length >= NATIVE_GROUPS_MAX) break;
  }
  return normalized.length > 0 ? normalized : undefined;
}
