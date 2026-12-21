import { createHash } from 'node:crypto';
import { z } from 'zod';

export const syncPluginId = 'sync';
export const syncAssetKinds = ['memory', 'skill', 'rule', 'mcp'] as const;
export type SyncAssetKind = (typeof syncAssetKinds)[number];

export const syncDeviceOsList = ['darwin', 'linux', 'win32'] as const;
export type SyncDeviceOs = (typeof syncDeviceOsList)[number];

export const syncAssetKeyPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const envVarNamePattern = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const envVarRefPattern = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
export const envVarRefInlinePattern = /\$\{[A-Za-z_][A-Za-z0-9_]*\}/;
export const deviceTagPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export const syncLimits = {
  titleChars: 160,
  contentChars: 200_000,
  skillFiles: 64,
  skillFilePathChars: 240,
  maxTags: 32,
  maxRuntimes: 16,
  planTtlMs: 30 * 60 * 1000,
} as const;

export interface AssetScope {
  os?: SyncDeviceOs[];
  deviceTags?: string[];
  runtimeIds?: string[];
}

export interface MemoryPayload {
  title?: string;
  content: string;
}

export interface RulePayload {
  title?: string;
  content: string;
}

export interface SkillFile {
  path: string;
  content: string;
}

export interface SkillPayload {
  description?: string;
  files: SkillFile[];
}

export interface McpStdioPayload {
  transport: 'stdio';
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  enabled?: boolean;
}

export interface McpHttpPayload {
  transport: 'http' | 'sse';
  url: string;
  headers?: Record<string, string>;
  bearerTokenEnvVar?: string;
  enabled?: boolean;
}

export type McpPayload = McpStdioPayload | McpHttpPayload;
export type SyncAssetPayload = MemoryPayload | RulePayload | SkillPayload | McpPayload;

export interface SyncAsset {
  id: string;
  ownerId: string;
  kind: SyncAssetKind;
  key: string;
  title: string;
  payload: SyncAssetPayload;
  scope: AssetScope;
  revision: number;
  deleted: boolean;
  contentHash: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface SyncAssetRevision {
  ownerId: string;
  kind: SyncAssetKind;
  key: string;
  revision: number;
  payload: SyncAssetPayload;
  scope: AssetScope;
  contentHash: string;
  deleted: boolean;
  updatedBy: string;
  createdAt: string;
}

export interface DeviceLocalOverlay {
  disabledAssets?: string[];
  disabledRuntimes?: string[];
  deviceTags?: string[];
  pathOverrides?: Record<string, string>;
  envOverrides?: Record<string, string>;
  homeDirOverride?: string;
}

export type TargetFormat =
  | 'markdown-block'
  | 'markdown-dir'
  | 'skills-dir'
  | 'json-claude'
  | 'json-agy'
  | 'toml-codex';

export interface DeviceTargetDescriptor {
  targetKey: string;
  runtimeIds: string[];
  sourceIds: string[];
  format: TargetFormat;
  filePath: string;
  overrideDetected?: boolean;
  fallbackFile?: string;
  supportsEnvVarRef?: boolean;
}

export interface UnsupportedSourceInfo {
  agent: string;
  sourceId: string;
  source: string;
  reason: string;
}

export interface DeviceBaseline {
  targetKey: string;
  kind: SyncAssetKind;
  key: string;
  baseRevision: number;
  baseHash: string;
  lastProjectedHash: string;
  baseDeleted: boolean;
  updatedAt: string;
}

export interface DeviceScannedItem {
  targetKey: string;
  runtimeIds: string[];
  kind: SyncAssetKind;
  key: string;
  filePath: string;
  present: boolean;
  managed: boolean;
  contentHash?: string;
  payload?: SyncAssetPayload;
  errorCode?: string;
  errorMessage?: string;
}

export interface DeviceScanResult {
  deviceId: string;
  os: SyncDeviceOs;
  platform: string;
  deviceTags: string[];
  disabledAssets: string[];
  targets: DeviceTargetDescriptor[];
  unsupportedSources: UnsupportedSourceInfo[];
  baselines: DeviceBaseline[];
  items: DeviceScannedItem[];
  fileHashes: Record<string, string>;
  deviceConfigHash: string;
  scannedAt: string;
}

export type SyncActionType =
  | 'noop'
  | 'advance_baseline'
  | 'push_to_device'
  | 'delete_on_device'
  | 'prune_unscoped'
  | 'pull_to_hub'
  | 'delete_on_hub'
  | 'conflict'
  | 'skip'
  | 'error';

export type SyncConflictReason =
  | 'both_modified'
  | 'hub_deleted_local_modified'
  | 'local_deleted_hub_modified'
  | 'unmanaged_collision';

export interface SyncPlanItem {
  id: string;
  deviceId: string;
  targetKey: string;
  runtimeIds: string[];
  kind: SyncAssetKind;
  key: string;
  filePath: string;
  effectiveFileNote?: string;
  action: SyncActionType;
  reason?: string;
  conflictReason?: SyncConflictReason;
  errorCode?: string;
  errorMessage?: string;
  baseRevision?: number;
  hubRevision?: number;
  baseHash?: string | null;
  localHash?: string | null;
  hubHash?: string | null;
  beforePreview?: string;
  afterPreview?: string;
  payload?: SyncAssetPayload;
  localPayload?: SyncAssetPayload;
}

export interface SyncPlanDeviceReport {
  deviceId: string;
  name?: string;
  online: boolean;
  os?: SyncDeviceOs;
  deviceTags?: string[];
  status:
    | 'ready'
    | 'offline'
    | 'disabled'
    | 'node_upgrade_required'
    | 'plugin_unavailable'
    | 'error';
  errorCode?: string;
  errorMessage?: string;
  unsupportedSources?: UnsupportedSourceInfo[];
}

export interface SyncPlanSummary {
  total: number;
  pushToDevice: number;
  deleteOnDevice: number;
  pruneUnscoped: number;
  pullToHub: number;
  deleteOnHub: number;
  advanceBaseline: number;
  conflicts: number;
  skipped: number;
  errors: number;
}

export interface SyncPlan {
  id: string;
  ownerId: string;
  status: 'pending' | 'applied' | 'stale' | 'expired';
  createdAt: string;
  expiresAt: string;
  appliedAt?: string;
  devices: SyncPlanDeviceReport[];
  items: SyncPlanItem[];
  summary: SyncPlanSummary;
  expectedHubRevisions: Record<string, number>;
  expectedHubDeviceTags?: Record<string, string[]>;
  expectedHubDeviceEnabled?: Record<string, boolean>;
  expectedDeviceFileHashes: Record<string, Record<string, string>>;
  expectedDeviceConfigHashes?: Record<string, string>;
}

export type SyncConflictResolution = 'keep_hub' | 'keep_device' | 'adopt_device' | 'dismiss';

export interface SyncConflict {
  id: string;
  ownerId: string;
  planId: string;
  deviceId: string;
  targetKey: string;
  runtimeIds: string[];
  kind: SyncAssetKind;
  key: string;
  filePath: string;
  reason: SyncConflictReason;
  status: 'open' | 'resolved';
  hubRevision: number;
  hubHash?: string | null;
  hubPayload?: SyncAssetPayload | null;
  localHash?: string | null;
  localPayload?: SyncAssetPayload | null;
  conflictCopyPath?: string;
  createdAt: string;
  resolvedAt?: string;
  resolution?: SyncConflictResolution;
}

export interface SyncSnapshot {
  id: string;
  ownerId: string;
  planId: string;
  deviceId: string;
  targetKey: string;
  filePath: string;
  kind: string;
  summary: string;
  rolledBackAt?: string;
  createdAt: string;
}

export interface GitBackupConfig {
  ownerId: string;
  enabled: boolean;
  remoteUrl: string;
  branch: string;
  autoBackup: boolean;
  lastRunAt?: string;
  lastStatus?: 'ok' | 'noop' | 'failed';
  lastCommit?: string;
  lastError?: string;
  updatedAt: string;
}

export interface SyncDeviceState {
  deviceId: string;
  ownerId: string;
  name?: string;
  os?: SyncDeviceOs;
  enabled?: boolean;
  deviceTags: string[];
  lastScanAt?: string;
  lastSyncAt?: string;
  lastPlanId?: string;
  lastStatus?: string;
  lastError?: string;
  targetsCount?: number;
  unsupportedSources?: UnsupportedSourceInfo[];
}

export interface SyncPluginOptions {
  homeDir?: string;
  os?: SyncDeviceOs;
  env?: NodeJS.ProcessEnv;
  deviceTags?: readonly string[];
  /** Optional test hook to override runtime env-var reference capability by runtime ID. */
  runtimeEnvRefCapabilities?: Readonly<Record<string, boolean>>;
}

export const assetScopeSchema = z.strictObject({
  os: z.array(z.enum(syncDeviceOsList)).max(3).optional(),
  deviceTags: z.array(z.string().regex(deviceTagPattern)).max(syncLimits.maxTags).optional(),
  runtimeIds: z.array(z.string().min(1).max(64)).max(syncLimits.maxRuntimes).optional(),
});

export const memoryPayloadSchema = z.strictObject({
  title: z.string().max(syncLimits.titleChars).optional(),
  content: z.string().max(syncLimits.contentChars),
});

export const rulePayloadSchema = z.strictObject({
  title: z.string().max(syncLimits.titleChars).optional(),
  content: z.string().max(syncLimits.contentChars),
});

export const skillFileSchema = z.strictObject({
  path: z.string().min(1).max(syncLimits.skillFilePathChars),
  content: z.string().max(syncLimits.contentChars),
});

export const skillPayloadSchema = z
  .strictObject({
    description: z.string().max(500).optional(),
    files: z.array(skillFileSchema).min(1).max(syncLimits.skillFiles),
  })
  .refine((value) => value.files.some((f) => f.path === 'SKILL.md'), {
    message: 'Skill payload must include SKILL.md',
  });

export const mcpStdioPayloadSchema = z.strictObject({
  transport: z.literal('stdio'),
  command: z.string().min(1).max(1024),
  args: z.array(z.string().max(2048)).max(128).optional(),
  cwd: z.string().min(1).max(1024).optional(),
  env: z.record(z.string().min(1).max(128), z.string().max(2048)).optional(),
  enabled: z.boolean().optional(),
});

export const mcpHttpPayloadSchema = z.strictObject({
  transport: z.enum(['http', 'sse']),
  url: z.string().min(1).max(2048),
  headers: z.record(z.string().min(1).max(128), z.string().max(2048)).optional(),
  bearerTokenEnvVar: z.string().regex(envVarNamePattern).optional(),
  enabled: z.boolean().optional(),
});

export const mcpPayloadSchema = z.discriminatedUnion('transport', [
  mcpStdioPayloadSchema,
  mcpHttpPayloadSchema,
]);

export function parseAssetPayload(kind: SyncAssetKind, raw: unknown): SyncAssetPayload {
  switch (kind) {
    case 'memory':
      return memoryPayloadSchema.parse(raw);
    case 'rule':
      return rulePayloadSchema.parse(raw);
    case 'skill':
      return skillPayloadSchema.parse(raw);
    case 'mcp':
      return mcpPayloadSchema.parse(raw);
  }
}

export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

export function sha256(text: string | Buffer): string {
  return createHash('sha256').update(text).digest('hex');
}

export function assetCompositeKey(kind: SyncAssetKind, key: string): string {
  return `${kind}:${key}`;
}

function sortRecord(record?: Record<string, string>): Record<string, string> | undefined {
  if (!record) return undefined;
  const entries = Object.entries(record).sort(([a], [b]) => a.localeCompare(b));
  return entries.length ? Object.fromEntries(entries) : undefined;
}

export function canonicalizePayload(
  kind: SyncAssetKind,
  payload: SyncAssetPayload,
): SyncAssetPayload {
  switch (kind) {
    case 'memory':
    case 'rule': {
      const p = payload as MemoryPayload | RulePayload;
      const content = normalizeLineEndings(p.content).trimEnd();
      return {
        ...(p.title?.trim() ? { title: p.title.trim() } : {}),
        content,
      };
    }
    case 'skill': {
      const p = payload as SkillPayload;
      const files = [...p.files]
        .map((f) => ({
          path: f.path,
          content: normalizeLineEndings(f.content),
        }))
        .sort((a, b) => a.path.localeCompare(b.path));
      return {
        ...(p.description?.trim() ? { description: p.description.trim() } : {}),
        files,
      };
    }
    case 'mcp': {
      const p = payload as McpPayload;
      if (p.transport === 'stdio') {
        const env = sortRecord(p.env);
        return {
          transport: 'stdio',
          command: p.command.trim(),
          ...(p.args && p.args.length > 0 ? { args: [...p.args] } : {}),
          ...(p.cwd?.trim() ? { cwd: p.cwd.trim() } : {}),
          ...(env ? { env } : {}),
          ...(p.enabled === false ? { enabled: false } : {}),
        };
      }
      let bearerTokenEnvVar = p.bearerTokenEnvVar;
      const rawHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(p.headers ?? {})) {
        if (k.toLowerCase() === 'authorization') {
          const bearerMatch = /^Bearer\s+\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(v.trim());
          if (bearerMatch) {
            bearerTokenEnvVar = bearerTokenEnvVar ?? bearerMatch[1];
            continue;
          }
        }
        rawHeaders[k] = v;
      }
      const headers = sortRecord(rawHeaders);
      return {
        transport: p.transport,
        url: p.url.trim(),
        ...(headers ? { headers } : {}),
        ...(bearerTokenEnvVar ? { bearerTokenEnvVar } : {}),
        ...(p.enabled === false ? { enabled: false } : {}),
      };
    }
  }
}

export function hashPayload(kind: SyncAssetKind, payload: SyncAssetPayload): string {
  const canonical = canonicalizePayload(kind, payload);
  return sha256(JSON.stringify({ kind, payload: canonical }));
}

export function normalizeScope(scope?: AssetScope): AssetScope {
  if (!scope) return {};
  const os = scope.os ? [...new Set(scope.os)].sort() : undefined;
  const deviceTags = scope.deviceTags
    ? [...new Set(scope.deviceTags.map((t) => t.trim()).filter(Boolean))].sort()
    : undefined;
  const runtimeIds = scope.runtimeIds
    ? [...new Set(scope.runtimeIds.map((r) => r.trim()).filter(Boolean))].sort()
    : undefined;
  return {
    ...(os?.length ? { os } : {}),
    ...(deviceTags?.length ? { deviceTags } : {}),
    ...(runtimeIds?.length ? { runtimeIds } : {}),
  };
}
