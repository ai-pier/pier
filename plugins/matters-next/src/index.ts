import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { pluginProtocolVersion, type PierPlugin } from '@ai-pier/core/plugin';
import { registerCli } from './cli.ts';
import { registerMattersServer } from './server.ts';
import { matterTools } from './tools.ts';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const webRoot = new URL(manifest.pierWeb, import.meta.url);

export function createMattersNextPlugin(options: { worktreeBase?: string } = {}): PierPlugin {
  return {
    protocolVersion: pluginProtocolVersion,
    id: 'matters-next',
    name: 'Matters Next',
    description: 'Group sessions, share memory and review delegated work with explicit decisions.',
    version: manifest.version,
    conflicts: ['matters'],
    exclusiveCapabilities: ['session-grouping'],
    cli: registerCli,
    skill: () => readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8'),
    web: {
      entryFile: fileURLToPath(new URL('entry.js', webRoot)),
      cssFile: fileURLToPath(new URL('style.css', webRoot)),
    },
    server(host) {
      for (const tool of matterTools) host.registerAgentTool(tool);
      return registerMattersServer(host, options);
    },
  };
}

export * from './cold-start.ts';
export { matterLimits } from './schemas.ts';
export { matterTools };
export const mattersNextPlugin = createMattersNextPlugin();
export default mattersNextPlugin;
