import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { pluginProtocolVersion, type PierPlugin } from '@ai-pier/core/plugin';
import { registerCli } from './cli.ts';
import type { TerminalPluginOptions } from './model.ts';
import { registerTerminalNode } from './node.ts';
import { registerTerminalServer } from './server.ts';

export * from './model.ts';
export * from './client.ts';
export {
  detectTerminalBackend,
  listAvailableShells,
  resolveShell,
  spawnPortablePty,
  type PtyProcess,
} from './pty.ts';
export { NodeTerminalManager, registerTerminalNode } from './node.ts';
export { TerminalManager, registerTerminalServer } from './server.ts';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  version: string;
  pierWeb: string;
};
const webRoot = new URL(manifest.pierWeb, import.meta.url);

export function createTerminalPlugin(options: TerminalPluginOptions = {}): PierPlugin {
  return {
    protocolVersion: pluginProtocolVersion,
    id: 'terminal',
    name: 'Interactive Remote Terminal',
    description:
      'Cross-device interactive PTY terminal (PierPlugin.node + openDeviceStream + WebSocket + xterm.js) in PierSidePane with multi-tenant ACL.',
    version: manifest.version,
    cli: registerCli,
    skill: () => readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8'),
    web: {
      entryFile: fileURLToPath(new URL('entry.js', webRoot)),
      cssFile: fileURLToPath(new URL('style.css', webRoot)),
    },
    node(host) {
      return registerTerminalNode(host, options);
    },
    server(host) {
      return registerTerminalServer(host, options);
    },
  };
}

export const terminalPlugin = createTerminalPlugin();
export default terminalPlugin;
