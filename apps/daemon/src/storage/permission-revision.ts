import type { PendingOperationSecurity, RememberPermissionOptions } from './types.ts';

// Both drivers return numbers. PostgreSQL INTEGER bounds the shared revision domain.
export function permissionRevision(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > 2_147_483_647
  )
    throw new RangeError('Invalid session permission revision');
  return value;
}

export function expectedPermissionRevision(
  options?: RememberPermissionOptions,
): number | undefined {
  if (options === undefined) return undefined;
  if (typeof options !== 'object' || options === null || Array.isArray(options))
    throw new TypeError('Invalid session permission revision options');
  return 'expectedRevision' in options ? permissionRevision(options.expectedRevision) : undefined;
}

export function parsePendingSecurity(raw: unknown): PendingOperationSecurity {
  if (typeof raw !== 'string') throw new TypeError('Invalid pending operation security');
  const meta: unknown = JSON.parse(raw);
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta))
    throw new TypeError('Invalid pending operation security');
  if ('permissionRevision' in meta) permissionRevision(meta.permissionRevision);
  return meta as PendingOperationSecurity;
}

export function encodePendingSecurity(
  existing: string | undefined,
  meta: PendingOperationSecurity,
): string {
  // Validate both sources before a merge can erase a guard or JSON can coerce it to null.
  if ('permissionRevision' in meta) permissionRevision(meta.permissionRevision);
  return JSON.stringify(
    existing === undefined ? meta : { ...parsePendingSecurity(existing), ...meta },
  );
}

export function pendingPermissionOptions(
  meta: PendingOperationSecurity,
): RememberPermissionOptions | undefined {
  return 'permissionRevision' in meta ? { expectedRevision: meta.permissionRevision } : undefined;
}
