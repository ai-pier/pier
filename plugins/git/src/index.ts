import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { pluginProtocolVersion, type PierPlugin } from '@ai-pier/core/plugin';
import { registerCli } from './cli.ts';
import type { GitPluginOptions } from './model.ts';
import { registerGitNode } from './node.ts';
import { registerGitServer } from './server.ts';

export * from './model.ts';
export * from './client.ts';
export * from './tools.ts';
export {
  normalizeRepoRelativePath,
  runGitCommit,
  runGitDiff,
  runGitLog,
  runGitStage,
  runGitStatus,
  runGitUnstage,
} from './git-exec.ts';
export { registerGitNode } from './node.ts';
export { registerGitServer } from './server.ts';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  version: string;
  pierWeb: string;
};
const webRoot = new URL(manifest.pierWeb, import.meta.url);
const readSkillBody = () => readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8');

const gitSkillSummary = [
  '## Cross-Device Git Diff Review (`@ai-pier/plugin-git`)',
  '',
  '- Inspect session repositories across local Hub and remote devices with `pier git status <sessionId>`, `pier git diff <sessionId> [file]`, and `pier git log <sessionId> --limit 10` (or read-only MCP tools `git_status`, `git_diff`, `git_log`).',
  '- Read the standalone `pier-git` skill for full options, truncation guards, and Composer review workflow.',
].join('\n');

export function createGitPlugin(options: GitPluginOptions = {}): PierPlugin {
  return {
    protocolVersion: pluginProtocolVersion,
    id: 'git',
    name: 'Cross-Device Git Diff Review',
    description:
      'Cross-device Git status, unified diff review with Composer draft comments, staging, local commits, lazy CLI, and read-only MCP tools.',
    version: manifest.version,
    cli: registerCli,
    skill: readSkillBody,
    skillSummary: gitSkillSummary,
    skills: [
      {
        name: 'pier-git',
        description:
          'Inspect cross-device Git status, unified diffs, and commit history for AI Pier sessions via pier git CLI and read-only MCP tools.',
        body: readSkillBody,
      },
    ],
    web: {
      entryFile: fileURLToPath(new URL('entry.js', webRoot)),
      cssFile: fileURLToPath(new URL('style.css', webRoot)),
    },
    node(host) {
      registerGitNode(host, options);
    },
    server(host) {
      registerGitServer(host, options);
    },
  };
}

export const gitPlugin = createGitPlugin();
export default gitPlugin;
