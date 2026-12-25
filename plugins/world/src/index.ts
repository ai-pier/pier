import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { pluginProtocolVersion, type PierPlugin } from '@ai-pier/core/plugin';
import { registerCli } from './cli.ts';
import type { WorldPluginOptions } from './model.ts';
import { registerWorldServer } from './server.ts';

export * from './model.ts';
export * from './capabilities.ts';
export * from './character-identity.ts';
export * from './lead-duty.ts';
export * from './work-phase.ts';
export * from './client.ts';
export { WorldStore, resolveWorldDataDir, worldDatabaseFile } from './store-sqlite.ts';
export { WorldEngine } from './world-engine.ts';
export { registerWorldServer } from './server.ts';
export { worldTools } from './tools.ts';
export { registerCli } from './cli.ts';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  version: string;
  pierWeb: string;
};
const webRoot = new URL(manifest.pierWeb, import.meta.url);

export function createWorldPlugin(options: WorldPluginOptions = {}): PierPlugin {
  return {
    protocolVersion: pluginProtocolVersion,
    id: 'world',
    name: 'Pier World',
    description:
      'Gamified 2.5D pixel simulation turning AI Pier workspaces into a living Cyber Foundry or Sunny Cafe & Farm with zero-idle Canvas 2D rendering, SQLite saves, and shareable daily reports.',
    version: manifest.version,
    scope: 'hub-only',
    cli: registerCli,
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
