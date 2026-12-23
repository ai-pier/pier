import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import {
  PierError,
  isReadOnlyPermissionMode,
  resolvePermissionModeForCeiling,
  uplinkAccessLevels,
  type PermissionMode,
  type PierMcpAccess,
  type Session,
  type UplinkPolicy,
} from '@ai-pier/core';
import { z } from 'zod';
import { localSessionId } from './device-wire.ts';

export const DEFAULT_UPLINK_POLICY: Readonly<UplinkPolicy> = Object.freeze({
  access: 'read_only_fork',
  allowAutoUpdate: false,
  allowPlugins: false,
});

const workspacePathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => !value.includes('\0') && value.trim().length > 0, '工作区路径无效。');

export const uplinkPolicySchema = z
  .object({
    access: z.enum(uplinkAccessLevels),
    allowedWorkspaces: z.array(workspacePathSchema).max(128).optional(),
    excludedWorkspaces: z.array(workspacePathSchema).max(128).optional(),
    allowAutoUpdate: z.boolean().optional(),
    allowPlugins: z.boolean().optional(),
  })
  .strict();

export const uplinkPolicyPatchSchema = uplinkPolicySchema.partial();

/** Normalize and validate an optional list of absolute workspace directories. */
export function normalizeWorkspaceRoots(raw: readonly string[] | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const trimmed = entry.trim();
    if (!trimmed || trimmed.includes('\0') || trimmed.length > 4096) {
      throw new PierError('invalid_uplink_policy', '工作区过滤路径格式无效。', 400);
    }
    if (!isAbsolute(trimmed)) {
      throw new PierError('invalid_uplink_policy', '工作区过滤路径必须为绝对路径。', 400);
    }
    const canonical = resolve(trimmed);
    if (!seen.has(canonical)) {
      seen.add(canonical);
      normalized.push(canonical);
    }
  }
  return normalized.length > 0 ? normalized : undefined;
}

/** Normalize a full or partial policy input against defaults (or an existing base policy). */
export function normalizeUplinkPolicy(
  input?: Partial<UplinkPolicy>,
  base: UplinkPolicy = DEFAULT_UPLINK_POLICY,
): UplinkPolicy {
  const merged = {
    access: input?.access ?? base.access ?? DEFAULT_UPLINK_POLICY.access,
    ...(input?.allowedWorkspaces !== undefined
      ? { allowedWorkspaces: input.allowedWorkspaces }
      : base.allowedWorkspaces !== undefined
        ? { allowedWorkspaces: base.allowedWorkspaces }
        : {}),
    ...(input?.excludedWorkspaces !== undefined
      ? { excludedWorkspaces: input.excludedWorkspaces }
      : base.excludedWorkspaces !== undefined
        ? { excludedWorkspaces: base.excludedWorkspaces }
        : {}),
    allowAutoUpdate: input?.allowAutoUpdate ?? base.allowAutoUpdate ?? false,
    allowPlugins: input?.allowPlugins ?? base.allowPlugins ?? false,
  };
  const parsed = uplinkPolicySchema.safeParse(merged);
  if (!parsed.success) {
    throw new PierError('invalid_uplink_policy', '上行通道限制策略无效。', 400);
  }
  const allowedWorkspaces = normalizeWorkspaceRoots(parsed.data.allowedWorkspaces);
  const excludedWorkspaces = normalizeWorkspaceRoots(parsed.data.excludedWorkspaces);
  return {
    access: parsed.data.access,
    ...(allowedWorkspaces && { allowedWorkspaces }),
    ...(excludedWorkspaces && { excludedWorkspaces }),
    allowAutoUpdate: parsed.data.allowAutoUpdate === true,
    allowPlugins: parsed.data.allowPlugins === true,
  };
}

/** Deserialize a persisted policy JSON string, failing closed to strict defaults on invalid data. */
export function parseStoredUplinkPolicy(raw: string): UplinkPolicy {
  try {
    const parsed = JSON.parse(raw) as Partial<UplinkPolicy>;
    return normalizeUplinkPolicy(parsed);
  } catch {
    return {
      access: 'catalog_only',
      allowAutoUpdate: false,
      allowPlugins: false,
    };
  }
}

/**
 * Resolve `rawPath` to its canonical real filesystem path, following symlinks.
 * If the leaf path does not yet exist on disk, resolves the nearest existing ancestor
 * with `realpathSync.native` and re-appends the remaining path segments.
 */
export function canonicalizeWorkspacePath(rawPath: string): string {
  const resolved = resolve(rawPath.trim());
  try {
    return realpathSync.native(resolved);
  } catch {
    /* Walk up to nearest existing ancestor for non-existent subdirectories. */
  }
  const trailing: string[] = [];
  let current = resolved;
  while (true) {
    const parent = dirname(current);
    if (parent === current) return resolved;
    trailing.push(basename(current));
    current = parent;
    try {
      const realAncestor = realpathSync.native(current);
      return join(realAncestor, ...trailing.reverse());
    } catch {
      /* Continue walking upward. */
    }
  }
}

function isResolvedWithin(target: string, root: string): boolean {
  if (target === root) return true;
  const prefix = root.endsWith(sep) ? root : root + sep;
  return target.startsWith(prefix);
}

/**
 * Check whether `targetCwd` equals `root` or is strictly nested beneath `root` using
 * canonical real paths and boundary separators (prevents `/app` matching `/app2` and
 * blocks symlink escapes outside `root`).
 */
export function isPathWithinWorkspace(targetCwd: string, root: string): boolean {
  const trimmedTarget = targetCwd.trim();
  const trimmedRoot = root.trim();
  if (!trimmedTarget || !trimmedRoot || !isAbsolute(trimmedTarget) || !isAbsolute(trimmedRoot)) {
    return false;
  }
  return isResolvedWithin(
    canonicalizeWorkspacePath(trimmedTarget),
    canonicalizeWorkspacePath(trimmedRoot),
  );
}

/**
 * Evaluate whether a session's `cwd` passes the uplink's workspace allow/exclude rules.
 * - Fails closed when workspace filters are configured and `cwd` is missing or non-absolute.
 * - Excluded workspaces use union matching across both lexical (`resolve`) and canonical
 *   (`realpath`) paths so external symlinks into excluded trees cannot bypass the blocklist.
 * - Allowed workspaces require the canonical (`realpath`) target to fall inside a canonical
 *   allowed root so symlinks planted inside an allowed tree cannot escape to secret paths.
 */
export function isWorkspaceAllowedByPolicy(cwd: string | undefined, policy: UplinkPolicy): boolean {
  const hasAllowed = Boolean(policy.allowedWorkspaces?.length);
  const hasExcluded = Boolean(policy.excludedWorkspaces?.length);
  if (!hasAllowed && !hasExcluded) return true;
  if (!cwd || !isAbsolute(cwd.trim())) return false;

  const resolvedTarget = resolve(cwd.trim());
  const realTarget = canonicalizeWorkspacePath(resolvedTarget);

  if (hasExcluded) {
    for (const root of policy.excludedWorkspaces!) {
      const resolvedRoot = resolve(root);
      const realRoot = canonicalizeWorkspacePath(resolvedRoot);
      if (
        isResolvedWithin(resolvedTarget, resolvedRoot) ||
        isResolvedWithin(realTarget, resolvedRoot) ||
        isResolvedWithin(resolvedTarget, realRoot) ||
        isResolvedWithin(realTarget, realRoot)
      ) {
        return false;
      }
    }
  }

  if (hasAllowed) {
    const matchedAllowed = policy.allowedWorkspaces!.some((root) =>
      isResolvedWithin(realTarget, canonicalizeWorkspacePath(root)),
    );
    if (!matchedAllowed) return false;
  }

  return true;
}

export type UplinkSessionOperation = 'read' | 'fork' | 'write';

export interface EnforceForkPolicyInput {
  requestedMode?: string;
  maxPermissionMode?: string;
  pierMcp?: PierMcpAccess;
  availableModes: readonly PermissionMode[];
}

export interface EnforcedForkPolicyResult {
  permissionMode?: string;
  maxPermissionMode?: string;
}

/**
 * Fail-closed per-channel policy guard attached to an outbound Uplink `DeviceNode`.
 * Enforces workspace filtering (outbound + inbound), access ceilings, read-only fork
 * locking, plugin isolation, and auto-update restrictions.
 */
export class UplinkPolicyGuard {
  readonly policy: UplinkPolicy;

  constructor(policy: UplinkPolicy) {
    this.policy = normalizeUplinkPolicy(policy);
  }

  hasWorkspaceFilter(): boolean {
    return Boolean(this.policy.allowedWorkspaces?.length || this.policy.excludedWorkspaces?.length);
  }

  allowsPlugins(): boolean {
    return this.policy.access !== 'catalog_only' && this.policy.allowPlugins === true;
  }

  allowsAutoUpdate(): boolean {
    return this.policy.access !== 'catalog_only' && this.policy.allowAutoUpdate === true;
  }

  allowsAutoUpdateCheck(): boolean {
    return this.allowsAutoUpdate();
  }

  allowsAutoUpdateApply(): boolean {
    return this.allowsAutoUpdate();
  }

  allowsCwd(cwd: string | undefined): boolean {
    return isWorkspaceAllowedByPolicy(cwd, this.policy);
  }

  /** Only local sessions belonging to this machine and passing workspace policy are published. */
  allowsOutboundSession(session: Pick<Session, 'id' | 'cwd' | 'device'>): boolean {
    if (session.device) return false;
    if (!localSessionId.safeParse(session.id).success) return false;
    return this.allowsCwd(session.cwd);
  }

  assertCwdAllowed(cwd: string | undefined): void {
    if (!this.allowsCwd(cwd)) {
      throw new PierError(
        'uplink_policy_denied',
        '目标会话所在工作区被上行通道策略限制访问。',
        403,
      );
    }
  }

  assertSessionAccess(operation: UplinkSessionOperation): void {
    if (this.policy.access === 'catalog_only') {
      throw new PierError(
        'uplink_policy_denied',
        '当前上行通道仅上报目录与状态，禁止读取或操作会话。',
        403,
      );
    }
    if (operation === 'write' && this.policy.access !== 'full') {
      throw new PierError(
        'uplink_policy_denied',
        '当前上行通道未开放写入控制权限，仅允许只读查看与只读 Fork。',
        403,
      );
    }
  }

  assertPluginAllowed(): void {
    if (!this.allowsPlugins()) {
      throw new PierError('uplink_policy_denied', '当前上行通道策略禁止远端调用本机插件。', 403);
    }
  }

  assertAutoUpdateStatusAllowed(): void {
    if (!this.allowsAutoUpdate()) {
      throw new PierError(
        'uplink_policy_denied',
        '当前上行通道策略禁止远端读取自动更新状态。',
        403,
      );
    }
  }

  assertAutoUpdateCheckAllowed(): void {
    if (!this.allowsAutoUpdateCheck()) {
      throw new PierError('uplink_policy_denied', '当前上行通道策略禁止远端触发检查更新。', 403);
    }
  }

  assertAutoUpdateApplyAllowed(): void {
    if (!this.allowsAutoUpdateApply()) {
      throw new PierError('uplink_policy_denied', '当前上行通道策略禁止远端触发自动更新。', 403);
    }
  }

  enforceForkPolicy(input: EnforceForkPolicyInput): EnforcedForkPolicyResult {
    this.assertSessionAccess('fork');
    if (this.policy.access === 'full') {
      return {
        ...(input.requestedMode !== undefined && { permissionMode: input.requestedMode }),
        ...(input.maxPermissionMode !== undefined && {
          maxPermissionMode: input.maxPermissionMode,
        }),
      };
    }
    // `read_only_fork` mode: reject non-read-only requests and force a locked read-only ceiling.
    const requestedMode = input.requestedMode?.trim() || undefined;
    const requestedMax = input.maxPermissionMode?.trim() || undefined;
    if (requestedMode && !isReadOnlyPermissionMode(requestedMode)) {
      throw new PierError(
        'uplink_policy_denied',
        '当前上行通道仅允许只读模式 Fork，禁止使用非只读权限模式。',
        403,
      );
    }
    if (requestedMax && !isReadOnlyPermissionMode(requestedMax)) {
      throw new PierError(
        'uplink_policy_denied',
        '当前上行通道仅允许只读模式 Fork，禁止设置非只读权限上限。',
        403,
      );
    }
    if (input.pierMcp === 'read-write') {
      throw new PierError(
        'uplink_policy_denied',
        '当前上行通道仅允许只读模式 Fork，禁止授予读写 MCP 权限。',
        403,
      );
    }
    const baseCeiling = requestedMax ?? requestedMode ?? 'read-only';
    const resolved =
      resolvePermissionModeForCeiling(baseCeiling, input.availableModes) ?? baseCeiling;
    if (!isReadOnlyPermissionMode(resolved)) {
      throw new PierError(
        'uplink_policy_denied',
        '目标运行时未提供可用的只读权限模式，拒绝放宽只读 Fork 限制。',
        403,
      );
    }
    return {
      permissionMode: resolved,
      maxPermissionMode: resolved,
    };
  }
}
