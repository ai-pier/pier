import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { pluginProtocolVersion, type PierPlugin } from '@ai-pier/core/plugin';
import { registerCli } from './cli.ts';
import { registerSyncDevice } from './device.ts';
import { syncPluginId, type SyncPluginOptions } from './model.ts';
import { registerSyncServer } from './server.ts';

export {
  assetCompositeKey,
  canonicalizePayload,
  deviceTagPattern,
  envVarNamePattern,
  envVarRefPattern,
  hashPayload,
  normalizeLineEndings,
  normalizeScope,
  parseAssetPayload,
  sha256,
  syncAssetKeyPattern,
  syncAssetKinds,
  syncDeviceOsList,
  syncLimits,
  syncPluginId,
  type AssetScope,
  type DeviceBaseline,
  type DeviceLocalOverlay,
  type DeviceScanResult,
  type DeviceScannedItem,
  type DeviceTargetDescriptor,
  type GitBackupConfig,
  type McpHttpPayload,
  type McpPayload,
  type McpStdioPayload,
  type MemoryPayload,
  type RulePayload,
  type SkillFile,
  type SkillPayload,
  type SyncActionType,
  type SyncAsset,
  type SyncAssetKind,
  type SyncAssetPayload,
  type SyncAssetRevision,
  type SyncConflict,
  type SyncConflictReason,
  type SyncConflictResolution,
  type SyncDeviceOs,
  type SyncDeviceState,
  type SyncPlan,
  type SyncPlanDeviceReport,
  type SyncPlanItem,
  type SyncPlanSummary,
  type SyncPluginOptions,
  type SyncSnapshot,
  type TargetFormat,
  type UnsupportedSourceInfo,
} from './model.ts';
export * from './security.ts';
export * from './store.ts';
export * from './merge.ts';
export * from './git.ts';
export * from './client.ts';
export * from './device.ts';
export * from './server.ts';
export * from './tools.ts';
export * from './writers/index.ts';
export * from './writers/markdown.ts';
export * from './writers/json.ts';
export * from './writers/toml.ts';
export * from './writers/skills.ts';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  version: string;
  pierWeb: string;
};
const webRoot = new URL(manifest.pierWeb, import.meta.url);

export function createSyncPlugin(options: SyncPluginOptions = {}): PierPlugin {
  return {
    protocolVersion: pluginProtocolVersion,
    id: syncPluginId,
    name: 'Cross-Device Sync',
    description:
      'Hub-centric bidirectional sync for memories, skills, rules, and typed MCP servers with 3-way merge, dry-run plans, zero-pollution surgical writers, lossless rollback, and optional private Git backup.',
    version: manifest.version,
    cli: registerCli,
    skill: () => readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8'),
    web: {
      entryFile: fileURLToPath(new URL('entry.js', webRoot)),
      cssFile: fileURLToPath(new URL('style.css', webRoot)),
    },
    server(host) {
      return registerSyncServer(host, options);
    },
    node(host) {
      return registerSyncDevice(host, options);
    },
  };
}

export const syncPlugin = createSyncPlugin();
export default syncPlugin;
