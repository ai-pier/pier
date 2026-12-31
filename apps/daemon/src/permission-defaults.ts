import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  resolveInheritedPermissionMode,
  type Agent,
  type PermissionMode,
  type ReplySettings,
} from '@ai-pier/core';
import type { DefaultPermissionModeResolver } from '@ai-pier/core/plugin';

/**
 * Canonical, runtime-neutral dispatch permission tiers. These are semantic
 * ids understood by {@link resolveInheritedPermissionMode}; concrete runtime ids
 * are produced by mapping against the target catalog.
 */
export const workspaceDispatchPermissionModes = [
  'full-access',
  'auto',
  'ask',
  'read-only',
] as const;
export type WorkspaceDispatchPermissionMode = (typeof workspaceDispatchPermissionModes)[number];

/** CLI/API accepted values; `unset` clears the persisted workspace default. */
export const workspaceDispatchPermissionModeOptions = [
  ...workspaceDispatchPermissionModes,
  'unset',
] as const;
export type WorkspaceDispatchPermissionModeOption =
  (typeof workspaceDispatchPermissionModeOptions)[number];

export function isWorkspaceDispatchPermissionMode(
  value: unknown,
): value is WorkspaceDispatchPermissionMode {
  return (
    typeof value === 'string' &&
    (workspaceDispatchPermissionModes as readonly string[]).includes(value)
  );
}

/**
 * Normalize an external (CLI/API) option. `unset`/empty clears the default and
 * maps to `null`. Any other non-canonical value is rejected by the caller via
 * schema validation; this helper returns `undefined` for invalid input.
 */
export function parseWorkspaceDispatchPermissionModeOption(
  value: unknown,
): WorkspaceDispatchPermissionMode | null | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed === '' || trimmed === 'unset') return null;
  return isWorkspaceDispatchPermissionMode(trimmed) ? trimmed : undefined;
}

import { normalizeDiagnosticPromptPrefix } from './diagnostic-bundle.ts';

interface WorkspaceSettingsFile {
  version: 1;
  defaultDispatchPermissionMode?: WorkspaceDispatchPermissionMode | null;
  diagnosticPromptPrefix?: string | null;
}

interface WorkspaceSettingsMetaFile {
  version: 1;
  defaultDispatchPermissionMode: WorkspaceDispatchPermissionMode | null;
  revision: number;
}

type WorkspaceModeResult = WorkspaceDispatchPermissionMode | undefined;

export interface WorkspacePermissionDefaultState {
  mode: WorkspaceModeResult;
  revision: number;
}

export interface WorkspacePermissionDefaultWriteResult extends WorkspacePermissionDefaultState {
  changed: boolean;
}

export interface WorkspacePermissionSettings {
  getDefaultDispatchPermissionMode(): WorkspaceModeResult | Promise<WorkspaceModeResult>;
  setDefaultDispatchPermissionMode(
    mode: WorkspaceDispatchPermissionMode | null,
  ): WorkspaceModeResult | Promise<WorkspaceModeResult>;
  getDefaultDispatchPermissionState?():
    | WorkspacePermissionDefaultState
    | Promise<WorkspacePermissionDefaultState>;
  setDefaultDispatchPermissionModeWithRevision?(
    mode: WorkspaceDispatchPermissionMode | null,
  ): WorkspacePermissionDefaultWriteResult | Promise<WorkspacePermissionDefaultWriteResult>;
}

function atomicWriteJson(file: string, payload: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`;
  writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, file);
}

/** Atomically replaced JSON for local workspaces and explicit legacy checks on PG upgrade. */
export class WorkspacePermissionSettingsStore implements WorkspacePermissionSettings {
  readonly file: string;
  readonly metaFile: string;

  constructor(stateDir: string) {
    this.file = join(stateDir, 'workspace-settings.json');
    this.metaFile = join(stateDir, 'workspace-settings.meta.json');
  }

  private readMeta(): WorkspaceSettingsMetaFile | undefined {
    let raw: string;
    try {
      raw = readFileSync(this.metaFile, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined;
      }
      throw error;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
      const rec = parsed as Record<string, unknown>;
      const rev = rec.revision;
      const mode = rec.defaultDispatchPermissionMode;
      if (
        typeof rev !== 'number' ||
        !Number.isSafeInteger(rev) ||
        rev < 0 ||
        (mode !== null && !isWorkspaceDispatchPermissionMode(mode))
      ) {
        return undefined;
      }
      return {
        version: 1,
        defaultDispatchPermissionMode: mode,
        revision: rev,
      };
    } catch {
      return undefined;
    }
  }

  read(): WorkspaceSettingsFile {
    let raw: string;
    try {
      raw = readFileSync(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { version: 1 };
      }
      throw error;
    }
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('workspace-settings.json 格式无效。');
    }
    const record = parsed as Record<string, unknown>;
    const mode = record.defaultDispatchPermissionMode;
    if (mode !== undefined && mode !== null && !isWorkspaceDispatchPermissionMode(mode)) {
      throw new Error('workspace-settings.json 中的默认权限档位无效。');
    }
    const rawPrefix = record.diagnosticPromptPrefix;
    const diagnosticPromptPrefix =
      rawPrefix === undefined || rawPrefix === null
        ? rawPrefix
        : normalizeDiagnosticPromptPrefix(rawPrefix);
    return {
      version: 1,
      ...(mode !== undefined && {
        defaultDispatchPermissionMode: mode,
      }),
      ...(diagnosticPromptPrefix !== undefined && {
        diagnosticPromptPrefix,
      }),
    };
  }

  getDefaultDispatchPermissionState(): WorkspacePermissionDefaultState {
    const fileMode = this.read().defaultDispatchPermissionMode ?? null;
    const meta = this.readMeta();
    let revision: number;
    if (meta) {
      revision =
        meta.defaultDispatchPermissionMode === fileMode ? meta.revision : meta.revision + 1;
    } else {
      revision = fileMode !== null ? 1 : 0;
    }
    return {
      mode: fileMode ?? undefined,
      revision,
    };
  }

  getDefaultDispatchPermissionMode(): WorkspaceDispatchPermissionMode | undefined {
    const mode = this.read().defaultDispatchPermissionMode;
    return mode ?? undefined;
  }

  getDiagnosticPromptPrefix(): string | undefined {
    const prefix = this.read().diagnosticPromptPrefix;
    return prefix ? normalizeDiagnosticPromptPrefix(prefix) : undefined;
  }

  setDefaultDispatchPermissionModeWithRevision(
    mode: WorkspaceDispatchPermissionMode | null,
  ): WorkspacePermissionDefaultWriteResult {
    const existing = this.read();
    const currentState = this.getDefaultDispatchPermissionState();
    const prevMode = existing.defaultDispatchPermissionMode ?? null;
    const changed = prevMode !== mode;
    const nextRevision = changed ? currentState.revision + 1 : currentState.revision;
    if (!changed && existing.defaultDispatchPermissionMode !== undefined) {
      return {
        mode: mode ?? undefined,
        revision: nextRevision,
        changed: false,
      };
    }
    const next: WorkspaceSettingsFile = {
      version: 1,
      defaultDispatchPermissionMode: mode,
      ...(existing.diagnosticPromptPrefix !== undefined && {
        diagnosticPromptPrefix: existing.diagnosticPromptPrefix,
      }),
    };
    atomicWriteJson(this.file, next);
    atomicWriteJson(this.metaFile, {
      version: 1,
      defaultDispatchPermissionMode: mode,
      revision: nextRevision,
    } satisfies WorkspaceSettingsMetaFile);
    return {
      mode: mode ?? undefined,
      revision: nextRevision,
      changed,
    };
  }

  setDefaultDispatchPermissionMode(
    mode: WorkspaceDispatchPermissionMode | null,
  ): WorkspaceDispatchPermissionMode | undefined {
    return this.setDefaultDispatchPermissionModeWithRevision(mode).mode;
  }
}

/** Read optional single-line diagnostic prompt prefix from persistent `workspace-settings.json`. */
export function readDiagnosticPromptPrefix(stateDir: string): string | undefined {
  try {
    return new WorkspacePermissionSettingsStore(stateDir).getDiagnosticPromptPrefix();
  } catch {
    return undefined;
  }
}

export interface RegisteredPermissionResolver {
  pluginId: string;
  resolve: DefaultPermissionModeResolver;
}

export type PermissionResolutionSource = 'explicit' | 'caller' | 'plugin' | 'workspace' | 'native';

export interface ResolvedCreatePermission {
  /** Concrete target-runtime mode id, or undefined to keep the runtime native default. */
  permissionMode?: string;
  source: PermissionResolutionSource;
}

export interface CreatePermissionResolutionInput {
  agent: Agent;
  cwd: string;
  deviceId?: string;
  requestId?: string;
  /** `settings.permissionMode` supplied by the caller; always authoritative. */
  explicitPermissionMode?: string;
  /** Resolved from an MCP credential / API field / CLI identity. */
  callerSessionId?: string;
  /** Supervising coordinator session for delegated children. */
  supervisorSessionId?: string;
  pluginData?: Record<string, unknown>;
}

export interface CreatePermissionResolutionDeps {
  permissionModes(
    agent: Agent,
    deviceId?: string,
  ): Promise<readonly PermissionMode[]> | readonly PermissionMode[];
  /** Read the effective (including remembered) permission mode of a caller session. */
  readSessionPermissionMode(sessionId: string): Promise<string | undefined> | string | undefined;
  /** Generic plugin contributors; core never interprets their plugin identity. */
  resolvers: readonly RegisteredPermissionResolver[];
  /** Persisted workspace global default tier. */
  workspaceDefault(): WorkspaceModeResult | Promise<WorkspaceModeResult>;
  /** Observable, non-silent degradation hook. */
  warn?(code: string, message: string, error?: unknown): void;
}

/**
 * The single authority for the default permission mode of a created session.
 *
 * Priority (first usable source wins):
 * 1. explicit `settings.permissionMode` (never remapped, never overridden);
 * 2. caller/supervisor session real `replySelection.permissionMode`, mapped
 *    across runtimes without escalation;
 * 3. generic read-only plugin resolvers contributed through the shared contract;
 * 4. persisted workspace global default tier;
 * 5. undefined -> target runtime native default.
 *
 * A higher-priority raw mode that cannot be expressed on the target catalog
 * stops the chain: substituting a lower-priority policy could contradict the
 * caller's intent or escalate privilege.
 */
export async function resolveCreatePermissionMode(
  deps: CreatePermissionResolutionDeps,
  input: CreatePermissionResolutionInput,
): Promise<ResolvedCreatePermission> {
  const explicit = input.explicitPermissionMode?.trim();
  if (explicit) return { permissionMode: explicit, source: 'explicit' };

  let targetModes: readonly PermissionMode[] = [];
  try {
    targetModes = await deps.permissionModes(input.agent, input.deviceId);
  } catch (error) {
    deps.warn?.(
      'permission_modes_unavailable',
      '读取目标运行时权限目录失败，权限继承降级为运行时原生默认。',
      error,
    );
  }

  const mapToTarget = (raw: string | undefined): string | undefined => {
    const source = raw?.trim();
    if (!source || targetModes.length === 0) return undefined;
    return resolveInheritedPermissionMode(source, targetModes);
  };

  const callerSessionId =
    input.callerSessionId?.trim() || input.supervisorSessionId?.trim() || undefined;
  if (callerSessionId) {
    let rawCallerMode: string | undefined;
    try {
      rawCallerMode = await deps.readSessionPermissionMode(callerSessionId);
    } catch (error) {
      deps.warn?.(
        'caller_permission_unavailable',
        '读取调用方会话权限档位失败，继续尝试更低优先级来源。',
        error,
      );
    }
    if (rawCallerMode?.trim()) {
      const mapped = mapToTarget(rawCallerMode);
      if (mapped) return { permissionMode: mapped, source: 'caller' };
      return { source: 'native' };
    }
  }

  const context = {
    agent: input.agent,
    cwd: input.cwd,
    ...(input.deviceId && { deviceId: input.deviceId }),
    ...(input.requestId && { requestId: input.requestId }),
    ...(input.callerSessionId && { callerSessionId: input.callerSessionId }),
    ...(input.supervisorSessionId && { supervisorSessionId: input.supervisorSessionId }),
    ...(input.pluginData && { pluginData: input.pluginData }),
  };
  for (const { pluginId, resolve } of deps.resolvers) {
    let rawMode: string | undefined;
    try {
      rawMode = await resolve(context);
    } catch (error) {
      deps.warn?.(
        'permission_default_resolver_failed',
        `插件 ${pluginId} 的默认权限档位解析失败，已跳过。`,
        error,
      );
      continue;
    }
    if (!rawMode?.trim()) continue;
    const mapped = mapToTarget(rawMode);
    if (mapped) return { permissionMode: mapped, source: 'plugin' };
    return { source: 'native' };
  }

  // Propagate storage failures before dispatch. Only an absent or cleared policy permits native defaults.
  const workspaceMode = await deps.workspaceDefault();
  if (workspaceMode) {
    const mapped = mapToTarget(workspaceMode);
    if (mapped) return { permissionMode: mapped, source: 'workspace' };
    return { source: 'native' };
  }

  return { source: 'native' };
}

/**
 * Apply the shared chain to a creation request's settings. Returns the same
 * settings object (or a new one) with a resolved concrete permission mode only
 * when the chain produced one; explicit modes are preserved untouched.
 */
export async function applyCreatePermissionChain(
  deps: CreatePermissionResolutionDeps,
  input: CreatePermissionResolutionInput & { settings?: ReplySettings },
): Promise<ReplySettings | undefined> {
  const resolved = await resolveCreatePermissionMode(deps, {
    agent: input.agent,
    cwd: input.cwd,
    deviceId: input.deviceId,
    requestId: input.requestId,
    explicitPermissionMode: input.settings?.permissionMode,
    callerSessionId: input.callerSessionId,
    supervisorSessionId: input.supervisorSessionId,
    pluginData: input.pluginData,
  });
  if (!resolved.permissionMode) return input.settings;
  if (input.settings?.permissionMode === resolved.permissionMode) return input.settings;
  return { ...input.settings, permissionMode: resolved.permissionMode };
}

/** Best-effort id guard for caller-supplied session references. */
export function normalizeSessionReference(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 200 ? trimmed : undefined;
}
