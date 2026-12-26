import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  pluginProtocolVersion,
  type PierPlugin,
  type PierPluginSkillBundle,
} from '@ai-pier/core/plugin';
import { registerCli } from './cli.ts';
import type { EvalPluginOptions } from './model.ts';
import { registerEvalServer } from './server.ts';

export * from './model.ts';
export * from './provider-discovery.ts';
export * from './sandbox-isolation.ts';
export * from './safety-controller.ts';
export * from './transport.ts';
export * from './report.ts';
export * from './client.ts';
export * from './scenarios/types.ts';
export * from './scenarios/registry.ts';
export * from './workers/types.ts';
export * from './workers/worker-runner.ts';
export { EvalStore, evalDatabaseFile, resolveEvalDataDir } from './store-sqlite.ts';
export { EvalEngine } from './engine.ts';
export { registerEvalServer } from './server.ts';
export { evalTools } from './tools.ts';
export { registerCli } from './cli.ts';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  version: string;
  pierWeb: string;
};
const webRoot = new URL(manifest.pierWeb, import.meta.url);
const standaloneSkillPath = new URL('../skills/pier-eval/SKILL.md', import.meta.url);

function stripFrontmatter(markdown: string): string {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n*/.exec(markdown);
  return match ? markdown.slice(match[0].length) : markdown;
}

function readStandaloneSkillBody(): string {
  return stripFrontmatter(readFileSync(standaloneSkillPath, 'utf8')).trim();
}

export const evalSkillSummary = [
  '## Model Evaluation Workbench (`@ai-pier/plugin-eval`)',
  '',
  'Benchmark coordinator (15 scenarios: N1-N5, S1-S7, C1-C3) and worker (W1-W4 sandboxes) models with Quick/Standard/Full presets (`pier eval presets|subjects|run|list|show|report|cancel|apply`, MCP tools `eval_presets`/`eval_runs_list`/`eval_run_get`/`eval_run_start`/`eval_run_cancel`/`eval_apply_profiles`).',
  'Read standalone skill `pier-eval` for safety guardrails, pricing catalogs, and two-tier dispatchProfiles recommendations.',
].join('\n');

export const evalSkillBundles: readonly PierPluginSkillBundle[] = [
  {
    name: 'pier-eval',
    description:
      'Run AI Pier coordinator & worker model evaluations (15 scenarios + W1-W4 code sandboxes), compare Cost-Efficient vs High-Performance tiers, and apply dispatchProfiles safely.',
    body: readStandaloneSkillBody,
  },
];

export function createEvalPlugin(options: EvalPluginOptions = {}): PierPlugin {
  return {
    protocolVersion: pluginProtocolVersion,
    id: 'eval',
    name: 'Model Eval',
    description:
      'Coordinator & worker model benchmark workbench with 15-scenario state machine, W1-W4 isolated code sandboxes, SQLite ledger, safety guardrails, dual-tier reports, and explicit dispatchProfiles apply.',
    version: manifest.version,
    scope: 'hub-only',
    cli: registerCli,
    skill: readStandaloneSkillBody,
    skillSummary: evalSkillSummary,
    skills: evalSkillBundles,
    web: {
      entryFile: fileURLToPath(new URL('entry.js', webRoot)),
      cssFile: fileURLToPath(new URL('style.css', webRoot)),
    },
    server(host) {
      return registerEvalServer(host, options);
    },
  };
}

export const evalPlugin = createEvalPlugin();
export default evalPlugin;
