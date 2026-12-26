import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { pluginProtocolVersion, type PierPlugin } from '@ai-pier/core/plugin';
import { registerCli } from './cli.ts';
import type { UsagePluginOptions } from './model.ts';
import { registerUsageNode } from './node.ts';
import { registerUsageServer } from './server.ts';
import { createUsageOverviewProvider } from './usage-overview-provider.ts';

export * from './model.ts';
export * from './session-health.ts';
export * from './session-health-disk.ts';
export * from './client.ts';
export * from './attribution.ts';
export * from './export-format.ts';
export * from './quota-model.ts';
export * from './quota-client.ts';
export { formatQuotaOverviewText, formatQuotaSessionText, registerQuotaCli } from './quota-cli.ts';
export { QuotaFederation, deviceHasQuotaMethod } from './quota-federation.ts';
export { QuotaStore } from './quota-store.ts';
export { PostgresQuotaStore } from './quota-store-postgres.ts';
export {
  UsageStore,
  resolveTimeRange,
  startOfLocalDayMs,
  type QueryScopeOptions,
  type ScanWatermark,
  type StoredDeviceSyncState,
} from './store.ts';
export { PostgresUsageStore } from './store-postgres.ts';
export type {
  UsageDeltaQueryResult,
  UsageNodeStatusSnapshot,
  UsagePruneResult,
  UsageStoreLike,
} from './store-types.ts';
export { UsageCollector } from './collector.ts';
export { UsageNodeCollector, registerUsageNode } from './node.ts';
export {
  UsageFederationSync,
  deviceHasUsagePlugin,
  qualifyRemoteCallKey,
  qualifyRemoteSessionId,
} from './federation.ts';
export { parseClaudeFileIncremental } from './parsers/claude.ts';
export { parseCodexFileIncremental } from './parsers/codex.ts';
export { parseAgyFileIncremental, readAgyConversationMetadata } from './parsers/agy.ts';
export { streamLinesIncremental } from './parsers/stream-lines.ts';
export { registerUsageServer } from './server.ts';
export { createUsageOverviewProvider } from './usage-overview-provider.ts';
export { usageTools } from './tools.ts';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  version: string;
  pierWeb: string;
};
const webRoot = new URL(manifest.pierWeb, import.meta.url);

export function createUsagePlugin(options: UsagePluginOptions = {}): PierPlugin {
  return {
    protocolVersion: pluginProtocolVersion,
    id: 'usage',
    name: 'Multi-Channel Token Usage',
    description:
      'Exact incremental multi-device & multi-channel token usage analytics across Claude Code, Codex, Agy CLI & Agy App with federated node RPC sync, private SQLite rollups, multi-tenant ACL, CLI, MCP, and React/Vue dashboards.',
    version: manifest.version,
    cli: registerCli,
    skill: () => readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8'),
    web: {
      entryFile: fileURLToPath(new URL('entry.js', webRoot)),
      cssFile: fileURLToPath(new URL('style.css', webRoot)),
    },
    node(host) {
      return registerUsageNode(host, options);
    },
    async server(host) {
      const handle = await registerUsageServer(host, options);
      host.registerUsageOverviewProvider?.(
        createUsageOverviewProvider(host, handle.store, handle.collector),
      );
      return handle;
    },
  };
}

export const usagePlugin = createUsagePlugin();
export default usagePlugin;
