import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import {
  PierError,
  disallowedToolNamePattern,
  disallowedToolsLimits,
  isReadOnlyPermissionMode,
  normalizeDisallowedTools,
  resolvePermissionModeForCeiling,
  uplinkAccessLevels,
  type PermissionMode,
  type PierMcpAccess,
  type ReplySettings,
  type Session,
  type UplinkPolicy,
} from '@ai-pier/core';
import { z } from 'zod';
import { localSessionId } from './device-wire.ts';

export const MAX_UPLINK_ALLOWED_SESSION_IDS = 64;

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

const allowedSessionIdItemSchema = z
  .string()
  .min(1)
  .max(146)
  .refine((value) => localSessionId.safeParse(value.trim()).success, '白名单会话 ID 无效。');

const policyDisallowedToolItemSchema = z
  .string()
  .min(1)
  .max(disallowedToolsLimits.maxLength)
  .refine(
    (value) => disallowedToolNamePattern.test(value.trim()),
    'disallowedTools 包含非法工具名称。',
  );

export const uplinkPolicySchema = z
  .object({
    access: z.enum(uplinkAccessLevels),
    allowedWorkspaces: z.array(workspacePathSchema).max(128).optional(),
    excludedWorkspaces: z.array(workspacePathSchema).max(128).optional(),
    allowedSessionIds: z
      .array(allowedSessionIdItemSchema)
      .max(MAX_UPLINK_ALLOWED_SESSION_IDS)
      .optional(),
    disallowedTools: z
      .array(policyDisallowedToolItemSchema)
      .max(disallowedToolsLimits.maxItems)
      .optional(),
    allowAutoUpdate: z.boolean().optional(),
    allowPlugins: z.boolean().optional(),
  })
  .strict();

export const uplinkPolicyPatchSchema = uplinkPolicySchema.partial();

/** Normalize and validate an optional list of local session IDs (max 64, deduped). */
export function normalizeAllowedSessionIds(
  raw: readonly string[] | undefined,
): string[] | undefined {
  if (raw === undefined) return undefined;
  if (raw.length > MAX_UPLINK_ALLOWED_SESSION_IDS) {
    throw new PierError(
      'invalid_uplink_policy',
      `白名单会话 ID 最多允许 ${MAX_UPLINK_ALLOWED_SESSION_IDS} 项。`,
      400,
    );
  }
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const trimmed = entry.trim();
    if (!localSessionId.safeParse(trimmed).success) {
      throw new PierError('invalid_uplink_policy', '白名单会话 ID 必须为合法的本机会话 ID。', 400);
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      normalized.push(trimmed);
    }
  }
  return normalized.length > 0 ? normalized : undefined;
}

/** Normalize and validate optional uplink-level `disallowedTools` via core tool-policy rules. */
export function normalizePolicyDisallowedTools(
  raw: readonly string[] | undefined,
): string[] | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.map((item) => (typeof item === 'string' ? item.trim() : item));
  try {
    return normalizeDisallowedTools(trimmed);
  } catch (error) {
    if (error instanceof PierError) {
      throw new PierError('invalid_uplink_policy', error.message, 400);
    }
    throw error;
  }
}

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
    ...(input?.allowedSessionIds !== undefined
      ? { allowedSessionIds: input.allowedSessionIds }
      : base.allowedSessionIds !== undefined
        ? { allowedSessionIds: base.allowedSessionIds }
        : {}),
    ...(input?.disallowedTools !== undefined
      ? { disallowedTools: input.disallowedTools }
      : base.disallowedTools !== undefined
        ? { disallowedTools: base.disallowedTools }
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
  const allowedSessionIds = normalizeAllowedSessionIds(parsed.data.allowedSessionIds);
  const disallowedTools = normalizePolicyDisallowedTools(parsed.data.disallowedTools);
  return {
    access: parsed.data.access,
    ...(allowedWorkspaces && { allowedWorkspaces }),
    ...(excludedWorkspaces && { excludedWorkspaces }),
    ...(allowedSessionIds && { allowedSessionIds }),
    ...(disallowedTools && { disallowedTools }),
    allowAutoUpdate: parsed.data.allowAutoUpdate === true,
    allowPlugins: parsed.data.allowPlugins === true,
  };
}

const FAIL_CLOSED_UPLINK_POLICY: Readonly<UplinkPolicy> = Object.freeze({
  access: 'catalog_only',
  allowAutoUpdate: false,
  allowPlugins: false,
});

/** Deserialize a persisted policy JSON string, failing closed to strict defaults on invalid data. */
export function parseStoredUplinkPolicy(raw: string): UplinkPolicy {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ...FAIL_CLOSED_UPLINK_POLICY };
    }
    const record = parsed as Record<string, unknown>;
    if (
      typeof record.access !== 'string' ||
      !(uplinkAccessLevels as readonly string[]).includes(record.access)
    ) {
      return { ...FAIL_CLOSED_UPLINK_POLICY };
    }
    return normalizeUplinkPolicy(record as Partial<UplinkPolicy>);
  } catch {
    return { ...FAIL_CLOSED_UPLINK_POLICY };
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

export type UplinkSessionOperation =
  | 'read'
  | 'send'
  | 'fork'
  | 'create'
  | 'interrupt'
  | 'resolve'
  | 'write';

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
 * Enforces workspace & session-ID allowlist filtering (outbound + inbound), access ceilings,
 * read-only fork locking, per-channel disallowedTools merging, plugin isolation, and
 * auto-update restrictions.
 */
export class UplinkPolicyGuard {
  readonly policy: UplinkPolicy;
  private readonly allowedSessionIdSet?: ReadonlySet<string>;

  constructor(policy: UplinkPolicy) {
    this.policy = normalizeUplinkPolicy(policy);
    if (this.policy.allowedSessionIds?.length) {
      this.allowedSessionIdSet = new Set(this.policy.allowedSessionIds);
    }
  }

  hasWorkspaceFilter(): boolean {
    return Boolean(this.policy.allowedWorkspaces?.length || this.policy.excludedWorkspaces?.length);
  }

  hasSessionFilter(): boolean {
    return this.policy.access === 'coordinator_inbox' || Boolean(this.allowedSessionIdSet?.size);
  }

  allowsPlugins(): boolean {
    return (
      this.policy.access !== 'catalog_only' &&
      this.policy.access !== 'coordinator_inbox' &&
      this.policy.allowPlugins === true
    );
  }

  allowsAutoUpdate(): boolean {
    return (
      this.policy.access !== 'catalog_only' &&
      this.policy.access !== 'coordinator_inbox' &&
      this.policy.allowAutoUpdate === true
    );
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

  /**
   * Fail-closed session-ID allowlist check:
   * - In `coordinator_inbox` mode, `allowedSessionIds` MUST be non-empty; empty denies all.
   * - In any access mode, when `allowedSessionIds` is configured, only listed local session IDs pass.
   */
  allowsSessionId(sessionId: string): boolean {
    if (!localSessionId.safeParse(sessionId).success) return false;
    if (this.policy.access === 'coordinator_inbox') {
      return Boolean(this.allowedSessionIdSet?.has(sessionId));
    }
    if (this.allowedSessionIdSet) {
      return this.allowedSessionIdSet.has(sessionId);
    }
    return true;
  }

  /** Only local sessions belonging to this machine and passing session + workspace policy are published. */
  allowsOutboundSession(session: Pick<Session, 'id' | 'cwd' | 'device'>): boolean {
    if (session.device) return false;
    if (!this.allowsSessionId(session.id)) return false;
    return this.allowsCwd(session.cwd);
  }

  assertSessionIdAllowed(sessionId: string): void {
    if (!this.allowsSessionId(sessionId)) {
      throw new PierError(
        'uplink_policy_denied',
        '目标会话未在当前上行通道白名单中，拒绝访问。',
        403,
      );
    }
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
    if (this.policy.access === 'coordinator_inbox') {
      if (operation === 'read' || operation === 'send') return;
      throw new PierError(
        'uplink_policy_denied',
        '当前上行通道仅暴露对外应答主控（coordinator_inbox），仅允许读取与协作投递白名单会话。',
        403,
      );
    }
    if (this.policy.access === 'read_only_fork') {
      if (operation === 'read' || operation === 'fork') return;
      throw new PierError(
        'uplink_policy_denied',
        '当前上行通道未开放写入控制权限，仅允许只读查看与只读 Fork。',
        403,
      );
    }
  }

  /**
   * Merge uplink-level `disallowedTools` into inbound send settings (union, deduped).
   * When policy `disallowedTools` is unset/empty, returns `settings` untouched so runtimes
   * without `disallowedTools` support remain unaffected.
   */
  applyDisallowedTools(settings: ReplySettings | undefined): ReplySettings | undefined {
    const policyTools = this.policy.disallowedTools;
    if (!policyTools?.length) return settings;
    const merged = normalizeDisallowedTools([...(settings?.disallowedTools ?? []), ...policyTools]);
    if (!merged?.length) return settings;
    return { ...settings, disallowedTools: merged };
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
