import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  pluginProtocolVersion,
  type PierPlugin,
  type PierPluginSkillBundle,
} from '@ai-pier/core/plugin';
import { registerCli } from './cli.ts';
import type { StandbyPluginOptions } from './model.ts';
import { registerStandbyServer } from './server.ts';

export * from './model.ts';
export * from './recipe-links.ts';
export * from './candidates.ts';
export * from './client.ts';
export { SqliteStandbyStore, resolveStandbyDataDir, standbyDatabaseFile } from './store-sqlite.ts';
export { PostgresStandbyStore } from './store-postgres.ts';
export type {
  StandbyStoreLike,
  ListDutiesFilter,
  ListSwitchingDutiesOptions,
  UpdateDutyPatch,
  ClaimDutySwitchPatch,
  StandaloneRedirectWrite,
  WorkerStandbyExpected,
  CompareAndSetWorkerStandbyResult,
} from './store-types.ts';
export { StandbyEngine } from './engine.ts';
export {
  executeStandbyHandover,
  classifyTarget,
  type ClassifiedStandbyTarget,
} from './engine-handover.ts';
export {
  assertStandbyTrustDomain,
  evaluateStandbyTrustDomain,
  type StandbyTrustCheckInput,
  type StandbyTrustCheckResult,
} from './engine-context.ts';
export { recoverPendingSwitches, type RecoverPendingSwitchesResult } from './engine-recovery.ts';
export { registerStandbyServer } from './server.ts';
export { standbyTools } from './tools.ts';
export { registerCli } from './cli.ts';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  version: string;
  pierWeb: string;
};
const webRoot = new URL(manifest.pierWeb, import.meta.url);
const standaloneSkillPath = new URL('../SKILL.md', import.meta.url);

function stripFrontmatter(markdown: string): string {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n*/.exec(markdown);
  return match ? markdown.slice(match[0].length) : markdown;
}

function readStandaloneSkillBody(): string {
  return stripFrontmatter(readFileSync(standaloneSkillPath, 'utf8')).trim();
}

export const standbySkillSummary = [
  '## Auto Standby (`@ai-pier/plugin-standby`)',
  '',
  'Automatically fail over to ordered backup channels when quota is exhausted and return cleanly after recovery (`pier standby status|policy|candidates|switch|return`, MCP tools `standby_status`/`standby_switch`/`standby_return`).',
  'Read standalone skill `pier-standby` for policy rules and channel handover controls.',
].join('\n');

export const standbySkillBundles: readonly PierPluginSkillBundle[] = [
  {
    name: 'pier-standby',
    description:
      'Operate AI Pier Auto Standby & Backup Channels (priority pool, failover status, manual switch, and return to origin).',
    body: readStandaloneSkillBody,
  },
];

export function createStandbyPlugin(options: StandbyPluginOptions = {}): PierPlugin {
  return {
    protocolVersion: pluginProtocolVersion,
    id: 'standby',
    name: 'Auto Standby',
    description:
      'Automatic standby failover to ordered backup channels on quota exhaustion with fail-closed trust-domain protection and one-click recovery return.',
    version: manifest.version,
    scope: 'hub-only',
    cli: registerCli,
    skill: readStandaloneSkillBody,
    skillSummary: standbySkillSummary,
    skills: standbySkillBundles,
    web: {
      entryFile: fileURLToPath(new URL('entry.js', webRoot)),
      cssFile: fileURLToPath(new URL('style.css', webRoot)),
    },
    server(host) {
      return registerStandbyServer(host, options);
    },
  };
}

export const standbyPlugin = createStandbyPlugin();
export default standbyPlugin;
