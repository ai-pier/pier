import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { PierPluginSkillBundle } from '@ai-pier/core/plugin';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  version: string;
  pierWeb: string;
};
const webRoot = new URL(manifest.pierWeb, import.meta.url);
const standaloneSkillPath = new URL('../skills/pier-matters/SKILL.md', import.meta.url);

export const mattersPluginVersion = manifest.version;
export const mattersWebAssets = {
  entryFile: fileURLToPath(new URL('entry.js', webRoot)),
  cssFile: fileURLToPath(new URL('style.css', webRoot)),
};

function stripFrontmatter(markdown: string): string {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n*/.exec(markdown);
  return match ? markdown.slice(match[0].length) : markdown;
}

export function parseSkillFrontmatterDescription(markdown: string): string {
  const header = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown)?.[1];
  const raw = header?.match(/^description:\s*(.+)$/m)?.[1]?.trim();
  if (!raw) {
    throw new Error('Missing frontmatter description in skills/pier-matters/SKILL.md');
  }
  if (raw.startsWith('"')) {
    const match = /^("(?:[^"\\]|\\.)*")(?:\s+#.*)?$/.exec(raw);
    if (!match) {
      throw new Error('Invalid double-quoted frontmatter description');
    }
    return JSON.parse(match[1]!) as string;
  }
  if (raw.startsWith("'")) {
    const match = /^'((?:[^']|'')*)'(?:\s+#.*)?$/.exec(raw);
    if (!match) {
      throw new Error('Invalid single-quoted frontmatter description');
    }
    return match[1]!.replace(/''/g, "'");
  }
  const unquoted = raw.replace(/\s+#.*$/, '').trim();
  if (!unquoted) {
    throw new Error('Missing frontmatter description in skills/pier-matters/SKILL.md');
  }
  return unquoted;
}

export function readStandaloneSkillBody(): string {
  return stripFrontmatter(readFileSync(standaloneSkillPath, 'utf8')).trim();
}

export const mattersSkillDescription = parseSkillFrontmatterDescription(
  readFileSync(standaloneSkillPath, 'utf8'),
);

export const mattersSkillSummary = [
  '## Recursive Matters, Shared Memory & Multi-Coordinator Delegation (`@ai-pier/plugin-matters`)',
  '',
  'Group related sessions into nested Matters with inherited shared memory, coordinator roles, isolated worktree dispatches, structured receipts, and atomic handover (`pier matter start|list|show|create|assign|dispatch|note|memory|delegations|handover`, MCP tools `matters_list`/`matter_bootstrap`/`matter_context`/`matter_dispatch`/`matter_memory_upsert`/`matter_handover`).',
  'Read standalone skill `pier-matters` immediately whenever the user asks to start a matter, act as coordinator/lead, dispatch parallel child sessions, manage shared matter memory, or hand over a coordinator.',
].join('\n');

export const mattersSkillBundles: readonly PierPluginSkillBundle[] = [
  {
    name: 'pier-matters',
    description: mattersSkillDescription,
    body: readStandaloneSkillBody,
  },
];
