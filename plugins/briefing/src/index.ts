import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import {
  pluginProtocolVersion,
  type PierPlugin,
  type PierPluginSkillBundle,
} from '@ai-pier/core/plugin';
import { registerCli } from './cli.ts';
import { registerBriefingRoutes } from './routes.ts';
import { BriefingService } from './service.ts';
import { PostgresBriefingStore } from './store-postgres.ts';
import { SqliteBriefingStore } from './store-sqlite.ts';
import type { BriefingStoreLike } from './store-schema.ts';
import { briefingTools } from './tools.ts';

export * from './model.ts';
export * from './cron-schedule.ts';
export * from './store-schema.ts';
export { SqliteBriefingStore } from './store-sqlite.ts';
export { PostgresBriefingStore } from './store-postgres.ts';
export {
  BriefingCollector,
  extractLastAssistantConclusion,
  DEFAULT_OWNER_ID,
} from './collector.ts';
export {
  BriefingDigestRunner,
  buildTriageBatchPrompt,
  parseTriageBatchPayload,
  type DigestRunResult,
  type DigestRunnerOptions,
} from './digest-runner.ts';
export {
  TriageQueueRunner,
  type TriageBatchExecutionContext,
  type TriageBatchExecutionResult,
} from './triage-queue.ts';
export { BriefingScheduler } from './scheduler.ts';
export { BriefingService, type BriefingServiceOptions } from './service.ts';
export { BriefingClient } from './client.ts';
export { briefingTools } from './tools.ts';

export interface BriefingPluginOptions {
  digestTimeoutMs?: number;
  onboardingBacklogMs?: number;
  listSessionsTimeoutMs?: number;
  now?: () => number;
}

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  version: string;
  pierWeb: string;
};
const webRoot = new URL(manifest.pierWeb, import.meta.url);
const skillPath = new URL('../SKILL.md', import.meta.url);

function readSkillBody(): string {
  const raw = readFileSync(skillPath, 'utf8');
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n*/.exec(raw);
  return (match ? raw.slice(match[0].length) : raw).trim();
}

export const briefingSkillSummary = [
  '## Coordinator Inbox & AI Triage (`@ai-pier/plugin-briefing`)',
  '',
  'Coordinator Inbox for matter lead replies with priority filter rules, persistent debounced/batched FIFO triage queue, AI coordinator sorting (action_needed / review / filtered / auto_handled), inline reply to original leads, and policy memory (`pier briefing status|list|reply|resolve|rules|flush|coordinator|memory|audits`, MCP tools `briefing_*`).',
].join('\n');

export const briefingSkillBundles: readonly PierPluginSkillBundle[] = [
  {
    name: 'pier-briefing',
    description:
      'Operate the AI Pier Coordinator Inbox & AI triage supervisor (lead-only capture, priority filter rules, persistent FIFO debounced/batched triage queue, inline reply, policy memory) via `pier briefing` CLI and `briefing_*` MCP tools.',
    body: readSkillBody,
  },
];

export function createBriefingPlugin(options: BriefingPluginOptions = {}): PierPlugin {
  return {
    protocolVersion: pluginProtocolVersion,
    id: 'briefing',
    name: 'Overview',
    description:
      'Coordinator Inbox · Pure matter-lead reply inbox with priority filter rules, persistent FIFO debounced/batched triage queue, and AI supervisor sorting.',
    version: manifest.version,
    scope: 'hub-only',
    cli: registerCli,
    skill: readSkillBody,
    skillSummary: briefingSkillSummary,
    skills: briefingSkillBundles,
    web: {
      entryFile: fileURLToPath(new URL('entry.js', webRoot)),
      cssFile: fileURLToPath(new URL('style.css', webRoot)),
    },
    async server(host) {
      for (const tool of briefingTools) {
        host.registerAgentTool(tool);
      }

      let store: BriefingStoreLike;
      if (host.database) {
        const pgStore = new PostgresBriefingStore(host.database);
        await pgStore.init();
        store = pgStore;
      } else {
        store = new SqliteBriefingStore(host.stateDir);
      }

      const rawTimeout = options.digestTimeoutMs ?? host.options?.digestTimeoutMs;
      const digestTimeoutMs =
        typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout >= 200
          ? rawTimeout
          : undefined;

      const rawBacklogMs = options.onboardingBacklogMs ?? host.options?.onboardingBacklogMs;
      const onboardingBacklogMs =
        typeof rawBacklogMs === 'number' && Number.isFinite(rawBacklogMs) && rawBacklogMs >= 0
          ? rawBacklogMs
          : undefined;

      const service = new BriefingService(host, store, {
        digestTimeoutMs,
        onboardingBacklogMs,
        listSessionsTimeoutMs: options.listSessionsTimeoutMs,
        now: options.now,
      });

      host.registerRoutes(
        (rawApi) => {
          registerBriefingRoutes(rawApi as FastifyInstance, service);
        },
        {
          allowUserPrincipals: true,
        },
      );

      await service.start();

      return {
        async close() {
          await service.close();
        },
      };
    },
  };
}

export const briefingPlugin = createBriefingPlugin();
export default briefingPlugin;
