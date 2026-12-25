import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  pluginProtocolVersion,
  type PierPlugin,
  type PierPluginSkillBundle,
} from '@ai-pier/core/plugin';
import { registerCli } from './cli.ts';
import type { WorldPluginOptions } from './model.ts';
import { registerWorldServer } from './server.ts';

export * from './model.ts';
export * from './capabilities.ts';
export * from './character-identity.ts';
export * from './lead-duty.ts';
export * from './work-phase.ts';
export * from './client.ts';
export {
  WORLD_MAX_BUILDING_GROWTH_PER_OWNER,
  WORLD_MAX_LAYOUTS_PER_OWNER,
  WORLD_MAX_SESSION_READS_PER_OWNER,
  WorldStore,
  resolveWorldDataDir,
  worldDatabaseFile,
} from './store-sqlite.ts';
export { WorldEngine } from './world-engine.ts';
export { registerWorldServer } from './server.ts';
export { worldTools } from './tools.ts';
export { registerCli } from './cli.ts';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  version: string;
  pierWeb: string;
};
const webRoot = new URL(manifest.pierWeb, import.meta.url);
const standaloneSkillPath = new URL('../skills/pier-world/SKILL.md', import.meta.url);

function stripFrontmatter(markdown: string): string {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n*/.exec(markdown);
  return match ? markdown.slice(match[0].length) : markdown;
}

function readStandaloneSkillBody(): string {
  return stripFrontmatter(readFileSync(standaloneSkillPath, 'utf8')).trim();
}

export const worldSkillSummary = [
  '## Pier World (`@ai-pier/plugin-world`)',
  '',
  'Gamified 2.5D pixel simulation turning AI Pier workspaces into a Cyber Foundry (`cyber`), Sunny Cafe & Farm (`farm`), or Ocean Ark (`raft`) (`pier world status`, `pier world skin <cyber|farm|raft>`, MCP tool `world_status`).',
  'Read standalone skill `pier-world` for skins, commands, and read-only status inspection.',
].join('\n');

export const worldSkillBundles: readonly PierPluginSkillBundle[] = [
  {
    name: 'pier-world',
    description:
      'Inspect Pier World level/stats and switch between Cyber Foundry, Sunny Cafe & Farm, and Ocean Ark skins.',
    body: readStandaloneSkillBody,
  },
];

export function createWorldPlugin(options: WorldPluginOptions = {}): PierPlugin {
  return {
    protocolVersion: pluginProtocolVersion,
    id: 'world',
    name: 'Pier World',
    description:
      'Gamified 2.5D pixel simulation turning AI Pier workspaces into a living Cyber Foundry, Sunny Cafe & Farm, or Ocean Ark with zero-idle Canvas 2D rendering, SQLite saves, and shareable daily reports.',
    version: manifest.version,
    scope: 'hub-only',
    cli: registerCli,
    skill: readStandaloneSkillBody,
    skillSummary: worldSkillSummary,
    skills: worldSkillBundles,
    web: {
      entryFile: fileURLToPath(new URL('entry.js', webRoot)),
      cssFile: fileURLToPath(new URL('style.css', webRoot)),
    },
    server(host) {
      return registerWorldServer(host, options);
    },
  };
}

export const worldPlugin = createWorldPlugin();
export default worldPlugin;
