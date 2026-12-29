import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  pluginProtocolVersion,
  type PierPlugin,
  type PierPluginSkillBundle,
} from '@ai-pier/core/plugin';
import { registerCli } from './cli.ts';
import type { SuccessionPluginOptions } from './model.ts';
import { registerSuccessionServer } from './server.ts';

export * from './model.ts';
export * from './strategy.ts';
export * from './client.ts';
export { extractFallbackSessionHealth } from './health-fallback.ts';
export {
  SqliteSuccessionStore,
  resolveSuccessionDataDir,
  successionDatabaseFile,
} from './store-sqlite.ts';
export {
  hasUnsettledCreationFact,
  isManuallyResumableProposal,
  isResumableFailedProposal,
} from './store-helpers.ts';
export { PostgresSuccessionStore } from './store-postgres.ts';
export type { SuccessionStoreLike } from './store-types.ts';
export { SuccessionEngine } from './engine.ts';
export {
  DETERMINISTIC_FAILURE_BASE_BACKOFF_MS,
  DETERMINISTIC_FAILURE_CODES,
  MAX_FAILURE_BACKOFF_MS,
  TRANSIENT_FAILURE_BASE_BACKOFF_MS,
  evaluateSessionFailureBackoff,
  type FailureBackoffState,
} from './engine-backoff.ts';
export { registerSuccessionServer } from './server.ts';
export { successionTools } from './tools.ts';
export { registerCli } from './cli.ts';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  version: string;
  pierWeb: string;
};
const webRoot = new URL(manifest.pierWeb, import.meta.url);
const standaloneSkillPath = new URL('../skills/pier-succession/SKILL.md', import.meta.url);

function stripFrontmatter(markdown: string): string {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n*/.exec(markdown);
  return match ? markdown.slice(match[0].length) : markdown;
}

function readStandaloneSkillBody(): string {
  return stripFrontmatter(readFileSync(standaloneSkillPath, 'utf8')).trim();
}

export const successionSkillSummary = [
  '## Coordinator Auto-Succession (`@ai-pier/plugin-succession`)',
  '',
  'Automatically retire aging coordinator sessions and cut over to clean next-generation successors (`pier succession status|policy|run|snooze|history`, MCP tools `succession_status`/`succession_trigger`/`succession_snooze`).',
  'Read standalone skill `pier-succession` for thresholds, quiet-window gates, and controls.',
].join('\n');

export const successionSkillBundles: readonly PierPluginSkillBundle[] = [
  {
    name: 'pier-succession',
    description:
      'Manage automatic coordinator retirement and clean next-generation succession in AI Pier.',
    body: readStandaloneSkillBody,
  },
];

export function createSuccessionPlugin(options: SuccessionPluginOptions = {}): PierPlugin {
  return {
    protocolVersion: pluginProtocolVersion,
    id: 'succession',
    name: 'Coordinator Auto-Succession',
    description:
      '4-dimension coordinator health retirement, KV-cache quiet-window auto-cutover, pre-retirement distillation, and zero-leak verification.',
    version: manifest.version,
    cli: registerCli,
    skill: readStandaloneSkillBody,
    skillSummary: successionSkillSummary,
    skills: successionSkillBundles,
    web: {
      entryFile: fileURLToPath(new URL('entry.js', webRoot)),
      cssFile: fileURLToPath(new URL('style.css', webRoot)),
    },
    server(host) {
      return registerSuccessionServer(host, options);
    },
  };
}

export const successionPlugin = createSuccessionPlugin();
export default successionPlugin;
