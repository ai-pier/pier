import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { pluginProtocolVersion, type PierPlugin } from '@ai-pier/core/plugin';
import { registerCli } from './cli.ts';
import type { UsagePluginOptions } from './model.ts';
import { registerUsageServer } from './server.ts';

export * from './model.ts';
export * from './client.ts';
export * from './attribution.ts';
export * from './export-format.ts';
export { UsageStore, resolveTimeRange, startOfLocalDayMs, type ScanWatermark } from './store.ts';
export { UsageCollector } from './collector.ts';
export { parseClaudeFileIncremental } from './parsers/claude.ts';
export { parseCodexFileIncremental } from './parsers/codex.ts';
export { parseAgyFileIncremental, readAgyConversationMetadata } from './parsers/agy.ts';
export { streamLinesIncremental } from './parsers/stream-lines.ts';
export { registerUsageServer } from './server.ts';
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
      'Exact incremental multi-channel token usage analytics across Claude Code, Codex, Agy CLI & Agy App with private SQLite rollups, multi-tenant ACL, CLI, MCP, and React/Vue dashboards.',
    version: manifest.version,
    cli: registerCli,
    skill: () => readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8'),
    web: {
      entryFile: fileURLToPath(new URL('entry.js', webRoot)),
      cssFile: fileURLToPath(new URL('style.css', webRoot)),
    },
    server(host) {
      return registerUsageServer(host, options);
    },
  };
}

export const usagePlugin = createUsagePlugin();
export default usagePlugin;
