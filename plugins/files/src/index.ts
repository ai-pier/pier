import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { pluginProtocolVersion, type PierPlugin } from '@ai-pier/core/plugin';
import { registerCli } from './cli.ts';
import type { FilesPluginOptions } from './model.ts';
import { registerFilesNode } from './node.ts';
import { registerFilesServer } from './server.ts';

export * from './model.ts';
export * from './client.ts';
export {
  SafeFsExecutor,
  isBinaryBuffer,
  isPathInside,
  type FsExecutorOptions,
} from './fs-executor.ts';
export { registerFilesNode } from './node.ts';
export { registerFilesServer } from './server.ts';
export { filesTools } from './tools.ts';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  version: string;
  pierWeb: string;
};
const webRoot = new URL(manifest.pierWeb, import.meta.url);
const readSkillMarkdown = () => readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8');

const filesSkillSummary =
  '## Workspace Files (`@ai-pier/plugin-files`)\nUse `pier files tree <sessionId>`, `pier files read <sessionId> <relPath>`, and `pier files search <sessionId> <query>` (or read-only MCP tools `files_tree`, `files_read`, `files_search`) to inspect sandboxed local and remote session workspaces. See the standalone `ai-pier-files` skill for full details.';

export function createFilesPlugin(options: FilesPluginOptions = {}): PierPlugin {
  return {
    protocolVersion: pluginProtocolVersion,
    id: 'files',
    name: 'Cross-Device Workspace Files',
    description:
      'Secure cross-device workspace file explorer and text editor in workbench.sidePane with isomorphic node() RPC, realpath sandboxing, optimistic locking, CLI, and read-only MCP.',
    version: manifest.version,
    cli: registerCli,
    skill: readSkillMarkdown,
    skillSummary: filesSkillSummary,
    skills: [
      {
        name: 'ai-pier-files',
        description:
          'Browse, search, and read sandboxed local or remote AI Pier session workspace files via `pier files` CLI and read-only MCP tools.',
        body: readSkillMarkdown,
      },
    ],
    web: {
      entryFile: fileURLToPath(new URL('entry.js', webRoot)),
      cssFile: fileURLToPath(new URL('style.css', webRoot)),
    },
    node(host) {
      registerFilesNode(host, options);
    },
    server(host) {
      registerFilesServer(host, options);
    },
  };
}

export const filesPlugin = createFilesPlugin();
export default filesPlugin;
