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
 * ASCII C0/C1 control characters, line/paragraph separators, bidirectional
 * override/isolate controls, and zero-width format characters.
 */
const UNSAFE_CONTROL_RE =
  /[\u0000-\u001F\u007F-\u009F\u00AD\u200B-\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069\uFEFF]/;
const UNSAFE_CONTROL_GLOBAL_RE =
  /[\u0000-\u001F\u007F-\u009F\u00AD\u200B-\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069\uFEFF]+/g;

export function hasUnsafeControlChars(value: string): boolean {
  return UNSAFE_CONTROL_RE.test(value);
}

/**
 * Validate a native group identifier: must be a non-empty single-line string
 * containing no control, newline, bidi, or zero-width characters.
 */
export function isValidNativeGroupId(value: string): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > NATIVE_GROUP_ID_MAX_LENGTH) return false;
  if (trimmed !== value) return false;
  return !UNSAFE_CONTROL_RE.test(trimmed);
}

/**
 * Strip control/bidi/zero-width characters and collapse internal whitespace/newlines
 * into a bounded single-line display string.
 */
export function sanitizeNativeGroupName(
  value: string,
  maxLength = NATIVE_GROUP_NAME_MAX_LENGTH,
): string {
  return value
    .replace(UNSAFE_CONTROL_GLOBAL_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

/**
 * Normalize and bound runtime-reported native session group metadata.
 * Invalid, control-character-tainted IDs, blank, or duplicate `(kind, id)` entries
 * are dropped; names are sanitized to single-line bounded text.
 * Returns `undefined` when empty.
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
    const id = entry.id.trim();
    if (!id || id.length > NATIVE_GROUP_ID_MAX_LENGTH || UNSAFE_CONTROL_RE.test(id)) continue;
    const name = sanitizeNativeGroupName(entry.name, NATIVE_GROUP_NAME_MAX_LENGTH);
    if (!name) continue;
    const kind = entry.kind as SessionNativeGroupKind;
    const dedupeKey = `${kind}\0${id}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    normalized.push({ id, name, kind });
    if (normalized.length >= NATIVE_GROUPS_MAX) break;
  }
  return normalized.length > 0 ? normalized : undefined;
}
