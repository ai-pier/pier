import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  pluginProtocolVersion,
  type PierPlugin,
  type PierPluginSkillBundle,
} from '@ai-pier/core/plugin';
import { registerCli } from './cli.ts';
import type { CronPluginOptions } from './model.ts';
import { registerCronServer } from './server.ts';
import { createCronScheduleOverviewProvider } from './schedule-overview-provider.ts';

export * from './model.ts';
export * from './retry-policy.ts';
export * from './schedule.ts';
export * from './client.ts';
export { CronStore, cronDatabaseFile, resolveCronDataDir } from './store.ts';
export { PostgresCronStore } from './store-postgres.ts';
export type { CronStoreLike, RebindSessionJobsInput, ReboundCronJob } from './store-types.ts';
export { CronEngine, type CronEngineDiagnostics } from './engine.ts';
export {
  MATTERS_HANDOVER_EVENT_TYPE,
  MATTERS_HANDOVER_PLUGIN_ID,
  coordinatorHandoverPayloadSchema,
  parseCoordinatorHandoverEvent,
  registerCronHandoverRebind,
  type CoordinatorHandoverPayload,
  type CronHandoverRebindHandle,
  type HandoverEventParseResult,
  type ParsedHandoverEvent,
} from './handover-rebind.ts';
export { registerCronServer } from './server.ts';
export { createCronScheduleOverviewProvider } from './schedule-overview-provider.ts';
export { cronTools } from './tools.ts';
export { registerCli } from './cli.ts';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  version: string;
  pierWeb: string;
};
const webRoot = new URL(manifest.pierWeb, import.meta.url);
const standaloneSkillPath = new URL('../skills/pier-cron/SKILL.md', import.meta.url);

function stripFrontmatter(markdown: string): string {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n*/.exec(markdown);
  return match ? markdown.slice(match[0].length) : markdown;
}

function readStandaloneSkillBody(): string {
  return stripFrontmatter(readFileSync(standaloneSkillPath, 'utf8')).trim();
}

export const cronSkillSummary = [
  '## Scheduled Automations (`@ai-pier/plugin-cron`)',
  '',
  'Schedule recurring 5-field Cron jobs and one-shot timers (`pier cron list|show|add|update|pause|resume|run|history|remove`, MCP tools `cron_list`/`cron_upsert`/`cron_toggle`/`cron_run`/`cron_history`/`cron_remove`).',
  'Read standalone skill `pier-cron` for cron syntax, flags, and safety rules.',
].join('\n');

export const cronSkillBundles: readonly PierPluginSkillBundle[] = [
  {
    name: 'pier-cron',
    description:
      'Schedule recurring 5-field Cron jobs and one-shot timers in AI Pier to wake existing sessions or spawn new sessions safely.',
    body: readStandaloneSkillBody,
  },
];

export function createCronPlugin(options: CronPluginOptions = {}): PierPlugin {
  return {
    protocolVersion: pluginProtocolVersion,
    id: 'cron',
    name: 'Scheduled Automations (Cron)',
    description:
      'Zero-dependency 5-field Cron & one-shot task scheduler with private SQLite persistence, reentrancy lock, safe session dispatch, CLI, MCP tools, progressive skill, and WorkspaceView UI.',
    version: manifest.version,
    cli: registerCli,
    skill: readStandaloneSkillBody,
    skillSummary: cronSkillSummary,
    skills: cronSkillBundles,
    web: {
      entryFile: fileURLToPath(new URL('entry.js', webRoot)),
      cssFile: fileURLToPath(new URL('style.css', webRoot)),
    },
    async server(host) {
      const handle = await registerCronServer(host, options);
      host.registerScheduleOverviewProvider?.(
        createCronScheduleOverviewProvider(host, handle.store),
      );
      return handle;
    },
  };
}

export const cronPlugin = createCronPlugin();
export default cronPlugin;
